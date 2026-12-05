# The tower's motherboard USB3 port survived — the cable was the fault, and a good powered active cable fixes the wedge

Status: Accepted
Date: 2026-07-30
Type: hardware / diagnosis
Supersedes: the "still open" question in an earlier USB power incident note (not in this repository)
Superseded by: —
Refines: `docs/decisions/2026-07-24-active-usb-extension-aux-power-explains-the-wedge.md`

## Decision

The suspect motherboard USB3 port on the host — the port left open in the USB
power incident — is **good**. The tower is back on **that
same original port** running SuperSpeed, and the whole USB failure history is now
attributed to **cabling, not the port**:

- The port was never the fault. Both the pre-incident wedge and the post-incident
  USB-2.1-only flapping were the cables — the first an active extension run
  undervolted, the second the extension the power fault killed.
- The fix in place is a **new powered active USB extension** with a
  **power-indicator light** (so the silent-undervolt failure mode is now visible at a glance), and
  it enumerates the full bank clean at SuperSpeed.
- The extension's supplementary power now comes from a fixed source rather than
  a separate plug-in adapter, so there is one fewer thing to unplug by mistake.

Consequently:

- **Do not re-litigate the port.** Do not move the tower to a different port or
  buy a second xHCI card to "work around" it. The 2026-07-24 "no powered hub, no
  controller spread" guidance stands, for the same reason.
- **The standing power check is now a light, not a guess.** The extension's
  power LED is the at-a-glance version of "keep the power supply plugged in." If the
  wedge signature ever returns, look at that light first.
- **A re-cabled tower moves port paths.** The host's own `config/drives.json`
  `towerRootPortPath` was updated to match (the repo copy holds made-up paths);
  re-run `rip-deck probe` after any future re-cable and update it again. Identity is still the firmware serial, so slot mapping was unaffected.

## Context

Two cable failures, one port, read as three things over several days:

1. **First** — the wedge (SuperSpeed resets, whole-bank re-enumeration,
   `scsi_eh` D-state). Diagnosed as an active extension run passively /
   undervolted; its power supply connected and it stopped recurring
   ([decision](2026-07-24-active-usb-extension-aux-power-explains-the-wedge.md)).
2. **Then** — a power fault damaged that extension's
   SuperSpeed pairs; the bank then enumerated USB-2.1-only and flapped. The port
   was *suspected* but "not proven guilty," because the dead cable alone
   explained every symptom
   (incident).
3. **Finally** — a new powered active cable on the same port brings the whole
   bank back at SuperSpeed. That is the clean test the incident doc asked for,
   and it clears the port.

The through-line: every USB fault this tower has thrown was a cable — undervolted,
then over-volted-to-death — never the motherboard port. The 2026-07-24 decision's
core claim (the extension's power is the thing that bites) holds; this refines its
"keep the power supply plugged in" into "and now there's a light that shows it."

## Why

A dead/undervolted cable and a good one are trivially distinguishable at the link
layer, and the good one wins cleanly: `lsusb -t` shows the whole tower attached at
5000M (SuperSpeed), every mass-storage device present, no USB-2.1 fallback and
no flap. A dead controller or port would
not enumerate SuperSpeed at all; a dead cable enumerates USB-2.1-only or not at
all. We see neither failure mode — so the port is good.

## Evidence

- Owner, 2026-07-30: "that port I originally used for USB3 is still working on the
  [host removed]! It was the cable that went bad only and the other cables simply
  weren't good. But this new one works fine! It also has a light showing me if
  it's powered, and it's [length removed]! External power is coming from [power
  source removed] now, not [adapter removed]."
- Live `lsusb -t` on real hardware: every Mass Storage device at 5000M
  (SuperSpeed). No USB-2.1 fallback.
- Live rip-deck `/json`: all nine drives present, all resolved to slot,
  drive IDs under the new root port path.
