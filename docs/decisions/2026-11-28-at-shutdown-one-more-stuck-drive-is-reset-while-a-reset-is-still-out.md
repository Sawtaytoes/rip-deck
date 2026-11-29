# At shutdown, one more stuck drive is reset while a reset is still out

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** Recovery / safety
- **Supersedes:** —
- **Superseded by:** —
- **Related:** [A stuck tray command is detached, and its drive is reset](2026-11-28-a-stuck-tray-command-is-detached-and-its-drive-is-reset.md)
  sets the limit of one overdue reset. This decision changes that limit for
  shutdown only.

## Decision

While the daemon runs, Rip Deck starts no automatic USB reset while another one
is out past its ten-second limit. That rule stays.

At shutdown, `stop()` goes one reset past that limit. While one reset is out
past its limit, `stop()` still resets the next stuck drive. While two are out,
it starts no third.

## Context

`stop()` resets the drives that hold a stuck tray command one after another.
When the first reset ran past its ten-second limit, `stop()` refused the
second stuck drive at once with `an earlier reset of another drive has not
finished`. `stop()` makes one pass, so it did not come back for that drive,
even when the slow reset ended one second later. The second drive's stuck
process then kept the container from stopping. That is the failure of
2026-09-11 which the automatic reset exists to prevent.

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
  resets, where it took ten seconds for one before. The stop grace of thirty
  seconds in the example compose file covers both.
- The cap counts the automatic resets only. An operator's Reset bay that was
  started before `stop()` and has not finished keeps a file-system thread of
  its own, and nothing here counts it. Reset bay is refused once `stop()` has
  begun.

## Evidence

- Review round 3 of the change that added the automatic reset reported the gap
  (its item D1).
- `watcher.test.ts`, "startWatcher stuck tray child", proves that with one
  reset out past its limit `stop()` resets the next stuck drive, and that this
  drive then no longer holds the container. It proves that with two out
  `stop()` starts no third. It still proves that nothing is started on top of
  an overdue reset while the daemon runs.
- With the exception removed, with the cap removed, and with the exception
  applied while the daemon runs, one of those tests fails.
- No test uses a real drive.
