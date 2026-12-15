#!/usr/bin/perl
# libkrun's own DHCP asks once and waits 100 ms; a DHCP server that starts on demand answers later (macOS's bootpd
# under load), and the card would stay without an address.
use strict;
use warnings;
use Time::HiRes qw(time);
use Socket qw(PF_INET SOCK_DGRAM SOL_SOCKET SO_BROADCAST SO_REUSEADDR INADDR_ANY INADDR_BROADCAST sockaddr_in inet_ntoa);

my ($card, $seconds) = @ARGV;
my $SO_BINDTODEVICE = 25;
open(my $f, '<', "/sys/class/net/$card/address") or exit 1;
chomp(my $mac = <$f>);
my $hw = pack('H12', $mac =~ s/://gr);
socket(my $s, PF_INET, SOCK_DGRAM, 17) or exit 1;
setsockopt($s, SOL_SOCKET, SO_BROADCAST, 1) or exit 1;
setsockopt($s, SOL_SOCKET, SO_REUSEADDR, 1) or exit 1;
setsockopt($s, SOL_SOCKET, $SO_BINDTODEVICE, "$card\0") or exit 1;
bind($s, sockaddr_in(68, INADDR_ANY)) or exit 1;
my $xid = int(rand(2**32));

# A BOOTREQUEST with the broadcast flag (the card has no address to be answered at), padded to BOOTP's 300 bytes.
sub ask {
  my $p = pack('C4 N n n a4 a4 a4 a4 a16 a64 a128 N', 1, 1, 6, 0, $xid, 0, 0x8000, ("\0" x 4) x 4, $hw, '', '', 0x63825363)
    . join('', @_) . "\xff";
  send($s, $p . "\0" x (300 - length $p), 0, sockaddr_in(67, INADDR_BROADCAST));
}

# An answer to this request: its type (option 53), the address offered, the server (option 54).
sub answer {
  my ($p) = @_;
  return () if length($p) < 241 || unpack('C', $p) != 2 || unpack('N', substr($p, 4, 4)) != $xid || substr($p, 28, 6) ne $hw;
  my %o;
  for (my $i = 240; $i < length($p) - 1;) {
    my $t = ord substr($p, $i, 1);
    last if $t == 255;
    if ($t == 0) { $i++; next }
    my $n = ord substr($p, $i + 1, 1);
    $o{$t} = substr($p, $i + 2, $n);
    $i += 2 + $n;
  }
  return (defined $o{53} ? ord $o{53} : 0, substr($p, 16, 4), $o{54});
}

my $deadline = time + $seconds;
my @request = ("\x35\x01\x01");    # DISCOVER
my @pauses = (0.15, 0.3);
my $next = 0;
while (time < $deadline) {
  if (time >= $next) { ask(@request); $next = time + (shift(@pauses) // 1); }
  my $r = '';
  vec($r, fileno($s), 1) = 1;
  my $wait = $next - time;
  next unless select($r, undef, undef, $wait < 0.01 ? 0.01 : $wait > 0.25 ? 0.25 : $wait);
  defined recv($s, my $p, 1500, 0) or next;
  my ($type, $yi, $server) = answer($p);
  next unless $type;
  if ($type == 2 && defined $server) {    # OFFER: ask for it
    @request = ("\x35\x01\x03", "\x32\x04", $yi, "\x36\x04", $server);
    ask(@request);
    $next = time + 1;
  } elsif ($type == 5 && $yi ne "\0" x 4) {    # ACK
    print inet_ntoa($yi), "\n";
    exit 0;
  } elsif ($type == 6) {    # NAK: from the start
    @request = ("\x35\x01\x01");
    $next = 0;
  }
}
exit 1;
