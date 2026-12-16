#!/bin/sh
# File Manager: the widget's main data. The browser loads its folder through the list dataset, so this only says the
# package answered. On Unraid it also reports the array state, which a notice in the view reads.
if unraid_host; then
  printf '{"ok":true,"unraid":true,"unraid_array":%s}\n' "$(json_str "$(unraid_array_state)")"
else
  printf '{"ok":true}\n'
fi
