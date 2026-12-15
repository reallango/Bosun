id -u 2>/dev/null | grep -qx 0 && { echo "BOSUN_ADMIN_ROOT"; exit 0; }
echo "this login is uid $(id -u 2>/dev/null), not 0" >&2
exit 1
