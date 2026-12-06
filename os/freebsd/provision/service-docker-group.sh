pw groupshow docker >/dev/null 2>&1 || exit 3; pw groupmod docker -m {{account}}
