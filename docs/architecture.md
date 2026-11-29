# Architecture

Rip Deck separates the long-running watcher, per-rip execution, shared contracts, and browser dashboard.

## Components

| Component | Responsibility |
| --- | --- |
| `packages/contracts` | Shared drive, rip, health, MQTT, and API types. |
| `packages/daemon` | Drive discovery, watcher state, rip processes, health analysis, MQTT, and HTTP. |
| `packages/web` | React dashboard served on the daemon origin. |
| `config/drives.json` | Operator-maintained physical bay map. The repository copy contains examples. |

## Watcher and rip processes

The daemon polls drive facts, maintains bay memory, and starts work for new discs. Each active rip runs in a device-scoped container so it receives only the required optical device.

The daemon still owns each child process. Its shutdown path cancels active rips. Container isolation limits device access; it does not make a rip survive a daemon restart.

Tray commands run `eject` as a child of the daemon. A drive in SCSI error recovery can hold that child in a kernel wait that SIGKILL cannot end. The daemon detaches such a child, sends that drive no second tray command and starts no rip on it, and resets the drive's USB connection so the kernel lets the child go. The shutdown path never waits for a tray child. See the [decision](decisions/2026-11-28-a-stuck-tray-command-is-detached-and-its-drive-is-reset.md).

`rip-deck rip --bay N` addresses one bay by design. The watcher can run several of those jobs concurrently, up to the configured limit.

## Drive identity

Linux device names such as `/dev/sr3` are temporary locations. The registry keys a physical drive on its firmware serial, uses the USB port path as its fast runtime key, and treats the bridge serial only as a tiebreaker.

See [Drive identity uses firmware serial and repairs runtime hints](decisions/2026-08-30-drive-identity-uses-firmware-serial-and-repairs-runtime-hints.md).

## Health engine

The health engine does not depend on MakeMKV's exit code. It samples kernel and sysfs evidence such as `ioerr_cnt`, block statistics, kernel messages, and throughput against the drive baseline.

This boundary allows Rip Deck to report mid-rip stalls and to keep the same health analysis for different rip tools. The rip result and health verdict remain separate evidence until the outcome summary combines them.

## Output shapes

MakeMKV produces a directory for Blu-ray and UHD backup. It produces one decrypted ISO file for DVD backup. An audio CD uses cyanrip, which writes a tagged FLAC album directory.

A data CD-ROM uses GNU ddrescue. It publishes a directory named `[DATA] <title>` holding two files: `<title>.iso`, the raw image, and `<title>.iso.map`, ddrescue's mapfile.

The mapfile is not a debug artifact. It records every sector the drive could not read, so a data rip's outcome is counted rather than estimated, and a later run can resume from it. An image with no readable mapfile is refused.

⚠️ A data image is never required to carry an ISO 9660 signature. Many data CD-ROMs hold no filesystem at all, so a missing signature is recorded and reported, never treated as a failure.

Rip Deck writes into an incomplete destination and finalizes the name only after verification. Duplicate destinations receive a marker instead of overwriting an existing copy. The final name is claimed atomically before the rename, so two bays that finish discs with the same name at the same moment both keep their output.

## Supervision

MakeMKV and cyanrip runs share one liveness watchdog. It judges a rip by two timestamps: when output last arrived and when the position last advanced. A rip that stays silent or stops advancing past the thresholds in `HEALTH_THRESHOLDS` is stopped and reported as `stall_timeout`, unless the operator asked to keep trying. Each reading that is not "continue" goes onto the bay table, so the dashboard shows the rip as `stalled` and offers Keep trying while the rip is retrying and has not yet been abandoned. Each run also writes `<uuid>.heartbeat` to the state directory. cyanrip's progress comes from its own status line.

## Persistent state

The state directory contains:

- `bays.json` for the current per-bay memory.
- `history.jsonl` for append-only terminal history.
- `<uuid>.robot.log` for MakeMKV robot output and cyanrip output.
- `<uuid>.heartbeat` for the time and line count of the latest output.
- `<uuid>.features.json` and `<uuid>.verdict.json` for health evidence.
- `posters.json` for cached OMDb responses.

The poster store returns synchronously from memory. An optional asynchronous lookup fills memory and writes the versioned disk cache through an atomic rename. An unset OMDb key selects a null store and does not affect ripping.

## HTTP and MQTT

The daemon serves the dashboard and JSON API on one origin. The web application uses React Router for dashboard and history paths.

MQTT is optional. When configured, the daemon publishes Home Assistant discovery and state, consumes operator commands, and sends announcements. The MQTT base is a public integration contract and defaults under `rip-deck/<host>/…`.

The [decision index](decisions/README.md) records the detailed state, safety, and outcome rules.
