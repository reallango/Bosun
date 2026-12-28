/**
 * Choosing the Docker command on a managed server: the docker command itself, or passwordless sudo in front of it
 * when the SSH account is not in the docker group but has passwordless sudo. Non-interactive by design (`sudo -n`
 * never asks for a password), so it is safe in a command whose answer is judged.
 *
 * The prelude leaves the command in `$D` and is followed by the command that uses it, e.g. `${DOCKER}$D ps`.
 * Detection (which server runs this container) and the container replacement use the same text, so a host where only
 * the sudo path works is not mistaken for a host without Docker while an update there would still work.
 */
export const DOCKER = `D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }; `;
