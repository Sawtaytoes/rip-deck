# The tower's USB port was not the fault — the cable was

Status: Accepted
Date: 2026-07-30
Type: hardware / diagnosis
Supersedes: the "still open" question in an earlier USB power incident note (not in this repository)
Superseded by: —
Refines: `docs/decisions/2026-07-24-a-usb-cable-fault-explains-the-wedge.md`

## Decision

The host USB port that was suspected after a USB power incident is **good**. The
whole USB failure history is attributed to **cabling, not the port**:

- The port was never the fault. Both the earlier wedge and the later
  USB-2.1-only flapping were cable faults.
- With a working cable, the full bank enumerates cleanly at SuperSpeed.

Consequently:

- **Do not re-litigate the port.** Do not move the tower to a different port or
  buy a second xHCI card to "work around" it. The 2026-07-24 "no powered hub, no
  controller spread" guidance stands, for the same reason.
- **Check shared upstream power first.** If the wedge signature ever returns,
  check the power to the shared upstream cable or hub before anything else.
- **A re-cabled tower moves port paths.** Update `towerRootPortPath` in the
  host's own `config/drives.json` (the repo copy holds made-up paths) and re-run
  `rip-deck probe` after any re-cable. The probe can identify a moved drive by
  its firmware serial, but it does not update the watcher configuration. Update
  each moved drive's `usbPortPath` in the host registry.

## Context

Two cable failures, one port, read as three things over several days:

1. **First** — the wedge (SuperSpeed resets, whole-bank re-enumeration,
   `scsi_eh` D-state). Diagnosed as a cable without enough power; once its power
   was restored it stopped recurring
   ([decision](2026-07-24-a-usb-cable-fault-explains-the-wedge.md)).
2. **Then** — after a USB power incident, the bank enumerated USB-2.1-only and
   flapped. The port was *suspected* but "not proven guilty," because a faulty
   cable alone explained every symptom.
3. **Finally** — with a working cable, the whole bank is back at SuperSpeed.
   That is the clean test the incident note asked for, and it clears the port.

The through-line: every USB fault this tower has thrown was a cable fault,
never the port. The 2026-07-24
decision's core claim (the cable's power is the thing that bites) holds.

## Why

A faulty cable and a good one are easy to tell apart at the link
layer, and the good one wins cleanly: `lsusb -t` shows the whole tower attached at
5000M (SuperSpeed), every mass-storage device present, no USB-2.1 fallback and
no flap. A dead controller or port would not enumerate SuperSpeed at all; a dead
cable enumerates USB-2.1-only or not at all. We see neither failure mode — so the
port is good.

## Evidence

- Owner, 2026-07-30: the original port works, and the earlier cable was the only
  part that failed. [Quote paraphrased; installation details removed.]
- Live `lsusb -t`: every mass-storage device at 5000M (SuperSpeed). No USB-2.1
  fallback.
- Live rip-deck `/json`: all nine drives present, all resolved to slot.
