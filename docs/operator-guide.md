# Operator guide

Rip Deck watches every configured bay. An inserted disc starts automatically unless bay memory proves that the same completed disc is still present or the bay needs operator attention.

## Read a bay card

Each bay card shows the drive slot, disc name and type, current phase, progress, and health information.

A finished rip has three operator outcomes:

- `pass`: the backup completed without a detected problem.
- `warning`: a usable backup completed, but Rip Deck detected evidence that needs review.
- `fail`: no completed backup exists.

A warning is not downgraded to a pass and is not promoted to a failure when a verified copy exists. See the [read-error decision](decisions/2026-08-27-a-read-error-on-a-verified-backup-is-a-warning-not-a-failure.md).

### When a drive leaves the USB bus

A rip fails with "The drive left the USB bus during the rip" when the drive
disconnected while it was reading. The disc is not at fault, so do not clean or
replace it. When the drive is back, press Reset bay to rip the disc again. The
rip shows as running for 30 seconds after the drive left, so that every drive
that left with it is counted.

When two or more drives on the same USB hub disconnect within 30 seconds of the
first one, the tower shows one alert: "Several drives on the same USB hub left the
USB bus together". It names every affected bay, even before health verdicts are
published, and each of those cards points to it. Each card still shows its own
way back and where a partial copy was kept. The fault is the hub or its
power. Check the hub, then press Reset bay on each affected bay. A bay leaves
the alert when you reset it, and the alert stays until the last one is reset.
If MakeMKV also reported an expired key in any of those bays, the alert and
the bay both say so: refresh the key first, because every rip fails until it
is refreshed, and then press Reset bay. The alert, and the card of every bay
in it, keep saying it after that bay is reset. A copy made while the drive was gone is
still a failure, even when MakeMKV says the backup is done, because nothing has
verified that it is complete. See the
[lost-drive decision](decisions/2026-12-04-a-drive-that-leaves-the-usb-bus-is-not-a-disc-fault.md).

## Rip a data CD-ROM

Rip Deck reads a data CD-ROM with GNU ddrescue and publishes a folder named
`[DATA] <title>`. The folder holds the raw image and ddrescue's mapfile.

Three operator points:

1. **A data disc needs a name unless headless naming is enabled.** Rip Deck reads a name
   from the disc's volume label when there is one. Many data CD-ROMs — sampler
   libraries especially — carry no filesystem and therefore no label, and
   nothing else can read a name off one. The card asks. Type the name from the
   sleeve and press Rip. Set `RIP_DECK_ALLOW_UNNAMED_DISCS=true` to use
   `Unknown <job UUID>` automatically instead. The UUID links the folder to
   history, so identification can happen after ripping.
2. **Keep the mapfile.** It records every sector the drive could not read. A
   later ddrescue run resumes from it and tries only those sectors again.
   Deleting it makes a partial image unrepairable.
3. **"No ISO 9660 filesystem" on a success line is normal.** Many data discs
   hold no filesystem. The image is still complete. The line that reports
   completeness is the sector count, not the filesystem.

A disc that carries **both** audio tracks and a data session is ripped as an
audio CD, and its data session is not imaged. The bay card says so.

## Control a rip

The dashboard can cancel a running rip. Cancellation waits for that job to stop before it opens only the matching tray.

Normal rips show Cancel. Keep trying appears only for a known issue that permits continued reading. A rip that stops advancing is one: the card turns amber and reads Stalled, and Keep trying stops the watchdog from abandoning it. A drive that stops answering, or a rip the watchdog is already stopping, gets no Keep trying. Hover over or focus a control for its explanation. Select a bay chip to open its drive details. Use the action on the affected bay instead of power-cycling the tower during other rips.

## Use tray controls safely

Bulk tray commands move one motor at a time. Simultaneous tray motors on the shared USB tower can disconnect the complete bus, so Rip Deck never runs two tray moves together.

A drive that does not answer a tray command within 20 seconds is reported for its own bay only. The other bays still move. If the command is stuck inside the kernel, Rip Deck resets that drive's USB connection and asks you to press the control again. It never resets a bay that is ripping. The drive leaves the bus for a few seconds and returns, and a finished disc in it stays held.

Close trays shuts every drawer Rip Deck opened. A rip in another bay does not stop it. The ripping bay's own drawer is never commanded, because that drawer is already shut and a motor command mid-read can destroy the copy. A targeted close against a ripping bay is still refused. See the [close-during-a-rip decision](decisions/2026-09-11-close-trays-closes-the-safe-bays-during-a-rip.md).

Do not restart the service or power-cycle the tower while any bay is starting or ripping.

## Retire a finished card

Use Mark as taken out after you remove a disc and a drive continues to report stale media state. The action clears the finished card and its loaded-disc reminder without deleting the permanent history.

## Review leftovers

The leftovers panel lists incomplete and duplicate output. A live rip remains visible but locked. Rename refuses an existing destination instead of overwriting it, and Delete refuses any path claimed by an active rip.

## Review older rips

Open `/history` to search and filter the permanent rip log. See [Rip history](history.md) for API queries and data limits.

## Audio metadata and headless ripping

With `RIP_DECK_ALLOW_UNNAMED_DISCS=true`, audio CDs first try MusicBrainz.
If cyanrip refuses because no release metadata was found, Rip Deck retries
without MusicBrainz using `Unknown <job UUID>`. FLAC, AccurateRip, drive
offsets, and read-error checking remain enabled. An operator-supplied audio
name is used as manual album metadata without a lookup.

Audio stdout and stderr are saved with the job logs. Missing metadata does
not imply a damaged disc. Blank media and uncertain disc types remain held;
the headless option changes naming, not disc-type detection.
