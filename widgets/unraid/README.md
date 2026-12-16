# Unraid

Shows what Bosun's generic Linux collector is blind to on an Unraid host: the array state, each disk's slot status,
parity, the shares and the APC UPS. It is offered on Unraid hosts only (`supports: ["unraid"]`); a plain Linux host is
not offered it, because the state files it reads do not exist there.

## What it reads

Everything comes from Unraid's RAM state and the flash; nothing is probed and nothing is written.

| Source | Fields |
| --- | --- |
| `/usr/local/emhttp/state/var.ini` (or `/var/local/emhttp/var.ini` on older releases) | `version`, `NAME`, `mdState`, `fsState`, `startMode`, `safeMode`, `configValid`, `sbClean`, `sbSynced`, `sbSyncErrs`, `mdNumDisks`, `mdNumDisabled`, `mdNumInvalid`, `mdNumMissing`, `shareCount`, `shareMoverActive`, and the `mdResync*` parity-check progress |
| `disks.ini` (same folder) | each `["section"]`: `name`, `device`, `size`, `status`, `temp`, `spundown`, `numErrors`, `type`, `fsType`, `fsStatus`, `fsSize`, `fsUsed`, `fsFree`, `color` |
| `shares.ini` (same folder) | `name`, `allocator`, `splitLevel`, `useCache`, `cachePool`, `size`, `used`, `free`, `exclusive`, `comment`, `color` |
| `/boot/config/parity-checks.log` | the last five parseable records (date, duration, speed, errors); unparseable lines are skipped and a missing file means "no history" |
| `apcaccess status` | `STATUS`, `BCHARGE`, `TIMELEFT`, `LOADPCT`, `MODEL`, `LINEV`, `NOMPOWER` — only when `/etc/rc.d/rc.apcupsd status` says the service is running |

The data script is `scripts/overview.sh`; `scripts/summary.sh` is the compact `summary` dataset (state, data disk count,
parity, error count, share count and UPS state) for a small tile or an MCP caller. Both include `scripts/lib/common.sh`.

Health is judged per disk from `disks.ini`. On an array without a parity disk Unraid reports `mdNumDisabled` and
`mdNumInvalid` as 2 for the two empty parity slots; that is not an error and the widget does not show it as one.

## It never wakes a disk

The scripts do not run `smartctl`, `du`, `ls` or `find`, and never touch `/mnt/disk*`, `/mnt/user` or any other array
path. A spun-down disk (`spundown="1"`, `temp="*"`) is reported as "spun down" with no temperature. Nothing is written
on the host.

## Looks

| Look | What it shows |
| --- | --- |
| Array (default) | state, data/parity/pool disk counts, parity status, sync + disk errors, the disk table and an info line |
| Disks | every disk with type, device, status, size, used %, temperature, spin state, errors and filesystem |
| Parity | parity present/valid, a running check's progress, speed, ETA and correcting flag, and the last five records |
| Shares | each share's used/free space, used %, cache setting, pool and allocator |
| UPS | battery, load, runtime, status, model and line voltage when `apcupsd` is running |

When the array is stopped (`mdState` is not `STARTED`, or `fsState` is `Stopped`) every look shows a notice, and the
share and filesystem figures are left out: Unraid has none while the array is down. An `ERROR:*` state (for example
`ERROR:TOO_MANY_MISSING_DISKS`) is labelled "Error: too many missing disks" and the notice asks for the disk assignments
to be checked in the Unraid web UI, because that array cannot simply be started.

## Settings and permissions

One `viewer` permission, `unraid.view`, covers the widget and its dataset. There are no actions and no settings. The
widget refreshes every 60 seconds; the scripts only read RAM files, so they are cheap.

For the tests the state folder, the flash folder and the APC init script can be pointed elsewhere with
`BOSUN_UNRAID_STATE_DIR`, `BOSUN_UNRAID_BOOT_DIR` and `BOSUN_UNRAID_APCUPSD_RC`. They are test hooks, not settings.
