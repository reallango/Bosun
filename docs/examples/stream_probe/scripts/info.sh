#!/bin/sh
# The Stream Probe data source: one JSON object with the host name. No parameters.
host=$(hostname 2>/dev/null || echo unknown)
printf '{"host":"%s"}\n' "$host"
