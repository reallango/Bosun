# OS packages phase 5: provisioning in the packages, behind a flag

Phase 5 moves the OS-specific provisioning scripts into `os/<id>/provision/` and lets a generic
orchestrator (`src/lib/os/provision-run.ts`) run them from an ordered contract in `os.json`. The
legacy implementation is unchanged and remains the default. The flag `os.provisioning_mode` chooses
`legacy` (default) or `package`; it is read on every request, so no restart is needed.

This page is the manual verification plan. The automated tests prove that the scripts rendered from
the packages are byte-identical to the legacy generators and that the package orchestrator issues the
same commands, timeouts, retries, delays and messages as the legacy route. They do **not** prove that
the scripts work on a real host. Run the steps below on a throwaway Linux host and a throwaway Windows
host before trusting package mode anywhere else.

## Before you start

- Use test Bosun hosts, never production. Take a snapshot or have a rebuild path for each host.
- Keep a second SSH session open as root/Administrator while testing. Provisioning runs as root and a
  wrong sshd or sudoers change can lock you out of the Bosun session.
- Have an admin account and password for the host, and a Bosun administrator account.
- Install the build under test (`npm ci --no-audit --no-fund`, `npx tsc --noEmit`, `npm test`).
- Know how to switch back: Settings → Provisioning → Built-in provisioning (legacy), or
  `PUT /api/os-packages/provisioning-mode` with `{"mode":"legacy"}`.

### Set package mode

Use Settings → Provisioning and choose “Provisioning steps from the OS package”, or:

```bash
curl -X PUT https://<bosun>/api/os-packages/provisioning-mode \
  -H 'Content-Type: application/json' \
  --cookie '<admin session cookie>' \
  -d '{"mode":"package"}'
```

`GET /api/os-packages/provisioning-mode` returns `{"data":{"mode":"package","modes":["legacy","package"]}}`.
The change is written to `app_config` and audit-logged as `config.update`.

## Linux: fresh provisioning

Use an Ubuntu/Debian test host with OpenSSH, `sudo`, and (optionally) Docker.

1. Add the host with **Provision** (or re-provision an existing test record). Use an admin account,
   `admin_username=root` or a sudo-capable user, and the defaults for the service and shell accounts.
2. Expected step list, in order:
   1. `Admin SSH connection OK`
   2. `Generated ED25519 SSH key`
   3. `Service account exists: …` or `Created service account: …`
   4. `Could not unlock …` (warning only if unlocking fails)
   5. `Added service account to docker group`, or the Docker-missing warning
   6. `Enabled passwordless sudo for the service account (checked with sudo -n)`, or the sudo warning
   7. `Public key installed`
   8. `Key-based connection OK`
   9. `This host is already added as "…"; it now uses the new key` (re-provision only)
   10. `Removed N earlier Bosun key(s) …` or `No earlier Bosun keys to remove`
   11. Any `N other key(s) …` leftover warning
   12. `Created the non-admin shell account …`
   13. `Blocked port, agent, X11 and tunnel forwarding for … in sshd`, or the sshd warning
   14. `Retired the previous Bosun key …` (re-provision only, when the account changed)
   15. The old-service-account warning (re-provision only, when the account changed)
3. On the host, verify:
   - `id <service>` and `sudo -n -u <service> true` succeed.
   - `/home/<service>/.ssh/authorized_keys` contains exactly one new Bosun key and is mode 600.
   - `/etc/sudoers.d/zz-bosun-<service>` is mode 440 and contains the NOPASSWD rule.
   - `id <shell>` shows no `sudo`, `wheel`, `admin`, `docker` or other admin group.
   - `sudo -l -U <shell>` does not grant anything.
   - `/etc/ssh/sshd_config.d/60-bosun-shell-<shell>.conf` exists and `sshd -t` accepts it.
   - Logging in as `<shell>` with its key works, and forwarding is refused (`ssh -L`).
   - The response and the audit entry (`server.provision`) contain the same steps.
4. If Docker was missing, install it, run Provision again, and confirm the Docker warning is replaced
   by `Added service account to docker group`.

## Linux: re-provision with replace keys and key prune

1. Run Provision a second time on the same record with **Replace earlier Bosun keys** on.
2. Expected: the record is pointed at the new key before any old key is removed; the prune step
   reports `Removed 1 earlier Bosun key …`; the old key is gone from `authorized_keys`; a
   `.bosun-bak` copy exists next to the file. The old `ssh_keys` row is deleted when nothing points at
   it.
3. To exercise the leftover list, run once with **Replace earlier Bosun keys** off, or add a second
   key whose comment ends in `-<service>` but is not labeled `<host>-<service>`. The response should
   list it under `leftover_keys` and the steps should include the `N other key(s) …` warning. Use the
   key-cleanup dialog (or `POST /api/servers/provision/keys`) to remove it and confirm the response
   says `removed: 1`.
4. Re-run Provision with replace keys on and confirm the old key is removed and the new key still
   logs in.

## Windows: fresh provisioning

Use a Windows test host with OpenSSH Server installed and running. Windows Server 2025 is the
interesting case because only administrators and the OpenSSH Users group may log in over SSH.

1. Add the host with **Provision**, `platform=windows`, and an Administrator account.
2. Expected step list, in order:
   1. `Admin SSH connection OK`
   2. `Generated ED25519 SSH key`
   3. `Created service account: …` or `Service account exists: …`
   4. `Added service account to Administrators and hid it from the login screen`
   5. `Public key installed`
   6. `Enabled password authentication for sshd`
   7. `Key-based connection OK`
   8. `This host is already added as "…"; it now uses the new key` (re-provision only)
   9. `Removed N earlier Bosun key(s) …` or `No earlier Bosun keys to remove`
   10. `Shell account key installed in …`
   11. `Added … to the OpenSSH Users group …` (Windows Server 2025)
   12. Profile-fallback or AllowGroups/AllowUsers warnings, if present
   13. `Created the non-admin shell account …`
   14. `Blocked port, agent, X11 and tunnel forwarding for … in sshd`, or the sshd warning
   15. `Retired the previous Bosun key …` (re-provision only, when the account changed)
   16. The old-service-account warning (re-provision only, when the account changed)
3. The Windows shell-account script restarts sshd as its last line, so the provisioning connection can
   drop after the `BOSUN_SHELL_OK` marker. The run must still report success. If it instead reports
   `Could not create the non-admin shell account …`, capture the warning and treat it as a failure.
4. On the host, verify:
   - `Get-LocalUser <service>` exists, is in Administrators, and is hidden from the login screen.
   - `C:\ProgramData\ssh\administrators_authorized_keys` contains the new key, is owned by
     Administrators/SYSTEM, and has inheritance disabled.
   - `Get-LocalUser <shell>` exists and is **not** in Administrators.
   - `<shell>` is in OpenSSH Users on Windows Server 2025.
   - The shell account can log in with its key and cannot forward ports or write to `%windir%`.
   - `C:\ProgramData\ssh\sshd_config` contains `PasswordAuthentication yes` and the Bosun `Match User`
     block, and `sshd -t` accepts it.
5. If the host has no registered profile for the shell account, the step list contains the profile
   fallback warning. Log the account on once, run Provision again, and confirm the warning disappears.

## Windows: re-provision with replace keys

1. Run Provision again with **Replace earlier Bosun keys** on. Expected: the new key is written and
   proven before the old one is removed; the prune step reports `Removed 1 earlier Bosun key …`; a
   `.bosun-bak` copy exists next to `administrators_authorized_keys`.
2. Confirm the old key no longer logs in and the new key does.
3. Exercise a prune safety failure if you can (make the file read-only or remove the new key between
   the write and the prune). The step list must contain the `restored from its backup` or
   `Could not remove earlier Bosun keys …` warning and the run must still succeed with the new key.

## Failure paths to try

- **Wrong admin password:** the run stops at `Cannot connect: …` with HTTP 400; nothing is changed.
- **Shell account already in an admin group:** pre-create the shell account and add it to `sudo`
  (Linux) or Administrators (Windows). The shell-account script removes it from the privileged groups
  (`sudo`, `wheel`, `admin`, `docker`, `lxd`, `lxc`, `libvirt`, `disk`, `root`, `shadow` on Linux), locks its
  password and then verifies by logging in as it, so the run reports `Created the non-admin shell account …`
  and stores the shell key. Only when that verification fails does it report
  `The shell account … was NOT enabled because …` and store no shell key. (Checked live on 2026-12-05: a
  pre-created `sudo` member ended up in no groups and `sudo -l` refused it. The legacy script does the same.)
- **Key test failure:** block the service account's key login (for example, temporarily break its
  `authorized_keys`). The run reports `Key test failed: …`, keeps the old keys and the record, and
  deletes the unused new key row.
- **No Docker group:** the Linux run warns and continues.
- **sshd restriction not applied:** use a host whose `sshd_config` has no `Include` (Linux) or whose
  `sshd -t` rejects the change (Windows); the run warns and continues.

## Rollback

1. Set the flag back to `legacy` (Settings or `PUT` with `{"mode":"legacy"}`).
2. Delete the test server records from Bosun (this removes their key rows).
3. Restore the host snapshots, or remove the accounts and files the test created:
   - Linux: `userdel -r <service>`, `userdel -r <shell>`, remove
     `/etc/sudoers.d/zz-bosun-<service>` and `/etc/ssh/sshd_config.d/60-bosun-shell-<shell>.conf`.
   - Windows: `Remove-LocalUser <service>`, `Remove-LocalUser <shell>`, remove the Bosun `Match User`
     block and the Bosun key from `administrators_authorized_keys`, then restart sshd.

## What was verified by tests only

The automated tests cover:

- Every package script rendered with a table of valid inputs is byte-identical to the legacy
  generator (`src/lib/os/provision-oracle.test.ts`).
- The renderer rejects unknown placeholders and filters, raw keys/passwords, unsafe account values
  and unknown blocks (`src/lib/os/provision-render.test.ts`).
- The manifest validator accepts both built-ins and rejects missing files, bad timeouts, unknown
  placeholders, unsafe paths, missing steps and bad verify loops.
- With a fake `sshExec`/`sshExecWithKey`, package mode issues the same commands and timeouts, and the
  same steps, as legacy mode for Linux and Windows success paths, a failed shell verification, a
  dropped Windows last line, a failed Linux prune, a restored Windows backup, a Windows password-auth
  failure, the 6/10 maximum login attempts and the 1500/2500 ms verify retry delays (`src/lib/os/provision-run.test.ts`).
- The flag defaults to legacy, treats unknown values as legacy, falls back to legacy on a database
  error, and is admin-only (`src/lib/os/provisioning-mode.test.ts` and the route test).

Not verified by tests: real SSH/sudo/PowerShell execution, real sshd reloads and restarts, Windows
Server 2025 OpenSSH Users behaviour, profile registration, file ownership/ACLs on real hosts, and a
real connection drop. Those require the manual runs above.
