# The backup engine runs as a short-lived container (nothing is installed on the host). The repository password, an SFTP
# private key and the S3 keys are written to files only this account can read and mounted read-only; they never appear on a
# command line or in the output. The destination, the password and the credentials are package secrets.
RESTIC_IMAGE=restic/restic:0.17.3
# Bosun resolves the backup destination for this server (the entry the action chose, or the server's default) and
# exports its fields. They are taken out of the environment at once, so nothing else inherits them.
BACKUP_REPOSITORY=${BOSUN_CRED_BACKUP_DESTINATION_REPOSITORY-}
BACKUP_PASSWORD=${BOSUN_CRED_BACKUP_DESTINATION_PASSWORD-}
BACKUP_CREDENTIALS=${BOSUN_CRED_BACKUP_DESTINATION_CREDENTIALS-}
BACKUP_DESTINATION_ID=${BOSUN_CRED_BACKUP_DESTINATION_ID-}
unset BOSUN_CRED_BACKUP_DESTINATION_REPOSITORY BOSUN_CRED_BACKUP_DESTINATION_PASSWORD BOSUN_CRED_BACKUP_DESTINATION_CREDENTIALS BOSUN_CRED_BACKUP_DESTINATION_ID
RESTIC_STATE=''
RESTIC_DOCKER_ARGS=''
RESTIC_EXTRA_ARGS=''
RESTIC_REPO_ARG=''
restic_configured() { [ -n "$BACKUP_REPOSITORY" ] && [ -n "$BACKUP_PASSWORD" ]; }
restic_cleanup() { [ -z "$RESTIC_STATE" ] || rm -rf "$RESTIC_STATE"; RESTIC_STATE=''; }
restic_repo_display() { printf '%s' "$BACKUP_REPOSITORY"; }
restic_add_docker() { printf '%s\n' "$1" >> "$RESTIC_DOCKER_ARGS"; }
restic_add_extra() { printf '%s\n' "$1" >> "$RESTIC_EXTRA_ARGS"; }
restic_prepare() {
  [ -n "$RESTIC_STATE" ] && return 0
  restic_configured || fail 'the backup destination and password are not set (Docker -> Manage -> Backups -> Destinations)'
  case "$BACKUP_REPOSITORY" in
    /*) case "$BACKUP_REPOSITORY" in *[[:cntrl:]]*|*..*) fail 'the backup destination is not a plain absolute path' ;; esac ;;
    sftp:*) case "$BACKUP_REPOSITORY" in *[[:cntrl:]]*) fail 'the backup destination has an unexpected character' ;; esac ;;
    s3:https://*) case "$BACKUP_REPOSITORY" in *[[:cntrl:]]*) fail 'the backup destination has an unexpected character' ;; esac ;;
    *) fail 'the backup destination must be an absolute folder, sftp:user@host:/path or s3:https://endpoint/bucket/prefix' ;;
  esac
  RESTIC_STATE=$(mktemp -d) || fail 'cannot create a temporary folder'
  chmod 700 "$RESTIC_STATE" 2>/dev/null
  RESTIC_DOCKER_ARGS="$RESTIC_STATE/docker-args"; : > "$RESTIC_DOCKER_ARGS"
  RESTIC_EXTRA_ARGS="$RESTIC_STATE/restic-args"; : > "$RESTIC_EXTRA_ARGS"
  printf '%s' "$BACKUP_PASSWORD" > "$RESTIC_STATE/password" || fail 'cannot prepare the repository password'
  chmod 600 "$RESTIC_STATE/password" 2>/dev/null
  unset BACKUP_PASSWORD
  restic_add_docker -e; restic_add_docker RESTIC_PASSWORD_FILE=/bosun/secret/password
  restic_add_docker -v; restic_add_docker "$RESTIC_STATE/password:/bosun/secret/password:ro"
  case "$BACKUP_REPOSITORY" in
    /*)
      [ -d "$BACKUP_REPOSITORY" ] || mkdir -p "$BACKUP_REPOSITORY" 2>/dev/null || restic_mkdir_root "$BACKUP_REPOSITORY" ||
        fail "the backup folder $BACKUP_REPOSITORY cannot be created: this account may not write to its parent folder and cannot become root"
      [ -d "$BACKUP_REPOSITORY" ] || fail "the backup folder $BACKUP_REPOSITORY is not a folder"
      restic_add_docker -v; restic_add_docker "$BACKUP_REPOSITORY:/bosun/repo"
      RESTIC_REPO_ARG=/bosun/repo ;;
    sftp:*)
      case "$BACKUP_CREDENTIALS" in
        /*) [ -f "$BACKUP_CREDENTIALS" ] || fail 'the SSH key file of the backup destination is missing'; cp "$BACKUP_CREDENTIALS" "$RESTIC_STATE/id" ;;
        '') fail 'an SSH key is needed for an SFTP backup destination (Docker -> Manage -> Backups -> Destinations)' ;;
        *) if command -v base64 >/dev/null 2>&1; then printf '%s' "$BACKUP_CREDENTIALS" | base64 -d > "$RESTIC_STATE/id" 2>/dev/null
           elif command -v openssl >/dev/null 2>&1; then printf '%s' "$BACKUP_CREDENTIALS" | openssl base64 -d -A > "$RESTIC_STATE/id" 2>/dev/null
           else fail 'neither base64 nor openssl is available to read the SSH key of the backup destination'; fi
           [ -s "$RESTIC_STATE/id" ] || fail 'the SSH key of the backup destination is not valid base64' ;;
      esac
      chmod 600 "$RESTIC_STATE/id" 2>/dev/null
      : > "$RESTIC_STATE/known_hosts"
      restic_add_docker -v; restic_add_docker "$RESTIC_STATE:/bosun/secret"
      restic_add_extra -o
      restic_add_extra 'sftp.args=-i /bosun/secret/id -o UserKnownHostsFile=/bosun/secret/known_hosts -o StrictHostKeyChecking=accept-new'
      RESTIC_REPO_ARG=$BACKUP_REPOSITORY ;;
    s3:*)
      case "$BACKUP_CREDENTIALS" in
        *:*) ak=${BACKUP_CREDENTIALS%%:*}; sk=${BACKUP_CREDENTIALS#*:} ;;
        *) fail 'S3 credentials must be ACCESS_KEY:SECRET_KEY (Docker -> Manage -> Backups -> Destinations)' ;;
      esac
      case "$ak" in ''|*[[:cntrl:]]*) fail 'the S3 access key has an unexpected character' ;; esac
      case "$sk" in ''|*[[:cntrl:]]*) fail 'the S3 secret key has an unexpected character' ;; esac
      { printf '[default]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$ak" "$sk"; } > "$RESTIC_STATE/aws" || fail 'cannot prepare the S3 credentials'
      chmod 600 "$RESTIC_STATE/aws" 2>/dev/null
      unset ak sk
      restic_add_docker -e; restic_add_docker AWS_SHARED_CREDENTIALS_FILE=/bosun/secret/aws
      restic_add_docker -v; restic_add_docker "$RESTIC_STATE/aws:/bosun/secret/aws:ro"
      RESTIC_REPO_ARG=$BACKUP_REPOSITORY ;;
  esac
  unset BACKUP_CREDENTIALS
  if ! $D image inspect "$RESTIC_IMAGE" >/dev/null 2>&1; then
    echo '[step] Pulling the backup engine'
    registry_env
    $D pull "$RESTIC_IMAGE" >/dev/null 2>&1 || fail 'the backup engine could not be pulled (restic/restic:0.17.3); add a Registry login if Docker Hub rate-limits this network'
  fi
}
# A new backup folder under a folder only root may write to (/srv): created as root with sudo, or else by a one-off engine
# container (it runs as root) that sees only the nearest folder that exists.
restic_mkdir_root() {
  if command -v sudo >/dev/null 2>&1 && sudo -n mkdir -p "$1" 2>/dev/null; then [ -d "$1" ]; return; fi
  base=$1; while [ ! -d "$base" ]; do base=$(dirname "$base"); done
  rel=${1#"$base"}; [ "$base" != / ] || rel=$1
  registry_env
  $D image inspect "$RESTIC_IMAGE" >/dev/null 2>&1 || $D pull "$RESTIC_IMAGE" >/dev/null 2>&1 || return 1
  $D run --rm --label bosun.backup=1 -v "$base:/bosun/base" --entrypoint /bin/mkdir "$RESTIC_IMAGE" -p "/bosun/base$rel" >/dev/null 2>&1 && [ -d "$1" ]
}
restic_run() {
  : > "$RESTIC_STATE/restic-cmd" || fail 'cannot prepare a restic call'
  [ $# -eq 0 ] || printf '%s\n' "$@" > "$RESTIC_STATE/restic-cmd"
  set --
  while IFS= read -r a; do set -- "$@" "$a"; done < "$RESTIC_DOCKER_ARGS"
  set -- "$@" "$RESTIC_IMAGE"
  # restic's own global options (an SFTP argument, and so on) belong after the image, before the subcommand.
  while IFS= read -r a; do set -- "$@" "$a"; done < "$RESTIC_EXTRA_ARGS"
  while IFS= read -r a; do set -- "$@" "$a"; done < "$RESTIC_STATE/restic-cmd"
  $D run --rm --name "bosun-restic-$$" --label bosun.backup=1 "$@"
}
restic_shell() { # $1 = the shell command; the remaining arguments become $1, $2 ... in it
  shell_cmd=$1; shift
  : > "$RESTIC_STATE/restic-cmd" || fail 'cannot prepare a restic call'
  [ $# -eq 0 ] || printf '%s\n' "$@" > "$RESTIC_STATE/restic-cmd"
  set --
  while IFS= read -r a; do set -- "$@" "$a"; done < "$RESTIC_DOCKER_ARGS"
  # A shell helper runs no restic, so the restic options would be arguments to sh (or docker) and are left out.
  set -- "$@" --entrypoint /bin/sh "$RESTIC_IMAGE" -c "$shell_cmd" sh
  while IFS= read -r a; do set -- "$@" "$a"; done < "$RESTIC_STATE/restic-cmd"
  $D run --rm --name "bosun-restic-$$" --label bosun.backup=1 "$@"
}
