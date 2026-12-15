# Same as the Linux step, except the shell: bash when the host has it, /bin/sh otherwise (the same rule as
# shell-account.sh). Unraid always has /bin/bash; a host without it still gets an account that can log in.
{{#adminIsRoot}}sh_path=/bin/sh; [ -x /bin/bash ] && sh_path=/bin/bash; useradd -m -s "$sh_path" {{groupFlag}}{{account}}{{/adminIsRoot}}{{^adminIsRoot}}sh_path=/bin/sh; [ -x /bin/bash ] && sh_path=/bin/bash; echo '{{adminPassword:shqBody}}' | sudo -S useradd -m -s "$sh_path" {{groupFlag}}{{account}}{{/adminIsRoot}}
