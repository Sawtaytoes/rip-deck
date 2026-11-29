# A partial-output sentence is checked when written and when replayed

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** Reporting
- **Supersedes:** —
- **Superseded by:** —
- **Related:** [Rip history is an append-only log](2026-08-27-rip-history-is-an-append-only-log-beside-the-job-files.md).
  This decision changes no stored history row.

## Decision

A failed rip may say `Partial output KEPT at <path>`. That sentence is now
checked against the disk at two moments.

1. **When it is written.** Every ripper looks for the folder before it claims
   it. The MakeMKV path already did. The audio-CD and data-disc paths now do.
   A folder that is gone gives `No partial output was left`.
2. **When it is replayed.** A stored sentence whose folder is gone is reworded
   to `Partial output was kept at <path>, but that folder is no longer there`.
   This happens in three places: the History endpoint on every request, the bay
   ledger when the daemon starts, and each latched bay about once a minute.
   The same re-read puts the claim back when the folder is there again.

A disk that will not answer changes nothing. The sentence stays as it is. Each
look at the disk is given three seconds, so a destination that has stopped
answering cannot hold the History page or the daemon's startup.

The three seconds limit the wait and not the look itself, because a `stat`
cannot be cancelled. So the looks go out one at a time, and a look that has not
come back is the last one sent until it does. Every look in between is
`unknown` at once. A destination that has stopped answering then keeps one of
the daemon's four file-system threads and no more.

The history file is not edited. The History endpoint rewords the sentence in its
answer only. The bay ledger is current state, so the corrected sentence is
written back to it.

## Context

On 2026-09-11 a `stall_timeout` rip reported
`Partial output KEPT at /media/Disc-Rips/.rip-deck-incomplete-<job>`. The folder
was later not there. The capture for that job shows MakeMKV created the folder
and wrote into it, and the daemon found it when the rip failed. It was removed
afterwards.

Nothing in the daemon removes a partial-output folder by itself. The operator
can delete or rename one from the leftovers panel, and anyone can remove one by
hand. The sentence was frozen when the rip ended, so it stayed on the bay card
and in the history after it stopped being true.

## Why

A sentence about a folder can only stay true if something looks at the folder.
The folder's name contains the job id, so the stored sentence already names
exactly what to check. Rewording at read time keeps every old row truthful
without editing any of them.

The path in the sentence is the daemon's own view of the destination. In a
container it is the mount point inside the container, which is where the check
runs.

The re-read works in both directions because "not there" has two causes. The
folder was removed, or the destination was not mounted when the daemon looked.
The bay ledger keeps the reworded sentence, so a one-way correction made while
the destination was not mounted would stay wrong after the folder could be seen
again.

## What we rejected

- **Past tense only.** `was kept at` is true for ever, and it still sends the
  reader to look for a folder that is gone.
- **Editing the history file.** The history is append-only by decision.
- **A check in the poll loop that is awaited.** A destination that stops
  answering must not stop the poll. The check is started and not waited for.
- **A look with no time limit.** One hung look would hold the History page for
  as long as the destination stayed silent, and it would be the last look the
  bay re-read ever made.
- **A time limit alone.** Each look that ran out of time would leave its `stat`
  behind on a file-system thread. The bay re-read would add one each minute,
  and one History page could add several at once. After four, every file call
  in the daemon would wait behind them: the drive probe, the ledger write, and
  the two writes of a USB reset.

## What this does not fix

- One `stat` on a destination that never answers is still out. A process with
  a file call in flight does not end by itself, so the daemon then waits for
  the runtime's SIGKILL at shutdown.
- The two other closing sentences, `No partial output was left` and
  `Rip Deck could not check whether partial output is at <path>`, are written
  once and are not re-read.
- The look when a sentence is written and the looks of a replay share one
  gate. A rip that fails while a look has not come back therefore writes
  `Rip Deck could not check whether partial output is at <path>` at once, and
  does not look. That sentence is true, and it is not re-read.

## Evidence

- `partialOutput.test.ts` covers the states of one folder for a
  `stall_timeout` report: never created, still there, removed since, and there
  again. It also covers a look that never comes back, that no second look is
  sent behind it, that the looks of one page go out one at a time, and that a
  page behind a look that hangs is answered within one time limit. A look
  asked while another has not come back is answered at once. After a page ran
  out of time behind one slow look, the looks that only waited are never sent,
  and the next look goes out as usual.
- `historyEndpoint.test.ts` and `watcher.test.ts` cover the replay on the
  History page, on a running bay, and after a restart. Both cover a disk that
  never answers, and `watcher.test.ts` covers the claim being put back. It also
  covers the bay re-read sending nothing while a look is still out, and looking
  again once that look has come back.
- `watcher.test.ts` also covers a look that comes back after the operator has
  pressed Try again. The answer is about a sentence that is no longer on the
  bay, and it changes nothing, both while the next rip runs and after it has
  ended.
- `cyanripJob.test.ts` covers an audio CD whose folder is gone before the rip
  is abandoned.
- `headlessRipping.test.ts` covers a data disc and an audio CD that fail with
  the folder still there, and with the folder gone.
