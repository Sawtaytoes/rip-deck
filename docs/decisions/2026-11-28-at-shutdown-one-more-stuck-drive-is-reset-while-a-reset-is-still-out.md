# At shutdown, one more stuck drive is reset while a reset is still out

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** Recovery / safety
- **Supersedes:** [A stuck tray command is detached, and its drive is reset](2026-11-28-a-stuck-tray-command-is-detached-and-its-drive-is-reset.md)
  (the limit of one overdue reset, at shutdown only; everything else stands)
- **Superseded by:** —

## Decision

While the daemon runs, Rip Deck starts no automatic USB reset while another one
is out past its ten-second limit. That rule stays.

At shutdown, Rip Deck goes one reset past that limit. Once `stop()` has begun,
the next stuck drive is still reset while one reset is out past its limit.
While two are out, no third starts.

The limit of two is one limit for every automatic reset that starts after
`stop()` has begun: the resets that `stop()` starts itself, the reset of a tray
command that was in flight and came back stuck, and the reset of a press that
was already waiting for its turn.

## Context

`stop()` resets the drives that hold a stuck tray command one after another.
When the first reset ran past its ten-second limit, `stop()` refused the
second stuck drive at once with `an earlier reset of another drive has not
finished`. `stop()` comes back only for a drive that it refused because a rip
owned the bay. So it did not come back for that second drive, even when the
slow reset ended one second later. The second drive's stuck process then kept
the container from stopping. That is the failure of 2026-09-11 which the
automatic reset exists to prevent.

How long the reset of a drive in error recovery takes is not measured: the
manual recovery of 2026-09-11 was not timed.

## Why

- Each stuck drive that is not reset keeps the container from stopping. The
  daemon is PID 1 of its container, and the kernel waits for every process in
  that container before it reports the exit.
- While the daemon runs, a drive behind a slow reset gets a second chance: the
  operator presses again after the slow reset has ended. After `stop()` nobody
  can press again.
- The limit of one protects the daemon's four file-system threads. A reset is
  two file writes, and a write that the kernel will not finish keeps one
  thread. Two is the cap at shutdown. A partial-output look that has not come
  back may keep a third thread, and the rips that land during `stop()` need the
  last one for the ledger. The poll loop has stopped by then, so it starts no
  new drive probe.
- The limit of one also keeps the bus events that Rip Deck causes one after
  another, so that a reset cannot disturb a rip on another bay. `stop()`
  cancels every rip before it resets a drive, so a second reset on the bus can
  only reach a rip that is already ending. A bay that a rip still owns is
  refused as before.

## What this does not fix

- With two resets out past their limits, a third stuck drive is not reset, and
  `stop()` does not come back for it. The log names the bay and says that the
  container cannot stop. This needs three drives that are stuck at the same
  time and two resets that each take more than ten seconds.
- `stop()` takes longer when resets do not end: ten seconds for each of the two
  resets, where it took ten seconds for one before. With the two seconds that
  an abandoned tray command gets first, that is about twenty-two seconds. The
  stop grace of thirty seconds in the example compose file covers it.
- Thirty seconds does not cover every case. A reset that ends inside its limit
  and leaves its drive stuck costs up to twelve seconds, as the older record
  says. One such reset, followed by two resets that do not end, takes about
  thirty-four seconds. Before this decision the same case took about
  twenty-four seconds, because the last drive was refused at once. The
  runtime's SIGKILL can then arrive while the last reset is running, and a
  SIGKILL between the unbind and the bind leaves that drive unbound, as the
  older record says. The container cannot stop in this case with or without
  this decision: the drives whose resets do not end still hold it.
- The count of threads has no spare. Two resets, one partial-output look, and
  the ledger use all four. One more call that hangs leaves none for the
  ledger: an operator's Reset bay that was started before `stop()` and has not
  finished, or a drive probe that was already running when `stop()` began.
  Nothing here counts either of them. Reset bay is refused once `stop()` has
  begun, and the poll loop starts no new probe. Before this decision it took
  two such calls.
- A second reset can wait behind the first one. This comes from the kernel
  source, and it is not tested on a drive. A write to the USB `unbind` file
  takes the lock of the drive's parent hub first. When the first reset is
  stuck inside its unbind, the unbind of a second drive on the same hub waits
  for that lock. The second reset then also runs past its limit and keeps a
  thread. It completes when the first one ends.

## Evidence

- Review round 3 of the change that added the automatic reset reported the gap
  (its item D1).
- `watcher.test.ts`, "startWatcher stuck tray child", proves that with one
  reset out past its limit `stop()` resets the next stuck drive, and that this
  drive then no longer holds the container. It proves that with two out
  `stop()` starts no third. It proves that a tray command in flight at
  shutdown gets the second reset, and that `stop()` then starts no third for
  a drive that waited. It still proves that nothing is started on top of an
  overdue reset while the daemon runs.
- With the exception removed, with the cap removed, and with the exception
  applied while the daemon runs, one of those tests fails. When a tray command
  in flight at shutdown is not reset on its way out, the test for that case
  fails, and no other test does.
- A press that was already waiting for its turn has no test. That it gets the
  same limit follows from the code: the limit is read when the reset's turn
  comes, and not when the press arrives.
- The times above are sums of the limits in the code: two seconds for an
  abandoned tray command, ten seconds for a reset, and two seconds for a stuck
  process to exit after a reset. No run measured them.
- The hub lock was read in the Linux 6.12 source: `unbind_store` in
  `drivers/base/bus.c` calls `device_driver_detach`, which takes the parent's
  lock in `__device_driver_lock` (`drivers/base/dd.c`) when the bus sets
  `need_parent_lock`, and `usb_bus_type` in `drivers/usb/core/driver.c` sets
  it. The reset writes to `/sys/bus/usb/drivers/usb/unbind`.
- No test uses a real drive.
