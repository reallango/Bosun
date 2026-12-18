Real `virsh` / `qemu-img` / `ls` output captured from an Unraid 7.4.1 VM (libvirt 12.2, qemu 12.2, UEFI/pflash guest, Alpine ISO on a cdrom),
one folder per step of this sequence run through the VM widget (create_iso, start, snapshot s1 with RAM, revert s1 as-taken,
snapshot s2 with RAM, revert s1 running, revert s2 off). Taken with the code of PR #240 (head 2ba1de6), so the file lists show
what that code left behind, not what libvirt alone does. The last folder is a broken state: the definition names
`vdisk1.s1.qcow2`, which no longer exists (the VM cannot start and snapshots s1 and s2 point at deleted files).
Each folder: dumpxml.live.xml, dumpxml.inactive.xml, snapshot-dumpxml.<name>.xml, snapshot-list.txt, domblklist.txt,
files.txt (ls -l with epoch times, then stat `name uid:gid mode inode links`), qemu-img.txt (backing chains).
