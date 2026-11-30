/** Root scripts the Linux provisioning runs on a host (kept here so they can be tested; route files export only handlers). */

/**
 * Shell script (run as root) that installs a validated sudoers drop-in giving
 * the service account passwordless sudo. Bosun runs its privileged actions
 * (OS updates, restart/shut down, installing wakeonlan, docker fallback) with
 * `sudo -n`, which fails rather than prompting. The rule is checked with
 * visudo before it is installed, so a bad rule can never break sudo. Only
 * characters allowed by SERVICE_ACCOUNT_RE reach the script.
 */
export function sudoersScript(serviceAccount: string): string {
    const safe = serviceAccount.replace(/[^A-Za-z0-9_-]/g, '_');
    // Named to sort last: sudo applies the last matching rule, so a later file (`wheel`, `ubuntu`) could otherwise take the
    // NOPASSWD away again. The old name is removed. Exit 4: installed, but `sudo -n` still does not work for the account.
    return `f=$(mktemp) && echo "${serviceAccount} ALL=(ALL) NOPASSWD:ALL" > "$f" && `
        + `visudo -cf "$f" >/dev/null && install -m 440 -o root -g root "$f" /etc/sudoers.d/zz-bosun-${safe}; rc=$?; rm -f "$f"; [ $rc -eq 0 ] || exit $rc; `
        + `rm -f /etc/sudoers.d/bosun-${safe}; sudo -u ${serviceAccount} sudo -n true >/dev/null 2>&1 || exit 4`;
}

/** Unlock an account that was created locked with no password (`!`): OpenSSH without PAM (Alpine) refuses its key otherwise. */
export function unlockScript(account: string): string {
    return `h=$(getent shadow ${account} 2>/dev/null | cut -d: -f2); case "$h" in '!'|'!!') usermod -p '*' ${account} ;; esac`;
}
