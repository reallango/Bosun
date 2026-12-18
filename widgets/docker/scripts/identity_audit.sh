#!/bin/sh
# Docker (Linux), action: check the files a container wrote against its file identity. Reports only: nothing is
# chowned or chmodded. Prints one JSON line and saves it as $HOME/.bosun/identity/<name>.last.<mode>.json (full and quick are kept apart).
# Parameters: name, mode (quick|full, default quick).
ident_audit_run "$BOSUN_PARAM_name" "${BOSUN_PARAM_mode:-quick}"
exit 0
