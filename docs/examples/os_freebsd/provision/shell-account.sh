U={{shellAccount:shq}}; P={{privilegedAccount:shq}}; KEY={{publicKey:shq}}
if ! pw usershow "$U" >/dev/null 2>&1; then pw useradd "$U" -m -s /bin/sh || exit 11; fi
for g in wheel operator sudo admin docker; do if pw groupshow "$g" >/dev/null 2>&1; then pw groupmod "$g" -d "$U" >/dev/null 2>&1; fi; done
pw usermod "$U" -p '*' || exit 12
home=$(pw usershow "$U" | cut -d: -f6); [ -n "$home" ] || exit 13
d="$home/.ssh"; ak="$d/authorized_keys"; mkdir -p "$d" || exit 14
{{#replaceKeys}}printf '%s\n' "$KEY" > "$ak"{{/replaceKeys}}{{^replaceKeys}}touch "$ak"; grep -qxF -- "$KEY" "$ak" || printf '%s\n' "$KEY" >> "$ak"{{/replaceKeys}}
chmod 700 "$d"; chmod 600 "$ak"; chown -R "$U":"$(id -gn "$U")" "$d"
ph=$(pw usershow "$P" | cut -d: -f6); [ -n "$ph" ] && chmod go-rwx "$ph" 2>/dev/null
rule='Match User %s
    AllowTcpForwarding no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
    GatewayPorts no'
s=$(command -v sshd || echo /usr/sbin/sshd)
if grep -qiE '^[[:space:]]*Include[[:space:]].*sshd_config\.d' /etc/ssh/sshd_config 2>/dev/null; then
  mkdir -p /etc/ssh/sshd_config.d; f="/etc/ssh/sshd_config.d/60-bosun-shell-$U.conf"
  printf "$rule\n" "$U" > "$f"; chmod 644 "$f"
  if "$s" -t >/dev/null 2>&1; then
    (service sshd reload >/dev/null 2>&1 || kill -HUP "$(cat /var/run/sshd.pid 2>/dev/null)") >/dev/null 2>&1; echo BOSUN_SSHD_RESTRICTED
  else rm -f "$f"; echo BOSUN_SSHD_UNCHANGED; fi
else
  f=/etc/ssh/sshd_config
  cp -p "$f" "$f.bosun-bak" 2>/dev/null
  if ! grep -qF "Match User $U" "$f" 2>/dev/null; then printf "\n$rule\n" "$U" >> "$f"; fi
  if "$s" -t >/dev/null 2>&1; then
    (service sshd reload >/dev/null 2>&1 || kill -HUP "$(cat /var/run/sshd.pid 2>/dev/null)") >/dev/null 2>&1; echo BOSUN_SSHD_RESTRICTED
  else
    if [ -f "$f.bosun-bak" ]; then cp -p "$f.bosun-bak" "$f"; rm -f "$f.bosun-bak"; fi
    echo BOSUN_SSHD_UNCHANGED
  fi
fi
echo BOSUN_SHELL_OK
