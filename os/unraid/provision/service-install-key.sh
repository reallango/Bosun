U={{account:shq}}; KEY={{publicKey:shq}}
home=$(getent passwd "$U" 2>/dev/null | cut -d: -f6); [ -n "$home" ] || { echo "no home directory for $U" >&2; exit 1; }
# On Unraid /root/.ssh is a symlink into /boot/config/ssh/root, so the key persists by itself. Write THROUGH the
# symlink: replacing it with a real directory would put the key in RAM, where it is lost at the next boot.
d=$home/.ssh
if [ -L "$d" ]; then d=$(readlink -f "$d" 2>/dev/null); [ -n "$d" ] || { echo "$home/.ssh is a broken symlink" >&2; exit 1; }; fi
mkdir -p "$d" || exit 1
ak=$d/authorized_keys
touch "$ak" || exit 1
grep -qxF -- "$KEY" "$ak" || printf '%s\n' "$KEY" >> "$ak" || exit 1
chmod 700 "$d" 2>/dev/null; chmod 600 "$ak" 2>/dev/null
g=$(id -gn "$U" 2>/dev/null); [ -n "$g" ] || g=$U
chown "$U":"$g" "$d" "$ak" 2>/dev/null || chown "$U" "$d" "$ak" 2>/dev/null
echo "BOSUN_KEY_INSTALLED=$d/authorized_keys"
