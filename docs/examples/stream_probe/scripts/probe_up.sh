#!/bin/sh
# Stream Probe (Linux): reads the whole body from stdin, checks its length against $BOSUN_STREAM_SIZE,
# computes SHA-256 incrementally and discards the data. It writes nothing to disk.
# Perl's Digest::SHA is a core module; this keeps the example from buffering the body in a file.
exec perl -MDigest::SHA -e '
  my $expect = shift;
  my $sha = Digest::SHA->new(256);
  my $buf;
  my $n = 0;
  binmode STDIN;
  while (1) {
    my $r = read(STDIN, $buf, 1048576);
    last if (!defined($r) || $r == 0);
    $sha->add($buf);
    $n += $r;
  }
  if (defined($expect) && $expect ne "" && $n != $expect) {
    print qq({"error":"short upload: got $n of $expect bytes"}\n);
    exit 3;
  }
  print qq({"ok":true,"bytes":$n,"sha256":") . $sha->hexdigest() . qq("}\n);
' "${BOSUN_STREAM_SIZE:-}"
