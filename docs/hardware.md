# Drive and tower hardware

## Stable identity

Do not treat `/dev/srN` as drive identity. Linux can assign different device numbers whenever the USB tower disconnects or re-enumerates.

Rip Deck uses the drive firmware serial as canonical identity. The USB port path is a fast runtime hint, and the bridge serial is only a tiebreaker. See the [drive identity decision](decisions/2026-08-30-drive-identity-uses-firmware-serial-and-repairs-runtime-hints.md).

## USB topology

A long active USB extension connected to a multi-port hub can appear in sysfs as a three-tier hub cascade. The layers can be internal hub chips, not several physical hubs.

Keep the active extension's auxiliary power connected. An undervolted repeater can disconnect the complete drive bank.

Bulk tray operations move one motor at a time. Simultaneous motor load on a shared powered hub has disconnected the complete bus during active rips.

### When the whole drive bank drops

If every drive disconnects at once, suspect the shared USB path: the hub, the
active extension, and their power. Check them in that order.

- A bank drop can happen with no rip running, so do not treat it only as a
  load symptom.
- The kernel may log no `over-current` line for it. Do not wait for that line
  before you suspect power, and do not treat its absence as proof that the
  power is good.
- Read the disconnect history with:

  ```bash
  dmesg -T | grep -E 'usb [0-9]+-[0-9.]+: (USB disconnect|new)'
  ```

- One physical USB 3 hub enumerates twice: once on a High Speed bus and once on
  a SuperSpeed bus, with the same port numbers below each root port (for
  example `1-4.2` and `2-4.2`). A drop of the whole hub takes both. The kernel
  links each port to its companion on the other bus with a `peer` symlink under
  `/sys/bus/usb/devices`.
- If the hub or the extension takes power from more than one source, the
  sources can interact. Before you remove one, check what else depends on it.

### A drop during a rip is reported as a lost drive, not as damaged discs

When a drive leaves the bus mid-rip, MakeMKV's reads fail with
`Posix error - No such device` (ENODEV) or
`Posix error - No such device or address` (ENXIO). Rip Deck does not count those lines as read
errors and does not use their offsets to judge the disc. The rip fails with
`drive_disappeared`. The bay says the drive left the USB bus, the disc is not
at fault, and Reset bay rips it again. Before this rule, a hub reset during
several rips was reported as scratched discs and disc read errors.

One time, 30 seconds, governs how the drives of one hub drop are grouped:

- **The tower alert groups drives for 30 seconds from the first drop.** A drive
  joins an event when it is in the same physical hub, left at most 30 seconds
  after the event's first drop, and its rip had started at or before that drop. The
  tower shows one alert per event that names every bay. A bay's next rip,
  after Reset bay, starts after the drop, so it never joins that event.
- **Each lost-drive rip waits until its event is closed.** It is judged once
  the monotonic clock is past 30 seconds after its drive left. Its event
  closes no later than that, so every drive of the event is recorded, and it
  is judged with the same drives the alert names. Two or more drives give
  `hub_fault`. Until then, its card shows the rip as running. A cancel stops
  the rip at once, but its verdict still waits for the event to close. A
  daemon stop ends the wait, and the rip is judged with the drives recorded
  by then.

A drive on the hub's High Speed side and one on its SuperSpeed side count as one
hub when the kernel's `peer` links confirm it. Each rip reads those links when
it starts, while the hub is still present. See the
[lost-drive decision](decisions/2026-12-04-a-drive-that-leaves-the-usb-bus-is-not-a-disc-fault.md).

## Kernel counters

`/sys/block/<drive>/device/ioerr_cnt` uses hexadecimal text even though neighboring counters use decimal. Parse it as hexadecimal or the error count can appear unchanged.

## MakeMKV drive enumeration

MakeMKV pads its drive list to 16 positions. Unused positions can contain empty strings and `visible === 256`; they are not physical drives.

Some third-party drive firmware changes the reported model string. The firmware serial remains the identity and the registry keeps separate true and reported model fields.

## AccurateRip offsets

CD read offset is a measured property of one physical drive. Measure it with cyanrip and store `readOffsetSamples` on that drive's firmware-serial entry.

Do not copy an offset from a model lookup. A drive can report a different model after a firmware change. A missing offset is supported and runs cyanrip without the offset flag.
