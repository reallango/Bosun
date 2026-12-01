#!/bin/sh
# Docker (Linux), dataset: what this host knows locally about the image each container runs. Nothing is pulled and
# nothing is restarted. The script prints one line:
#   BOSUN_REGISTRY_ROWS {"docker_images":N,"rows":[{"container","stack","service","image","image_id","local_digest","type","note","maybe","tag_id"}]}
# `image` is the reference the container was created from (`.Config.Image`) and `image_id` the image it runs, even when
# `docker ps` printed a bare id because the tag now points at another image; `local_digest` is that image's RepoDigest
# for the reference ("" for a locally built image); `type` is normal, local, bosun, pinned or imageid, `tag_id` is the
# image id the reference points to locally now (normal rows), and `note` says why a row cannot be compared. Bosun asks
# the registry itself over HTTPS with the stored Registry login and builds the rows the widget shows (registry, login,
# remote_digest, update_available, update). No token and no registry request reaches this host.
# An image is a local build, reported "built locally" and never looked up, when it has no RepoDigests, or when every
# RepoDigest is the image's own id for a repository without a registry host and Docker does not record a pull for it.
# The containerd image store (the default since Docker 29) writes such a digest for a local build, so without that check
# a name like `myapp:api` would be looked up on Docker Hub, which refuses a repository it does not know.
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'Docker is not available to this account (not installed, not running, or no access)' >&2; exit 3; fi
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
local_image_rows "$tmp"
