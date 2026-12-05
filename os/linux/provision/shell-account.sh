U={{shellAccount:shq}}; P={{privilegedAccount:shq}}; KEY={{publicKey:shq}}
sh_path=/bin/sh; [ -x /bin/bash ] && sh_path=/bin/bash
if ! id "$U" >/dev/null 2>&1; then useradd -m -s "$sh_path" "$U" || exit 11; fi
for g in sudo wheel admin docker lxd lxc libvirt disk root shadow; do if getent group "$g" >/dev/null 2>&1; then gpasswd -d "$U" "$g" >/dev/null 2>&1; fi; done
usermod -p '*' "$U" || exit 12
home=$(getent passwd "$U" | cut -d: -f6); [ -n "$home" ] || exit 13
d="$home/.ssh"; ak="$d/authorized_keys"; mkdir -p "$d" || exit 14
{{#replaceKeys}}printf '%s\n' "$KEY" > "$ak"{{/replaceKeys}}{{^replaceKeys}}touch "$ak"; grep -qxF -- "$KEY" "$ak" || printf '%s\n' "$KEY" >> "$ak"{{/replaceKeys}}
chmod 700 "$d"; chmod 600 "$ak"; chown -R "$U":"$(id -gn "$U")" "$d"
ph=$(getent passwd "$P" | cut -d: -f6); [ -n "$ph" ] && chmod go-rwx "$ph" 2>/dev/null
if grep -qiE '^[[:space:]]*Include[[:space:]].*sshd_config\.d' /etc/ssh/sshd_config 2>/dev/null; then
  mkdir -p /etc/ssh/sshd_config.d; f="/etc/ssh/sshd_config.d/60-bosun-shell-$U.conf"
  printf 'Match User %s\n    AllowTcpForwarding no\n    AllowAgentForwarding no\n    AllowStreamLocalForwarding no\n    X11Forwarding no\n    PermitTunnel no\n    GatewayPorts no\n' "$U" > "$f"; chmod 644 "$f"
  s=$(command -v sshd || echo /usr/sbin/sshd)
  if "$s" -t >/dev/null 2>&1; then
    (systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1 || kill -HUP "$(cat /run/sshd.pid 2>/dev/null)") >/dev/null 2>&1; echo BOSUN_SSHD_RESTRICTED
  else rm -f "$f"; echo BOSUN_SSHD_UNCHANGED; fi
else echo BOSUN_SSHD_NOINCLUDE; fi
echo BOSUN_SHELL_OK