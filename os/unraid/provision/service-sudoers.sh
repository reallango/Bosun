U={{account:shq}}; R=${BOSUN_ROOT:-}
# Same rule and same checks as the Linux step, plus the flash copy: /etc/sudoers.d is rebuilt at every boot, so the
# rule is saved next to the account record and reinstalled by /boot/config/bosun/restore-accounts.sh (only after
# visudo accepts it, so a broken rule can never reach /etc/sudoers.d at boot).
line="$U ALL=(ALL) NOPASSWD:ALL"
f=$(mktemp) || exit 1
printf '%s\n' "$line" > "$f" || { rm -f "$f"; exit 1; }
visudo -cf "$f" >/dev/null 2>&1 || { rm -f "$f"; exit 1; }
mkdir -p "$R/etc/sudoers.d" || { rm -f "$f"; exit 1; }
cp "$f" "$R/etc/sudoers.d/zz-bosun-$U" && chmod 440 "$R/etc/sudoers.d/zz-bosun-$U" && chown root:root "$R/etc/sudoers.d/zz-bosun-$U" 2>/dev/null
rc=$?
rm -f "$f"
[ $rc -eq 0 ] || exit $rc
rm -f "$R/etc/sudoers.d/bosun-$U"

state=$R/boot/config/bosun/service-account
if mkdir -p "$state" 2>/dev/null && printf '%s\n' "$line" > "$state/$U.sudoers.tmp" && cat "$state/$U.sudoers.tmp" > "$state/$U.sudoers"; then
  rm -f "$state/$U.sudoers.tmp"
  chmod 600 "$state/$U.sudoers" 2>/dev/null
  echo "BOSUN_SUDOERS_PERSISTED=$state/$U.sudoers"
else
  rm -f "$state/$U.sudoers.tmp" 2>/dev/null
  echo "could not save the rule to $state" >&2; echo "BOSUN_SUDOERS_NOT_PERSISTED=$state"
fi
sudo -u "$U" sudo -n true >/dev/null 2>&1 || exit 4
