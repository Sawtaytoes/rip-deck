# A stuck tray command is detached, and its drive is reset

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** Recovery / safety
- **Supersedes:** —
- **Superseded by:** [At shutdown, one more stuck drive is reset while a reset is still out](2026-11-28-at-shutdown-one-more-stuck-drive-is-reset-while-a-reset-is-still-out.md)
  (the limit of one overdue reset, at shutdown only; everything else stands)
- **Related:** [A stale bay can be reset without restarting Rip Deck](2026-09-08-a-stale-bay-can-be-reset-without-restarting-rip-deck.md)
  supplies the reset this decision reuses.
  [Bulk tray moves are serial](2026-08-29-bulk-tray-moves-are-serial-and-close-is-blocked-during-a-rip.md)
  is why the reset runs inside the tray loop.

## Decision

A tray command whose child process survives SIGKILL is **stuck**. Rip Deck does
three things about it.

1. **It detaches the child.** After the 20-second watchdog, or when the daemon
   stops, `runTrayCommand` sends SIGKILL and waits two seconds. A child that is
   still alive is released (`unref`, and its stderr pipe is closed) and reported
   as `stuckChild`. Node no longer waits for it.
2. **It never waits for a tray child at shutdown.** `stop()` abandons every
   tray command in flight at once. It does not wait for the rest of a watchdog.
   A tray command, a Rip press, or a Reset bay press that arrives after
   `stop()` began is refused.
3. **It resets that drive's USB connection.** The watcher calls the existing
   `resetUsbDrive` for the exact drive: at once after the child is found stuck,
   again when the operator presses a tray or Rip control for that bay, and once
   more in `stop()`.

The reset stays behind the existing safety checks, and adds none that weaken
them:

- A bay in `starting` or `ripping` is never reset. The check runs at the moment
  of the reset, because a rip can start between a tray command and its watchdog.
  `stop()` resets such a drive only after its rip has landed.
- `resetUsbDrive` still proves that the kernel device belongs to the bay's own
  USB port. It cannot reset a hub or another bay.
- One automatic reset runs at a time. A drive is never reset twice at once:
  the operator's Reset bay is refused while an automatic reset of that drive
  runs, and an automatic reset is not started while Reset bay runs.
- A reset that outlasts its ten-second watchdog still counts as running. A
  reset is two file writes, and a write the kernel will not finish keeps one of
  the daemon's four file-system threads. So Rip Deck starts no other automatic
  reset, on that drive or on any other, until that one ends. It tells the
  operator to turn the drive off and on, and it does not say to press again.
  At shutdown the limit is two resets, by
  [a later decision](2026-11-28-at-shutdown-one-more-stuck-drive-is-reset-while-a-reset-is-still-out.md).
- Nothing retries by itself. Each reset follows a tray press, a Rip press, or
  the shutdown.
- A reset that has written the unbind also writes the bind. `resetUsbDrive`
  holds the process open between its two writes. The watcher stops waiting for
  a slow reset after ten seconds, and the daemon can then finish shutting down
  while that reset is still running. Without the hold, the process could end
  between the two writes and leave the drive unbound.

While a drive has a stuck tray child, Rip Deck sends it no second tray command
and starts no rip on it. Two requests can each have a command in flight on one
drive before either is found stuck, so a drive can hold more than one stuck
child. It stays blocked until every one of them has exited. The same holds
while the drive's USB connection is being reset, by either path. A Rip press
that first closes the tray asks again after the close returns, because another
request can have become stuck on that drive in the meantime. The automatic
reset does **not** clear the bay record. The operator's Reset bay still does.

A reset by Rip Deck is not counted as a USB flap. The reset is a disconnect and
a reconnect, and the flap warning counts those. Two resets of one drive inside
five minutes would raise the warning that tells the operator to try a different
USB cable, and the cable is not at fault. So a drive's disconnects and
reconnects are not counted while Rip Deck resets it, or for one minute after
a reset that ran. This covers the automatic reset and the operator's Reset
bay. A reset that failed excuses nothing once it has ended. Most failures come
before any write, and then nothing has moved on the bus. One kind does move
the drive: the unbind is written, and the bind then fails. That drive's
changes are counted all the same. They are two at most for one such reset,
the warning needs three, and a bind that fails is worth noticing. Another
drive that drops in the same seconds is still counted, and so is a drive that
someone unbinds from outside Rip Deck.

## Context

On 2026-09-11 a drive entered SCSI error recovery after repeated read errors.
Two `eject` children for that drive then sat in uninterruptible sleep (state
`D`). The 20-second watchdog abandoned the wait, not the process, and SIGKILL
does nothing to a process in that state. A later redeploy could not stop the
container: the runtime reported `tried to kill container, but did not receive an
exit event`, and the app was down until someone unbound and rebound the drive's
USB device by hand. The host's app log shows the same failed stop on two
earlier dates.

There are two separate reasons the container could not stop.

1. **Node.** A child process and its stderr pipe are referenced handles. The
   daemon printed `Stopped.` and then waited for the child.
2. **The kernel.** The daemon is PID 1 of its container. When PID 1 exits, or is
   killed, the kernel ends every process in that PID namespace and waits for
   each one before it reports the exit. A process in uninterruptible sleep keeps
   that wait open.

Detaching the child fixes the first reason only. Nothing in user space ends an
uninterruptible wait on a drive. The drive leaving the bus does.

## Why

The task offered three options: detach the child, do not wait at shutdown, and
reset the drive. The first two were named as the minimum. They are not enough
alone, because of the kernel wait above: the container would still fail to stop.
So all three are built.

The reset runs at once, and not only at shutdown, for two reasons. A redeploy
gives the daemon about ten seconds, and a drive that is already free costs none
of them. And a stuck drive is useless to the operator until it is reset, so
waiting helps nobody.

The reset is safe for the bay's memory. The drive leaves the bus for about three
seconds and returns. The poll loop already treats that as routine: a finished
disc is held from the bay's own memory, and a new disc is ripped.

## What we rejected

- **Options 1 and 2 only.** The container still cannot stop.
- **Running `eject` in its own container.** A stuck child would then hold that
  container and not the daemon's. It adds a container start to every tray
  press, which `tray.ts` already rejects, and the stuck drive would still need
  the same reset.
- **A reset on a timer.** A hardware action with no operator press and no
  shutdown behind it is the kind of repeat that
  [never eject-loop](2026-07-26-auto-rip-every-inserted-disc-concurrently.md)
  forbids.

## What this does not fix

- The reset can fail: the two USB control files are not mounted, the drive is
  off the bus, or a rip owns the bay until after the runtime's SIGKILL. The
  container then still cannot stop. The log names the bay and says so.
- Drives that are stuck at the same time are freed one after another at
  shutdown. Each reset takes about three seconds when it works and up to
  twelve when it does not. A container runtime's default stop grace of ten
  seconds covers one stuck drive with room to spare. The example compose file
  sets thirty seconds for that reason.
- A reset whose write never returns cannot be undone or repeated from inside
  the daemon. The drive stays blocked, nothing else is reset automatically,
  and the container cannot stop until the drive is turned off and on.
- The same holds at shutdown for a reset that is only slow. While one drive's
  reset is out past its limit, `stop()` does not reset another stuck drive, and
  it does not come back for that drive when the slow reset ends a moment
  later. The log names the bay and says that the container cannot stop. This
  needs two drives that are stuck at the same time and a reset that takes more
  than ten seconds. [A later decision](2026-11-28-at-shutdown-one-more-stuck-drive-is-reset-while-a-reset-is-still-out.md)
  changes this bullet: once `stop()` has begun, one more stuck drive is reset,
  and no third reset starts while two are out.
- A SIGKILL that lands between the unbind and the bind leaves the drive unbound
  until it is replugged, rebound, or power-cycled. The daemon's own exit does
  not, because of the hold above.
- A rip child stuck the same way is a separate fault. With per-rip containers
  the stuck process is in the rip's container, which does not block the daemon.
  Without them it blocks the daemon exactly as `eject` did.

## Evidence

- During an earlier incident, the process table held `[scsi_eh_N]` and two `eject` children for
  one `/dev/srN`, all in state `D`. The redeploy failed with the runtime error
  quoted above, and the manual USB unbind and bind cleared it.
- `tray.test.ts` proves the command returns for a child that never exits and
  ignores SIGKILL. Its last test runs the real `defaultTrayDeps` in a separate
  Node process and asserts that process exits while the abandoned child is
  still alive. With the release removed, the same process is still running
  after eight seconds.
- `tray.test.ts` also proves, with a real child, that the exit of a released
  child is still heard. The watcher keeps a bay blocked until that exit.
- `watcher.test.ts`, "startWatcher stuck tray child", proves that a stuck child
  costs one bay, that a later command for another bay runs, that only the stuck
  drive is reset, that a bay a rip owns is not reset, and that `stop()` returns.
  It also proves that a Rip press starts no rip on a drive whose reset began
  while its tray was closing, and that the two resets never run on one drive at
  once.
- `watcher.test.ts` also proves that a drive with two stuck children takes no
  third command until both have exited. With an entry for the newest child
  alone, the third command is sent as soon as that child exits.
- `watcher.test.ts` also proves that a failed disc and a finished disc are both
  still held after the drive leaves the bus, returns empty, and reads the same
  disc again. With a reset that clears the bay record, the disc is ripped a
  second time.
- `watcher.test.ts` also proves that nothing is started on top of a reset that
  never finishes: no second reset of that drive, no reset of another stuck
  drive, a refused Reset bay, and a `stop()` that returns and says that the
  container cannot stop. It also proves that Reset bay is refused once
  `stop()` has begun. Since
  [the later decision](2026-11-28-at-shutdown-one-more-stuck-drive-is-reset-while-a-reset-is-still-out.md),
  the test proves "no reset of another stuck drive" while the daemon runs,
  and it expects that `stop()` resets the other drive once.
- `watcher.test.ts` also proves the order that `stop()` works in, with a rip
  that lands only when the test says so. A stuck drive is reset before `stop()`
  waits for a rip on another bay. A drive that was refused because a rip owned
  it is reset after that rip has landed.
- `watcher.test.ts` also proves that two stuck drives are reset one after
  another, that the poll loop starts no rip on a drive the operator is
  resetting, and that an automatic reset is not started on top of the
  operator's Reset bay.
- `watcher.test.ts` also proves that a reset which ends after its limit is no
  longer overdue: its drive, and every other stuck drive, is reset again on
  the next press. With one stuck drive whose reset never finishes, `stop()`
  still says that the container cannot stop.
- `watcher.test.ts` also proves the flap rule. Two automatic resets of one
  drive, and two Reset bay presses, raise no flap warning. The same trips off
  the bus with no reset do raise it. A drive that keeps dropping after the
  minute is counted again. A drive that drops after a reset that failed is
  counted, for the automatic reset and for Reset bay, and so is another drive
  that drops during a reset. A drive that leaves the bus and returns while its
  own reset is still running is not counted.
- The reviewers of this change removed rules from the code one at a time to
  see which test then failed. Fifteen rules had no such test, in this record
  and in the partial-output record of the same date. Each has one now, and
  each of those tests fails when its rule is removed.
- `usbReset.test.ts` runs the real waits in a separate Node process that has
  nothing else to do, and asserts that the bind is written before that process
  ends. With the first wait unreferenced, the process ends after the unbind and
  the bind is never written.
- No test uses a real drive. The kernel's part, that the reset ends the wait, is
  proven only by the manual recovery above.
- The implementing agent chose between the options while fixing the reported
  fault. The owner asked for the fix and did not choose the option.
