# Helpers shared by the backup scripts (backup_list.sh and backup_restore.sh). They read the repository and report
# failures; none of them starts, stops or removes a container or changes backup data.
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
lastline() { [ -f "$1" ] || return 0; tr -d '\r' < "$1" 2>/dev/null | sed '/^$/d' | tail -n 3 | tr '\n' ' ' | cut -c1-400; }
# The docker command: the plain one, or sudo when this account cannot reach the socket itself.
docker_cmd() { D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }; }
