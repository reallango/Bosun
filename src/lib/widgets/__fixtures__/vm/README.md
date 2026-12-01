# VM fixture captures

Real command output, captured live on 2026-12-01 from the test hosts, used by
`src/lib/widgets/vm-package.test.ts` instead of invented shapes.

Both files are **parked for a later phase**: Bosun only lists and controls libvirt and Hyper-V today, so nothing in
`widgets/vm` reads them yet. They are kept so the next phase starts from output a real host produced.

- `incus-list.json` — `sudo -n incus list --format json` on Ubuntu 24.04 with Incus 6.0.0 (captured live 2026-12-01:
  one running VM, one frozen container, one stopped container; the account reaches the socket through `sudo -n`).
- `vbox-windows.txt` — `VBoxManage list vms`, `list runningvms` and `showvminfo --machinereadable` on Windows Server
  2025 with VirtualBox 7.2.22r175245, run as the SSH service account (captured live 2026-12-01).
