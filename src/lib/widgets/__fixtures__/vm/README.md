# VM fixture captures

Real command output, captured from the test hosts on 2026-12-01, used by
`src/lib/widgets/vm-package.test.ts` instead of invented shapes.

- `incus-list.json` — `sudo -n incus list --format json` on Ubuntu 24.04 with Incus 6.0.0 (captured live 2026-12-01:
  one running VM, one frozen container, one stopped container; the account reaches the socket through `sudo -n`).
- `vbox-windows.txt` — `VBoxManage list vms`, `list runningvms` and `showvminfo --machinereadable` on Windows Server
  2025 with VirtualBox 7.2.22r175245, run as the SSH service account (captured live 2026-12-01).
