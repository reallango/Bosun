pw usershow {{account}} 2>/dev/null | cut -d: -f2 | grep -qx '\*LOCKED\*' && pw usermod {{account}} -p '*'
