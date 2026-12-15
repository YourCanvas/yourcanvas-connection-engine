#!/bin/sh
set -u
PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
INIT=/app/vm/guest/init.sh
mounted() { grep -q " $1 " /proc/mounts 2> /dev/null; }
# vm/guest/init.sh's finish: the exit code reaches the host only through the share at /app (ioctl 0x7602).
fail() {
  echo "engine machine: $*" >&2
  mounted /app && LC_ALL=C perl -e 'sysopen(my $f, $ARGV[0], 0) and ioctl($f, 0x7602, 125)' /app
  exit 125
}
mounted /proc || mount -t proc proc /proc || fail "could not mount /proc"
mounted /dev || mount -t devtmpfs devtmpfs /dev
mounted /app || mount -t virtiofs -o ro,nodev,nosuid engine /app || fail "could not mount the engine's code"
[ -r $INIT ] || fail "the engine's code has no $INIT"
exec /bin/sh $INIT
