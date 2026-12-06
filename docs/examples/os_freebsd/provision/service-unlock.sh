if pw usershow {{account}} 2>/dev/null | cut -d: -f2 | grep -q '^\*LOCKED\*'; then pw usermod {{account}} -w no; fi
