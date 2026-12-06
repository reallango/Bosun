# Passwordless root for the service account through whichever tool the host has: sudo (a drop-in rule) and/or doas (one marked line in doas.conf).
done_any=0
if command -v visudo >/dev/null 2>&1 && [ -d /usr/local/etc/sudoers.d ]; then
  f=$(mktemp) && echo "{{account}} ALL=(ALL) NOPASSWD:ALL" > "$f" && visudo -cf "$f" >/dev/null && install -m 440 -o root -g wheel "$f" /usr/local/etc/sudoers.d/zz-bosun-{{account:safe}}; rc=$?; rm -f "$f"; [ $rc -eq 0 ] || exit $rc
  rm -f /usr/local/etc/sudoers.d/bosun-{{account:safe}}
  su -m {{account}} -c 'sudo -n true' >/dev/null 2>&1 || exit 4
  done_any=1
fi
if command -v doas >/dev/null 2>&1; then
  conf=/usr/local/etc/doas.conf
  [ -f "$conf" ] || conf=/etc/doas.conf
  f=$(mktemp) && { [ -f "$conf" ] && grep -v '# bosun-{{account:safe}}$' "$conf"; echo "permit nopass {{account}} # bosun-{{account:safe}}"; } > "$f" && doas -C "$f" >/dev/null 2>&1 && install -m 644 -o root -g wheel "$f" "$conf"; rc=$?; rm -f "$f"; [ $rc -eq 0 ] || exit $rc
  su -m {{account}} -c 'doas -n true' >/dev/null 2>&1 || exit 4
  done_any=1
fi
[ $done_any -eq 1 ] || exit 5
