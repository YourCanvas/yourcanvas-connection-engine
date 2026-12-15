#!/bin/sh
set -u
PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
API_VSOCK=5000
CONTROL_VSOCK=5001
LOGINS_VSOCK=5002
LOGINS=/run/yce-logins/logins.sock
DATA=/dev/vdb
mode=${YCE_MODE:-serve}
say() { echo "engine machine: $*" >&2; }

# libkrun's init passes the exit code on only through a request on a virtio-fs share (ioctl 0x7602).
finish() {
  if grep -q " /home/yce " /proc/mounts; then
    sync
    umount /home/yce 2> /dev/null || { mount -o remount,ro /home/yce; say "the data disk stayed mounted, read-only"; }
  fi
  sync
  share=$(awk '$3 == "virtiofs" {print $2; exit}' /proc/mounts)
  [ -n "$share" ] && LC_ALL=C perl -e 'sysopen(my $f, $ARGV[0], 0) or exit 1; ioctl($f, 0x7602, 0 + $ARGV[1]) or exit 1' "$share" "$1"
  exit "$1"
}
fail() { say "$*"; finish 125; }
mounted() { grep -q " $1 " /proc/mounts; }

mounted /sys || mount -t sysfs sysfs /sys
mkdir -p /dev/shm /dev/pts 2> /dev/null
mounted /dev/shm || mount -t tmpfs -o mode=1777,nosuid,nodev,size=1g shm /dev/shm
mounted /dev/pts || mount -t devpts devpts /dev/pts
mounted /tmp || mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /tmp
mounted /run || mount -t tmpfs -o mode=755,nosuid,nodev tmpfs /run
mounted /var/tmp || mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /var/tmp
mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
hostname yce-machine 2> /dev/null
[ -n "${YCE_NOW:-}" ] && date -s "@$YCE_NOW" > /dev/null 2>&1

bind_file() { cp "$1" "/run/${1##*/}" 2> /dev/null || : > "/run/${1##*/}"; mount --bind "/run/${1##*/}" "$1"; }
bind_file /etc/resolv.conf
bind_file /etc/hosts
printf '127.0.0.1 localhost\n' > /run/hosts
TEST_SERVICES=203.0.113.80
for s in ${YCE_HOST_SERVICES:-}; do printf '%s %s\n' $TEST_SERVICES "${s%%:*}" >> /run/hosts; done

# libkrun's DHCP gives the address a /0 mask and the default route no gateway, writes its resolv.conf before the root
# disk is mounted, and asks only once: when the DHCP server answers later (macOS starts its bootpd on demand), init asks
# itself. The gateway also answers DNS.
if [ -n "${YCE_NET_GW:-}" ]; then
  a=$(ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1)
  [ -n "$a" ] || { say "libkrun's DHCP gave the network card no address: init asks again"; a=$(perl /app/vm/guest/dhcp.pl eth0 10); }
  [ -n "$a" ] || fail "the network card has no address after 10 seconds"
  ip addr flush dev eth0
  ip addr add "$a/${YCE_NET_PREFIX:-24}" dev eth0
  ip route replace default via "$YCE_NET_GW" dev eth0
  echo "nameserver $YCE_NET_GW" > /run/resolv.conf
  printf '%s yce-machine\n' "$a" >> /run/hosts
else
  printf '127.0.1.1 yce-machine\n' >> /run/hosts
fi

sysctl -q -w net.ipv6.conf.all.disable_ipv6=1 > /dev/null 2>&1
sysctl -q -w net.ipv6.conf.default.disable_ipv6=1 > /dev/null 2>&1
gw=${YCE_NET_GW:-192.0.2.1}
read -r ACCOUNT_FIRST ACCOUNT_LAST < /etc/yce-account-users || fail "the root disk names no account users"
read -r FETCHER < /etc/yce-fetcher-user || fail "the root disk names no fetcher's user"
NOT_INTERNET=$(awk '!/^#/ && NF && $1 !~ /:/ { printf "%s%s", (n++ ? ", " : ""), $1 }' /app/node_modules/@yourcanvas/protocol/data/not-internet.txt)
[ -n "$NOT_INTERNET" ] || fail "the root disk has no list of addresses that are not the internet"
filters=$(u=$ACCOUNT_FIRST; while [ "$u" -le "$ACCOUNT_LAST" ]; do
  printf '%s%s . 127.1.%s.%s' "${sep:-}" "$u" $((u / 256)) $((u % 256)); sep=", "; u=$((u + 1)); done)
nft -f - << EOF || fail "the firewall could not be set; the engine does not start without it"
flush ruleset
table inet yce {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid $ACCOUNT_FIRST-$ACCOUNT_LAST ct state established,related accept
    meta skuid $ACCOUNT_FIRST-$ACCOUNT_LAST oif "lo" meta skuid . ip daddr { $filters } accept
    meta skuid $ACCOUNT_FIRST-$ACCOUNT_LAST reject with icmpx admin-prohibited
    meta skuid $FETCHER oif "lo" reject with icmpx admin-prohibited
    oif "lo" accept
    meta nfproto ipv6 reject
    ip daddr $gw udp dport 53 accept
    ip daddr $gw tcp dport 53 accept
    ip daddr { $NOT_INTERNET } reject with icmpx admin-prohibited
  }
  chain input {
    type filter hook input priority 0; policy drop;
    iif "lo" accept
    ct state established,related accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
  }
}
EOF

if [ -b $DATA ]; then
  if ! blkid $DATA > /dev/null 2>&1; then
    say "a blank data disk: making its file system"
    mkfs.ext4 -q -L yce-data -m 0 $DATA || fail "could not make the data disk's file system"
  else
    e2fsck -p $DATA > /tmp/fsck.log 2>&1
    rc=$?
    [ $rc -ge 4 ] && { cat /tmp/fsck.log >&2; fail "the data disk has errors e2fsck could not repair (code $rc)"; }
    [ $rc -ne 0 ] && say "the data disk's check repaired it (code $rc)"
  fi
  mount -t ext4 -o noatime,nodev,nosuid $DATA /home/yce || fail "could not mount the data disk"
  mkdir -p /home/yce/engine
  chown yce:yce /home/yce /home/yce/engine
  chmod 711 /home/yce/engine
else
  [ "$mode" = run ] || fail "there is no data disk"
fi

# Memory back to the Mac: libkrun's free page reporting returns only whole free blocks, and what a closed browser
# leaves is too scattered.
(
  browsers() { for p in /proc/[0-9]*; do { tr '\0' ' ' < "$p/cmdline"; } 2> /dev/null; echo; done | grep '^/usr/lib/chromium/chromium' | grep -vc -- '--type='; }
  last=0
  while :; do
    n=$(browsers)
    if [ "$n" -lt "$last" ]; then
      sleep "${YCE_RECLAIM_AFTER:-5}"
      sync; echo 3 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory
      n=$(browsers)
    fi
    last=$n
    sleep 1
  done
) &

kill_all() {
  ended=1
  pkill -KILL -U yce 2> /dev/null && ended=0
  pkill -KILL -u yce 2> /dev/null && ended=0
  pkill -KILL -u "$(seq -s, "$ACCOUNT_FIRST" "$ACCOUNT_LAST"),$FETCHER" 2> /dev/null && ended=0
  return $ended
}

# exec, so started with & its $! is the program's own process: a stop's TERM must reach the engine, not a subshell.
# In the foreground, run it in a subshell.
as_yce() { exec setpriv --reuid=yce --regid=yce --init-groups env -i HOME=/home/yce PATH="$PATH" TZ="${TZ:-UTC}" LANG="${LANG:-C.UTF-8}" "$@"; }

[ -n "${YCE_HOST_SERVICES:-}" ] && ip addr add $TEST_SERVICES/32 dev lo
for s in ${YCE_HOST_SERVICES:-}; do
  rest=${s#*:}
  setpriv --reuid=nobody --regid=nogroup --clear-groups \
    socat "TCP-LISTEN:${rest%%:*},bind=$TEST_SERVICES,fork,reuseaddr" "VSOCK-CONNECT:2:${rest#*:}" 2> /dev/null &
done

case $mode in
run)
  mount -t virtiofs out /out || fail "could not mount the output folder"
  chown yce:yce /out
  cd /app || fail "no /app"
  (as_yce sh /out/command)
  finish $?
  ;;
serve) ;;
*) fail "unknown mode $mode" ;;
esac

[ -n "${YCE_PORT:-}" ] || fail "YCE_PORT is not set"
[ -n "${YCE_HOST_KEY:-}" ] || fail "YCE_HOST_KEY is not set"

# One word per key: a key may start with "-".
set -- "--host-key=$YCE_HOST_KEY"
for h in ${YCE_ALLOW_HOSTS:-}; do set -- "$@" --allow-host "$h"; done
for k in ${YCE_TEST_GALLERY_KEYS:-}; do set -- "$@" "--test-gallery-key=$k"; done
mkdir -p "${LOGINS%/*}" && chown yce:yce "${LOGINS%/*}" && chmod 700 "${LOGINS%/*}"
setpriv --reuid=yce --regid=yce --init-groups \
  socat "UNIX-LISTEN:$LOGINS,fork,mode=600" "VSOCK-CONNECT:2:$LOGINS_VSOCK" 2> /dev/null &
cd /app || fail "no /app"
as_yce node src/main.ts serve --home /home/yce/engine --port "$YCE_PORT" --host 127.0.0.1 --logins "$LOGINS" "$@" &
engine=$!
echo "$engine" > /run/engine.pid

setpriv --reuid=nobody --regid=nogroup --clear-groups \
  socat "VSOCK-LISTEN:$API_VSOCK,fork,reuseaddr" "TCP:127.0.0.1:$YCE_PORT" 2> /dev/null &
socat "VSOCK-LISTEN:$CONTROL_VSOCK,fork,reuseaddr" EXEC:/app/vm/guest/control.sh 2> /dev/null &

stop() {
  say "stopping the engine"
  kill -TERM "$engine" 2> /dev/null
  i=0
  while kill -0 "$engine" 2> /dev/null && [ $i -lt 1300 ]; do sleep 0.05; i=$((i + 1)); done
  kill -0 "$engine" 2> /dev/null && { say "the engine did not stop in 65 seconds; killing it"; kill -KILL "$engine"; sleep 1; }
  kill_all && sleep 0.2
  say "stopped"
  finish 0
}
trap stop TERM INT
echo $$ > /run/init.pid
wait "$engine"
rc=$?
# wait returns early when a signal arrives; the trap has then run and ended the script.
say "the engine ended by itself (code $rc)"
kill_all
finish 1
