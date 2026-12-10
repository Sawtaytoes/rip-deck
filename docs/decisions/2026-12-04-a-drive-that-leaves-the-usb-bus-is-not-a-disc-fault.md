# A drive that leaves the USB bus is not a disc fault

- **Status:** Accepted
- **Date:** 2026-12-04
- **Type:** Rip outcome / verdict model
- **Supersedes:** [A read error on a verified backup is a warning, not a failure](2026-08-27-a-read-error-on-a-verified-backup-is-a-warning-not-a-failure.md),
  in part: a "No such device" line is not a read error, and a backup made while
  the drive was gone is a failure, not a warning. Everything else stands.
- **Superseded by:** [A disc MakeMKV cannot decrypt is not a disc fault](2026-12-04-a-disc-makemkv-cannot-decrypt-is-not-a-disc-fault.md),
  in part: the saved `hub_fault` verdict's message (rule 6) now sends the owner
  to each bay's card. The live alert's words (rule 7) stand, except in an
  event with a disc that has no decryption key, where the alert sends the
  owner to each bay's own instruction.
  [The disconnect window normalizes active entries without pair replay](2026-12-10-disconnect-window-normalizes-active-entries-without-pair-replay.md),
  in part: the disconnect window no longer retains `knownPairs` across pruned
  events or replays drops and pairs in time order to freeze closed events
  (rule 6, and rule 7's open-only regrouping and closed-event id freeze
  clauses).
- **Related:** [The rip tower's USB wedge is explained by a USB cable fault](2026-07-24-a-usb-cable-fault-explains-the-wedge.md)
  (the bank drop itself, and why the engine correlates up the hub chain).
  [A stale bay can be reset without restarting Rip Deck](2026-09-08-a-stale-bay-can-be-reset-without-restarting-rip-deck.md)
  (Reset bay, the way back).

## Decision

A MakeMKV `MSG:2003` whose error parameter is `Posix error - No such device`
(ENODEV) or `Posix error - No such device or address` (ENXIO) means the kernel
removed the drive while MakeMKV was reading it. Rip Deck treats it that way.

1. **It is not a read error.** The fold in `rip/outcome.ts` counts it in
   `driveDisappearedErrorCount`. It does not count it in `readErrorCount`, and
   it records no offset in `errorLbas`. So it never reaches the
   scratched-or-dirty pattern and never becomes a read-error warning.
2. **The rip fails with `drive_disappeared`.** `summariseRip` ranks it after a
   termination Rip Deck caused, an interactive prompt, and an expired key, and
   before read errors and empty output. It fails the rip even when MakeMKV says
   "Backup done" and the structure check passes, because nothing has verified
   that a copy made while the drive was gone is complete.
3. **The rip's own sentence explains it.** The bay outcome reads "The drive left
   the USB bus during the rip, so the rip stopped. The disc is not at fault.
   Press Reset bay to rip it again". The bay card shows this sentence even when
   no health verdict is shown. The read-error count on the card is MakeMKV's
   count of genuine read errors only. Kernel I/O errors logged while the device
   was removed stay in the feature vector as diagnostics.
4. **The lost drive and the key are carried apart from the reason.** A rip has
   one failure reason, and a stall timeout, a cancel, or a prompt that Rip Deck
   answered can win it. The summary and the sealed feature vector also carry
   `hasDriveDisappeared` and `hasKeyExpired`, which are true whenever MakeMKV
   reported them. When another reason wins, the outcome text keeps that reason
   and appends one sentence. When the drive left, that is the lost-drive
   sentence, whatever won the reason. When the key had also expired, its way
   back is the key first: "MakeMKV's key has expired: refresh it first, then
   press Reset bay to rip it again", because a new rip cannot succeed until
   the key is refreshed. Without a lost drive, an expired key that did not win
   the reason appends the key sentence. The card's read-error count leaves out
   kernel I/O errors whenever the drive left.
5. **The health engine gives no disc verdict.** The engine reads both facts
   from the sealed vector's outcome, and from `outcome.failureReason` for
   vectors sealed before those fields existed. The live rip passes neither as
   separate evidence, so the live verdict, a replay of the saved vector, and
   the outcome text come from one source and agree. One drive gets the new
   verdict `drive_disappeared`, with the same three facts as the outcome
   sentence. It is a `drive` verdict with the hardware tone and `check_drive`,
   like its sibling `enumeration_flap`. The card does not add "retry in another
   drive to confirm" to it, because the drive left; retrying elsewhere would
   confirm nothing. When one drive has several observations, a lost drive in
   any of them gives `drive_disappeared`, whatever their order.
6. **Several drives that leave together are one hub fault.** Each rip records
   the moment it first sees its drive gone in a shared, bounded, in-memory
   window (`health/disconnectWindow.ts`). The moment is taken on the daemon's
   monotonic clock, so a wall-clock step cannot split or join events; the wall
   clock time is kept for display. Each disconnect is known by its job, never
   by a wall-clock time. In time order, each disconnect joins the earliest
   event that is under the same root port, started at most 30 seconds before
   it, does not already hold its drive, and started after the disconnect's own
   job did; otherwise it starts an event. So a drive that keeps dropping cannot
   stretch one event, a rip that started after an event began, such as a
   bay's next job after Reset bay, never joins it, and the same disconnects
   give the same events in any order they are recorded. An event's id is its
   first disconnect's job. Its root port is kept beside the id, so a
   companion pair learned while the event is open can rename the root
   without changing the id.
   Drives on
   different root ports share no hub, so they are never one event. A USB 3 hub
   appears twice in sysfs, on a High Speed bus and on a SuperSpeed bus, so each
   rip reads its drive's hubs as physical hubs when it starts, while the hub is
   present: a hub whose companion port the kernel's `peer` links confirm, in
   both directions, is named by both paths (for example `1-4.2/2-4.2`). Any other hub keeps
   its own path. Before grouping, every hub is given one name across all the
   drives (`normalizeHubChains`): a confirmed pair names both of its paths
   everywhere, so a drive whose read failed on either speed still meets its
   siblings, in any order. The window keeps each confirmed pair it has seen
   while any kept disconnect has a hub that the pair names, so dropping an
   old event, or seeing many other pairs, never splits a kept one. An event closes
   30 seconds after its first drop. Its drives, its id, and its names are
   then fixed, with the pairs known by then: the window replays drops and
   pairs in time order, and a pair learned later names only events that are
   still open, so it can never merge two closed events or change a verdict
   already saved. A lost-drive job
   saves its own chain and each peer's chain as the window grouped them, with
   every pair the window knows, in the outcome (`physicalHubChain`) and in
   each peer. So the verdict, a replay, and the alert group the drives the
   same way. The window keeps at most
   64 disconnects of events the tower no longer shows, and drops those a day
   older than the newest one, a whole
   event at a time, but it never drops an event while the tower still shows
   any of its jobs, so its alert keeps its id until the last bay is reset. A
   kept event is still bounded: it spans at most 30 seconds and holds one entry
   per drive. When the rip's child exits,
   sampling stops, and the job's read-error
   count is taken from MakeMKV's final count, so an error logged after the last
   sample still counts. A lost-drive job then
   waits until 30 seconds after its drive left, on the monotonic clock. Its
   event takes drives for 30 seconds from its first drop, which is no later
   than this one, and each rip records its drive the moment it reads its first
   lost-drive line, so after the wait every drive of the event is recorded. It
   returns only once the clock is past that time, checked again after each
   timer, because the event still takes a drop at exactly the end of its
   window and a timer can fire a fraction early. A cancel does not cut the
   wait short: the rip stops at once, and the job is sealed and judged when
   its event closes. A daemon shutdown does end it, and the job is judged
   at once with the drives recorded so far, so the wait never outlasts the
   container's stop grace. The daemon's stop also waits for the seals of
   rips cancelled earlier, so their verdicts are written before it exits. A rip that lost its drive skips the walk of its
   output, because the lost drive decides the reason anyway. The job is judged with the other drives of its event,
   and those drives are saved in its outcome (`disconnectPeers`), so a
   replay of the saved vector reaches the same verdict. Two or more distinct
   drives give `hub_fault`, naming the deepest hub that all of them share, with
   the message "Several drives on the same USB hub left the USB bus together —
   this is the hub or its power, not your discs. Press Reset bay on each of
   them to rip its disc again." When a peer's key had expired, as saved with
   that peer, the message says to refresh the key first. The engine applies the
   same root-port rule when
   it is handed drives from several roots. The hub rule for stalled drives now
   also counts distinct drives, so two jobs from one drive are not a hub fault.
7. **The tower shows each event as one alert.** The alert is built from the
   window's event, not from the bays' saved verdicts. So it names every bay of
   the event even when their verdicts differ, and it shows while the publish
   gate hides the verdicts, because the event is an observed fact, like the USB
   flap alert. It is never announced. A bay leaves the alert when Reset bay
   starts a new job there, and the banner stays, even with one bay left, until
   the last one is reset. When MakeMKV's key had also expired in any bay of the
   event, the banner says so: "…not your discs. MakeMKV's key has also expired:
   refresh it first, then press Reset bay on each of them to rip its disc
   again." The rip records the expired key in the event as soon as MakeMKV
   reports it, and the event keeps it after that bay is reset, because the
   bays left cannot rip either. The bays shown choose only the labels. It says
   this with the gate open or shut, and with one bay left. A card with an
   expired key never says "retry in another drive": no drive can rip until the
   key is refreshed. On every card of a key-blocked event, "Press Reset bay to
   rip it again" becomes "MakeMKV's key has expired: refresh it first, then
   press Reset bay to rip it again", or that sentence is added when the card
   gave no instruction, and kept when the rip already gave it. So a card gives
   one instruction, the alert's, and keeps what happened and where a partial
   copy was kept. A hub
   verdict never says "retry in another drive" either: the gate marks every
   published verdict suspected, but the hub is the suspect, not the disc.
   Each alert has an `id`: the first disconnect's job, for an event, or
   `verdict:<kind>` for a group of bay verdicts. A late sibling never changes
   an event's id. While two events on the two speeds of one hub are both
   open, a drop that confirms their pair lets the window place their drives
   again. A later drive joins the earlier event only if it meets that
   event's rules: it dropped within 30 seconds of the event's first drop, its
   rip started at or before that drop, and its drive is not already in the
   event. When every drive of the later event qualifies, the two alerts
   become one under the earlier id, and the later id disappears. Once an
   event has closed, its id is fixed. Two events are two alerts, and an event is
   never folded into a hub whose drives only slowed down. A card defers to the
   banner only when the banner shows that card's drive and states that card's
   trouble. A deferring card still shows its own lines under the pointer: its
   way back, a blocker such as an expired key, and where its partial copy was
   kept. A bay whose key had also expired keeps its own key verdict.
8. **Genuine read errors are unchanged.** `Posix error - Input/output error`
   (EIO), every `Scsi error - …` sense-code message, MakeMKV's internal errors,
   and the CSS probe rule keep their behavior exactly.

The match is the whole parameter, anchored, so a message that only contains the
words does not match. The robot log's last line now also reports
`makemkv_drive_disappeared_errors=<n>`.

## Context

When a USB hub resets during a rip, the kernel removes every drive under it.
MakeMKV keeps reading, and each read now fails with ENODEV at whatever offset it
asks for next. The log of such a rip ends with lines of this shape (offsets,
file names, and the folder made up):

```
MSG:2003,16777216,3,"Error 'Posix error - No such device' occurred while reading '/BDMV/STREAM/00005.m2ts' at offset '50331648'",...
MSG:5003,0,2,"Failed to save title /BDMV/STREAM/00005.m2ts to file …",...
MSG:2003,0,3,"Error 'Posix error - No such device' occurred while reading '/BDMV/STREAM/00002.m2ts' at offset '0'",...
MSG:5079,128,1,"Backup done but N files failed hash check",...
```

Rip Deck counted every one of those lines as a disc read error and fed their
offsets to the scratched-or-dirty pattern. A hub reset during several rips was
reported as a mix of `disc_scratched` ("cleaning will not help. Source another
copy.") and `disc_read_error` ("Retry this disc in another drive"), although
the discs read normally until the drive left. Some "offsets" were not file
positions at all: MakeMKV also tries reads of the drive itself, and a few of
those were enough to make a "continuous band".

## Why

ENODEV is the kernel's answer for a device that is no longer there. It says
nothing about the disc, and every read after it fails at whatever offset
MakeMKV asks for next. Counting those reads as disc damage turns one hub fault
into a shelf of bad discs, which is the error the health engine was built to
prevent. The advice it produced was harmful: "Source another copy" for a disc
that can be ripped again in the same drive.

ENXIO is included although no capture has it yet. Linux returns it when a block
device is opened after its disk was deleted, which is the same event seen
through an open instead of a read. EIO is excluded on purpose: a drive that is
present and cannot read a sector is real disc evidence.

The 2026-08-27 rule made a verified backup with read errors a success with a
warning, because a damaged disc cannot give a better copy. A lost drive can:
the same disc in the same drive reads again after Reset bay. MakeMKV can also
say "Backup done" after the drive is gone, and the structure check cannot tell
whether every file is whole. So a backup made while the drive was gone is a
failure that asks for a new rip, not a warning on a copy of unknown
completeness.

Key expiry outranks a lost drive because the health engine already lets key
expiry outrank every other signal. Ranking the two the same way in both places
keeps one job's reason and verdict in agreement.

A new verdict kind was needed for one drive. `hub_fault` says "Several drives on
the same USB hub", and `enumeration_flap` says the drive "keeps disconnecting",
which needs three events. Neither is true of one drive that left once. Where
several drives did leave together, the engine reuses `hub_fault` instead of a
parallel kind. It names the deepest hub they all share, not `findFaultyHub`'s
deepest hub with two drives, which can name an internal chip that holds only
some of the drives that left.

The window records the moment a drive left, not the moment its rip ended,
because rips end at different times after the same hub reset: one ends at once,
and another keeps going until MakeMKV gives up. Every drive under the hub is
removed at the same instant, and a MakeMKV that is copying notices on its next
read, so the first "No such device" lines of one event arrive close together.
The `hub_fault` template says the drives "stopped responding", which is the
collapse rule's evidence. Drives that left need Reset bay, so that verdict has
its own message. The tower alert comes from the event and not from the
verdicts, because the verdicts of one event can differ, and because the publish
gate exists to hide guesses, not observed facts.

## What we rejected

- **Rewriting the verdicts of earlier jobs when a late sibling arrives.** Saved
  verdicts are read once and cached as final, and rewriting them would change a
  record after it was shown. Waiting until the event can take no more drives
  gives the same answer without a rewrite.
- **Counting the lines and only suppressing the verdict.** The rip would still
  say `read_errors`, the history would show thousands of read errors, and a
  finished copy could still be called a success with a warning.
- **Matching "No such device" as a substring.** It would also match a longer
  message that only starts with those words.
- **Bumping `HEALTH_FEATURE_SCHEMA_VERSION`.** `readErrorCount` was always
  documented as genuine SCSI read errors, so excluding the lost-drive lines
  restores that meaning instead of changing it. A bump would also empty the
  corpus that opens the publish gate.

## What this does not fix

- **A lost-drive rip is judged up to 30 seconds after its drive left.** Its
  card shows the rip as running until then. A cancelled rip stops at once;
  its verdict still waits for the event to close. A daemon shutdown during
  the wait judges the job at once, with the drives recorded so far, so a
  sibling that had not yet reported can be missing from its verdict.
- **Two drives whose hub links were both unread can stay apart.** When a rip
  cannot read the `peer` links at its start, its drive keeps its port path's
  own hubs. A sibling on the hub's other speed whose read also failed shares no
  path with it, so the two are separate lost drives.
- **A daemon restart forgets the window.** A restart cancels every rip anyway.
  After one, the saved verdicts are all that is left, and the tower groups them
  by kind and message.
- **The stored verdicts of earlier jobs do not change** until those discs are
  ripped again.
- **The bank drop itself.** Its cause is still the open question in
  [hardware](../hardware.md#when-the-whole-drive-bank-drops).

## Evidence

- Logs of rips cut short by a hub reset end in a run of "No such device" lines.
  MakeMKV may still log "Backup done" or "Backup done but N files failed hash
  check" after them, or MakeMKV may crash. A job can also log genuine internal
  errors just before the first "No such device" line; those stay read errors.
- Replaying the full logs of such an event through the new fold and engine
  gives `reason=drive_disappeared` and verdict `drive_disappeared` for every
  job, and no lost-drive offset in `errorLbas`. With a stall timeout forced as
  the reason, every job still gets verdict `drive_disappeared`. With every
  drive recorded in the disconnect window close together, every job gets
  `hub_fault` naming the hub above all of them. The logs carry no timestamps,
  so the replay assumes those times.
- The dates, job IDs, port paths, counts, and full log excerpts are kept in the
  owner's private project notes, not in this repository.
- Tests: `rip/outcome.test.ts` ("a drive that left the USB bus is not a disc
  fault") uses MakeMKV's real error strings, codes, and flags, with made-up
  offsets, files, drive names, and folders. `health/disconnectWindow.test.ts`
  covers the window. `health/jobVerdict.test.ts` judges two drives under one
  hub that left together as `hub_fault`, and separate events as
  `drive_disappeared`, keeps an unrelated drive on another root out of the
  pair's hub, and replays a saved hub verdict from the vector alone. It also
  checks that the live verdict, a replay, and the card agree when an expired
  key, a lost drive, and a stall timeout meet. `api/towerView.test.ts` checks
  the event alert for a late sibling, with the gate shut, after a reset, for two
  events, beside a collapse hub fault, and with an expired key in the last bay,
  with the gate open and shut. `health/disconnectWindow.test.ts` also checks
  that an event whose jobs are still shown survives a much later disconnect and
  a flood of others, that a resolved event is dropped by age and by count, that
  a drive dropping every 29 seconds never stretches an event, that an expired
  key stays on the event after its bay is reset and is recorded the moment it
  is reported, that the two speeds of one hub join, including a paired chain
  with a raw one, while unrelated roots do not, that a bay's next job never
  joins its last job's event, that every order of three disconnects gives the
  same events, that a wall-clock step changes no grouping, that a raw path on
  each speed and a confirmed pair name one hub in every order, that a
  wall-clock rollback keeps two jobs apart with their own event ids, and that a
  rip started after an event began stays out of it. `drives/sysfs.test.ts` reads companion ports from a made-up sysfs
  tree, and refuses a link that does not point back. `api/towerView.test.ts`
  keeps the key message whichever bay is reset first, with the gate open and
  shut, and that the card, from the rip's real outcome sentence, gives one
  instruction and keeps its partial-output line. `health/jobVerdict.test.ts` judges the two
  speeds of one hub, a paired chain with a raw one, and a raw path on each
  speed with a confirmed pair, as `hub_fault`, live and on replay, and words it with the key when a peer's key expired. `rip/sampler.test.ts` checks that a
  frozen sampler takes no more samples and keeps a read error logged after the
  last one. `rip/ripJobLostDrive.test.ts` runs the supervisor with a
  stand-in for makemkvcon: a cancelled rip returns at once and is judged only
  when its event closes, a daemon stop judges it at once and leaves no wait
  running, a stop after an earlier cancel waits for that seal to finish, a
  cancel while the rip is still starting never starts makemkvcon, and a lost
  drive skips the walk of the output. The web `TowerAlerts.test.tsx` checks the banner from two bays to
  one to none, that a card keeps an expired key, and that neither a key card
  nor a hub card says "retry in another drive".
- Screenshots of Storybook stories with made-up bays, before and after the
  change, are in `docs/images/2026-12-04-lost-drive/`: the shared banner, its
  one-bay state, the banner and the card with an expired key, the card
  with the gate shut, and a hub card that keeps its own lines, alone and on
  the dashboard (the `routes/dashboard--hub-fault` shot, cropped). The
  stories are `SharedDisconnect`,
  `SharedDisconnectOneBayLeft`, and `SharedDisconnectWithExpiredKey` in
  `TowerAlerts.stories.tsx`, and `ExpiredKeyInSharedEvent`,
  `SharedWithKeyWhileGateShut`, and `SharedHubWithOwnLines` in
  `VerdictBadge.stories.tsx`.
  `rip/describeRipOutcome.test.ts`, `api/towerFeed.test.ts`,
  `health/engine.test.ts`, `health/jobVerdict.test.ts` (including a stall
  timeout and a prompt that win the reason over a lost drive, through the
  reason, the verdict, and the card), and the web `RipCard.test.tsx` cover the
  sentence, the card with and without a saved verdict, precedence, the hub
  rule, and the Reset bay control.
