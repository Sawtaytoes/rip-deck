# A disc MakeMKV cannot decrypt is not a disc fault

- **Status:** Accepted
- **Date:** 2026-12-04
- **Type:** Rip outcome / verdict model
- **Supersedes:** [A drive that leaves the USB bus is not a disc fault](2026-12-04-a-drive-that-leaves-the-usb-bus-is-not-a-disc-fault.md),
  in part: the saved `hub_fault` verdict of drives that left the bus together
  no longer says to press Reset bay on each of them, and the live alert of an
  event with a disc that has no decryption key sends the owner to each bay's
  own instruction instead (rule 6 below). The live alert's words for every
  other event stand.
- **Superseded by:** —
- **Related:** [A drive that leaves the USB bus is not a disc fault](2026-12-04-a-drive-that-leaves-the-usb-bus-is-not-a-disc-fault.md)
  (the same shape: a fact MakeMKV reports outranks every disc verdict).
  [MakeMKV never phones home](2026-11-23-makemkv-never-phones-home.md)
  (Rip Deck never fetches a key; the owner updates the key database).

## Decision

MakeMKV's `MSG:3303`, "The volume key is unknown for this disc - video can't be
decrypted", means MakeMKV's key database has no key for this disc. Rip Deck
treats it as its own failure, not as a fault of the disc.

1. **It is its own reason, `volume_key_unknown`.** The fold in
   `rip/outcome.ts` records `hasVolumeKeyUnknown`. `summariseRip` ranks it after
   a termination Rip Deck caused, an interactive prompt, and MakeMKV's expired
   key (`key_expired`), and before a lost drive, success, read errors, no
   titles, and empty output. So a rip that logged it fails as
   `volume_key_unknown`, even when MakeMKV then says "Backup done".
2. **It is not `key_expired`.** `key_expired` is MakeMKV's own registration
   key (codes 5021, 5052, 5055): every rip in every drive fails until it is
   refreshed. `MSG:3303` is one disc's decryption key; other discs still rip.
   Each has its own verdict, action, and words. An expired key still outranks
   it, because no rip can work until that key is refreshed.
3. **The fact is carried apart from the reason.** A stall timeout, a cancel,
   or a prompt can win the reason. The summary and the sealed feature vector
   also carry `hasVolumeKeyUnknown`, so the engine, a replay of the saved
   vector, and the card all see it. Vectors sealed before the field existed
   are read from `outcome.failureReason`.
4. **The rip's own sentence says what to do, and names no key source.** The
   bay outcome reads "MakeMKV does not have this disc's decryption key, so it
   could not decrypt the video. The disc is not at fault. Update the key
   database, then press Reset bay". When the drive also left the USB bus, the
   sentence says so ("…could not decrypt the video, and the drive left the USB
   bus…") and its instruction ends "when the drive is back", because Reset bay
   needs the drive. When another drive of its disconnect event has reported
   MakeMKV's key expired (`hasPeerKeyExpired`), as the sealed job saw it or as
   the event knows it when the rip returns, after a late report or a cancel,
   the instruction puts that key first, so the card still says it after a
   restart; a lost-drive outcome does the same. When another reason won, this sentence
   is appended. When MakeMKV's key had also expired, that key wins the reason,
   and the sentence says both, with one ordered instruction: "MakeMKV also
   does not have this disc's decryption key. MakeMKV's key has expired:
   refresh it first, then update the key database, then press Reset bay". When
   the `volume_key_unknown` verdict is published, its message already says
   this sentence, so the card's evidence leaves it out, whether it comes first
   or after the reason that won, and keeps the rest, such as that reason and
   where a partial copy was kept. Rip History shows the saved sentence and
   leaves out the verdict box when the sentence already says its message. Kernel I/O errors from MakeMKV's attempts to read the encrypted
   data are not counted as read errors on the card; they stay in the feature
   vector as diagnostics.
5. **The health engine gives no disc verdict.** A new `volume_key_unknown`
   verdict, with the `system` subject, the hardware tone, and the action
   `update_key_database`, comes before every disc verdict and before
   `drive_disappeared`. Only a flapping drive, MakeMKV's expired key, and
   drives that left the USB bus together (`hub_fault`) outrank it, because
   those are faults of the whole tower. Such discs are also kept out of the
   rule that blames a hub when several drives slow down together: several new
   discs with no key, in one bank, all stall, and that is not the hub. The
   engine applies this by drive, not by observation, so another observation
   of the same drive, such as a read error or a lost drive, cannot hide it.
   When the drive also left the USB bus on its own, the verdict's message names
   that too, with the same one instruction as the rip's sentence. The card does
   not add "retry in another drive to confirm": every drive fails the disc the
   same way.
6. **A disconnect event does not send that bay straight to Reset bay.** When
   the drive of a disc with no key left the USB bus with other drives, the
   live tower alert says that a disc there has no key and tells the owner to
   follow each bay's own instruction. When MakeMKV's key has also expired, the
   alert says to refresh that key first. The rip records the fact on its
   disconnect entry the moment MakeMKV reports both, so the alert says it
   while the rip still settles, before its outcome exists. The rip also keeps
   the fact (`hasVolumeKeyUnknown`) in its bay outcome, the bay ledger, the
   job, and the rip payload (`has_volume_key_unknown`), so a stall timeout or
   a prompt that wins the reason does not lose it. An older record without the
   fact is read from its reason. That bay's card does not shrink to a pointer at the alert,
   with the publish gate open (`hub_fault`) or shut (`unknown`), and keeps
   saying to update the key database first. When MakeMKV's key has also
   expired, the card gives one ordered instruction: "MakeMKV's key has expired:
   refresh it first, then update the key database, then press Reset bay". The
   saved `hub_fault` verdict of every drive in the event now reads "Several
   drives on the same USB hub left the USB bus together — this is the hub or
   its power, not your discs. Follow each bay's card to rip its disc again."
   (with "MakeMKV's key has also expired: refresh it first, then follow…" when
   a peer's key expired). It gives no Reset instruction for every bay, because
   after a restart the live alert is gone and that saved verdict can show
   beside a bay that needs the key database first. The event-wide "Press Reset
   bay on each of them" stays only on the live alert, when no bay of the event
   has a missing key.
7. **No structure check after `MSG:3303`.** Even when MakeMKV exits 0, Rip Deck
   does not walk the destination: nothing was decrypted, so the reason stays
   `volume_key_unknown` and the card does not say that nothing was written. A
   kept partial copy is still reported.
8. **Every screen gives the same one instruction.** When another verdict wins,
   such as a USB flap, the card does not add "retry in another drive", because
   every drive fails such a disc. When a peer's expired key is known only after
   the verdict was sealed, the verdict's instruction puts MakeMKV's key first
   too, and so does a plain lost-drive verdict. The daemon makes that change in
   one function (`keyFirstVerdictMessage`), for the published verdict, for Rip
   History, and in the bay's alert. The other way round, when a cancel returns
   before the seal learns of a peer's expired key, the saved outcome is read
   with its instructions key-first (`withKeyFirstInstructions`), gate open or
   shut. The dashboard card shows the bay alert's
   message with its evidence. The kiosk's bay detail gives a short cause and
   the instruction on their own line, above everything a 480×320 screen can
   clip. The instruction says that Reset bay is on the dashboard, because the
   kiosk has no Reset bay button for a failed bay.

## Context

Several 4K discs failed the same way. Each log reads, with paths and counts
made up:

```
MSG:5072,131072,1,"Backing up disc into folder \"…\"",...
MSG:3332,16908288,2,"Saved AACS dump file as …","Saved %1 dump file as %2","AACS","…"
MSG:3303,0,0,"The volume key is unknown for this disc - video can't be decrypted","The volume key is unknown for this disc - video can't be decrypted"
MSG:5069,128,0,"Backup failed","Backup failed"
[rip-deck] result=failed reason=empty_output termination=exited exit=0 kernel_io_errors=3 makemkv_read_errors=0
```

Each had a few kernel I/O errors. Rip Deck recorded `empty_output`, the card
said that nothing was written at the destination at all, and the health engine
called each disc `disc_marginal_slow`. That blamed the disc. The real cause was a missing
decryption key.

## Why

`MSG:3303` is MakeMKV saying directly why the copy failed. Without a key,
nothing on the disc can be decrypted, so no copy can be good, and the slow,
stalled reads and kernel I/O errors that follow say nothing about the disc's
surface. Reading them as disc evidence sends the owner to clean or replace a
disc that is fine.

The words name the key database and not where a key comes from. This
repository is public, and the owner's private runbook names the source.

## What we rejected

- **Folding it into `key_expired`.** That verdict says every rip fails until
  MakeMKV's key is refreshed. Here other discs rip normally, and refreshing
  MakeMKV's key does not help.
- **Leaving the reason as `empty_output` and only suppressing the verdict.**
  The card would still say nothing was written, which hides the one thing the
  owner can act on.

## What this does not fix

- **The card while the rip settles.** For up to 30 seconds after its drive
  left, the rip has no outcome yet, so the card shows a running rip and adds no
  Reset instruction, even when MakeMKV's key expired too. The alert already
  says that a disc there has no key.
- **A peer's expired key reported after this rip returned.** Its outcome is
  already written. The live alert and the card in a live event still say it.
  After a restart, nothing on this bay says it: the saved hub verdict uses the
  peers known when the job was placed. A rip cancelled while it settles is
  placed later, so its verdict says it only if the report came before then.
- **The stored verdicts of earlier jobs do not change** until those discs are
  ripped again.

## Evidence

- The logs show the sequence above. The job IDs, times, and paths are kept in
  the owner's private project notes, not in this repository.
- Tests use MakeMKV's real codes, flags, and strings, with made-up paths:
  `rip/outcome.test.ts` ("a disc MakeMKV could not decrypt is not a disc
  fault"), `rip/describeRipOutcome.test.ts` ("a rip MakeMKV could not
  decrypt"), `health/engine.test.ts` (the verdict, its rank, and no hub fault
  from several discs with no key), and `health/jobVerdict.test.ts` (the reason,
  the verdict, a replay, and the card agree, with and without a stall
  timeout winning the reason, and an older row read from its reason, and the
  message in a disconnect event), `api/towerView.test.ts` (the alert and the
  card's ordered instruction, with the gate open and shut, with the reason or
  a stall timeout winning, with an expired key, from an older record, and
  from saved verdicts after a restart, before the rip is sealed, for one bay
  that reported both keys, and for a restored bay after a peer's expired key
  with the gate shut), `health/disconnectWindow.test.ts` (the fact
  on the disconnect entry), `api/armView.test.ts`, `api/towerFeed.test.ts`,
  and `rip/bayLedger.test.ts` (the fact carried when a timeout won the reason,
  and the published card saying the sentence once),
  `web/src/components/TowerAlerts.test.tsx` (the card does not defer), and
  `rip/ripJobLostDrive.test.ts` (through the supervisor with a MakeMKV stub
  that exits 0: no structure check, and both keys; and a lost drive whose
  peer reported an expired key before it was sealed, while its log was held,
  or before a cancel returned), `web/src/components/History.test.tsx` (the
  sentence once in Rip History). `rip/describeRipOutcome.test.ts`,
  `health/engine.test.ts`, and `api/towerFeed.test.ts` also cover a lone lost
  drive with a missing key, with the gate open and shut, and the published
  card saying the sentence once when a stall timeout won.
