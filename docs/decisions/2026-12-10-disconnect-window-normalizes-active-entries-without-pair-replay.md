# The disconnect window normalizes active entries without pair replay

- **Status:** Accepted
- **Date:** 2026-12-10
- **Type:** Rip outcome / verdict model
- **Supersedes:** [A drive that leaves the USB bus is not a disc fault](2026-12-04-a-drive-that-leaves-the-usb-bus-is-not-a-disc-fault.md),
  in part: the disconnect window no longer retains orphaned companion pairs
  across pruned events or replays drops and pairs in time order to freeze closed
  events (rule 6), and rule 7's clauses that companion pairs only regroup open
  events and that a closed event's id is fixed against later pairs no longer
  apply. Everything else in that decision stands.
- **Superseded by:** —

## Decision

`health/disconnectWindow.ts` groups active disconnect entries in a single pass
(`placeDisconnects`):

1. **Normalize across current entries only.** `normalizeHubChains` runs once
   over the entries currently in the window, so drives on both speeds of one
   USB 3 hub still join when at least one kept entry carries the confirmed
   companion pair (`1-5/2-5`).
2. **No `knownPairs` persistence or time-interleaved closed-event replay.** The
   window does not retain separate `knownPairs` records after the disconnect
   that carried them is pruned, and it does not replay historical drops and
   pairs in interleaved order to freeze closed events against pairs learned
   later.
3. **Accepted trade-off.** If rips on the same physical USB 3 hub produce mixed
   sysfs `peer`-link reads across separate events (some drives reading the
   companion link and others failing to read it), a pair learned later can merge
   an earlier unmerged event, and pruning the only entry that carried a pair can
   split a shown event whose own entries had raw paths.

## Context

The 2026-12-04 lost-drive decision added `knownPairs` tracking, a
transitive-closure pruning loop, and a time-interleaved replay of open and
closed events over many review rounds to handle mixed sysfs `peer`-link reads
across separate events and across pruned history.

In operation, every rip reads its drive's physical hub chain from
`/sys/bus/usb/devices` at rip start while the hub is present, so drives behind a
USB 3 hub carry the same paired chains. Keeping `knownPairs` and closed-event
replay added roughly 150 lines of state and O(N³) replay code, plus several
hundred lines of synthetic stress and permutation tests, for a mixed-read
history scenario that real stations have not produced.

## Why

Simplifying `disconnectWindow.ts` to normalize active entries in one pass keeps
every behavior a disc-ripping station relies on — USB 3 High Speed and
SuperSpeed hub pairing, monotonic-clock 30-second grouping, job-start
boundaries, shown-event pinning, age/count pruning, sticky key-expiry and
missing-disc-key state, and settle waits — while removing code and tests that
existed only for synthetic mixed-read history scenarios.

## Evidence

- `packages/daemon/src/health/disconnectWindow.ts` removes `KnownPair`,
  `pairsOf`, `knownPairs`, the transitive-closure loop in `prune()`, the
  time-interleaved replay in `placeDisconnects`, and the unused
  `clusterDisconnects` export.
- `packages/daemon/src/health/disconnectWindow.test.ts` and
  `packages/daemon/src/health/jobVerdict.test.ts` keep the active-entry
  grouping, USB 3 companion pairing (including siblings whose companion read
  failed), monotonic-clock, pinning/pruning, settle-wait, and live/replay
  verdict tests while dropping the closed-event replay, 80-pair flood,
  6-permutation, and duplicate tests.
- Daemon and contracts verification after the simplification: `tsc --noEmit`,
  workspace typechecks, Biome (`--error-on-warnings`), ESLint
  (`--max-warnings 0`), and `vitest run --project daemon --project contracts`
  (78 files, 1,699 tests) all pass.
