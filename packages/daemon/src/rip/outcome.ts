import {
  getIsMakemkvBackupCompleteMessage,
  getIsMakemkvBackupFailureMessage,
  getIsMakemkvHashCheckFailureMessage,
  getIsMakemkvPrompt,
  getIsMakemkvScrambledSectorError,
  getMakemkvTitlesSavedFromMessage,
  type MakemkvEvent,
  makemkvKeyFailureMessageCodes,
  makemkvMessageCode,
  makemkvTitlesSavedMessageCodes,
} from "@mux-magic/tools"
import {
  type FailureReason,
  isRipSuccessful,
  type RipMode,
  type RipWarning,
} from "@rip-deck/contracts"

/**
 * Deciding whether a rip actually worked.
 *
 * This is the reason the project exists. `makemkvcon` exits 0
 * after saving zero titles, and exits 0 after read errors it
 * merely logged — so an exit-code check reports success on a
 * corrupt or empty rip. That is ARM's #1298, open eighteen
 * months, and it is why `isRipSuccessful` takes three inputs
 * instead of one.
 *
 * Everything here is a pure fold over parsed events, so the
 * decision can be replayed from a captured log and asserted
 * exactly, without a disc.
 */

export type RipObservations = {
  /** From MSG:5004. Null until the copy reports completion. */
  titlesSaved: number | null
  /**
   * GENUINE SCSI read errors reported by MakeMKV (MSG:2003).
   *
   * ⚠️ Excludes the CSS handshake probe — see `hasBackupStarted`
   * and `cssProbeErrorCount`. This is the count a warning is
   * written from, so a number here means the disc really did
   * refuse to give up a sector.
   */
  readErrorCount: number
  /** Error offsets as sector numbers, for scratch-vs-dirt. */
  errorLbas: number[]
  /**
   * The copy has begun — `MSG:5072`, "Backing up disc into
   * folder …".
   *
   * The divider that makes a read error mean something. Before
   * it, MakeMKV is still opening the disc and negotiating the
   * key; after it, every byte it reads is a byte it is copying.
   */
  hasBackupStarted: boolean
  /**
   * CSS probe errors that were NOT counted as read errors.
   *
   * Recorded rather than silently dropped, because "we saw one
   * and deliberately ignored it" and "there were none" are
   * different facts and only one of them is normal for a
   * protected DVD. Nothing acts on it; it exists so a capture
   * can be audited against the rule.
   */
  cssProbeErrorCount: number
  /**
   * Reads that failed because the drive was no longer there —
   * `MSG:2003` carrying "Posix error - No such device" (ENODEV)
   * or "No such device or address" (ENXIO).
   *
   * Counted apart from `readErrorCount`, and never given an
   * offset in `errorLbas`, because neither number is about the
   * disc. The kernel removed the drive from the USB bus while
   * MakeMKV was reading it; every read after that fails, at
   * whatever offset MakeMKV happened to ask for next. Counted as
   * read errors, a hub reset turns healthy discs into
   * "scratched" and "retry in another drive" verdicts. See
   * `getIsMakemkvDriveDisappearedError`.
   */
  driveDisappearedErrorCount: number
  /** MakeMKV said so itself — `MSG:5070` / `MSG:5081`. */
  hasBackupCompleted: boolean
  /** MakeMKV said the backup FAILED — `MSG:5069` / `MSG:5080`. */
  hasFailureMessage: boolean
  /** `MSG:5085` — MakeMKV is hash-verifying this backup itself. */
  hasContentHashTable: boolean
  /**
   * MakeMKV's own hash check reported corrupt files.
   *
   * Matched by text; see `getIsMakemkvHashCheckFailureMessage` for why the
   * code is not known yet.
   */
  hasHashCheckFailure: boolean
  /** MSG 5021 / 5052 / 5055 — the key needs refreshing (D8). */
  hasKeyExpired: boolean
  /**
   * MSG 3303 — "The volume key is unknown for this disc". MakeMKV
   * has no decryption key for this disc, so it could not decrypt
   * it. A different key from the one above.
   */
  hasVolumeKeyUnknown: boolean
  /**
   * The question makemkvcon asked, if it asked one.
   *
   * BOXYESNO means it is blocked waiting for an answer that a
   * robot-mode pipe will never supply. Recording the text is the
   * whole point: without it the job just looks hung, and the one
   * piece of information that would explain it is lost.
   */
  interactivePrompt: string | null
  /** Malformed lines seen, as a parser-health signal. */
  malformedLineCount: number
}

export const createRipObservations =
  (): RipObservations => ({
    titlesSaved: null,
    readErrorCount: 0,
    errorLbas: [],
    hasBackupStarted: false,
    cssProbeErrorCount: 0,
    driveDisappearedErrorCount: 0,
    hasBackupCompleted: false,
    hasFailureMessage: false,
    hasContentHashTable: false,
    hasHashCheckFailure: false,
    hasKeyExpired: false,
    hasVolumeKeyUnknown: false,
    interactivePrompt: null,
    malformedLineCount: 0,
  })

/**
 * The `%1` of a `MSG:2003` that means the drive is gone.
 *
 * MakeMKV renders the POSIX error with `strerror`, so these are
 * the C library's own words for ENODEV and ENXIO:
 *
 *  - **ENODEV, "No such device"** — captured. Rips cut short by
 *    a hub reset end in a run of these, on the drive itself and
 *    on files at offset 0.
 *  - **ENXIO, "No such device or address"** — not captured yet.
 *    It is what Linux returns when a block device is opened after
 *    its disk was deleted (`bdev_open` refuses a disk that is no
 *    longer live), which is the same event seen through an open
 *    instead of a read.
 *
 * "Input/output error" (EIO) is deliberately NOT here. That is
 * the error a drive returns when it is present and a sector would
 * not read, which is exactly the disc evidence the health engine
 * needs. Neither are the `Scsi error - …` sense-code messages.
 *
 * Matched against the whole parameter, anchored, so a future
 * message that merely mentions a device cannot match.
 */
const DRIVE_DISAPPEARED_ERRORS: readonly string[] = [
  "Posix error - No such device",
  "Posix error - No such device or address",
]

/**
 * Did this read fail because the drive left the bus?
 *
 * Reads `params[0]`, the `%1` of "Error '%1' occurred while
 * reading '%2' at offset '%3'", rather than the rendered message.
 */
export const getIsMakemkvDriveDisappearedError = (
  event: MakemkvEvent,
): boolean =>
  event.type === "MSG" &&
  event.code === makemkvMessageCode.READ_ERROR &&
  DRIVE_DISAPPEARED_ERRORS.includes(
    (event.params[0] ?? "").trim(),
  )

/** Bytes per optical sector, for offset -> LBA conversion. */
const SECTOR_BYTES = 2048

/**
 * Best-effort LBA for a read error.
 *
 * MakeMKV reports a byte offset inside the disc image rather
 * than an LBA, and which parameter carries it varies by message
 * format, so the largest plausible integer wins. This feeds the
 * scratch-vs-dirt clustering, which cares about whether errors
 * bunch together — so an approximate sector is useful and a
 * wrong one is merely noise, never a wrong verdict on its own.
 */
export const parseReadErrorLba = (
  params: string[],
): number | null => {
  let best: number | null = null

  for (const param of params) {
    // Anchored so a value with trailing junk is rejected rather
    // than silently truncated to its numeric prefix.
    if (!/^\d+$/.test(param.trim())) continue

    const parsed = Number.parseInt(param.trim(), 10)
    if (!Number.isSafeInteger(parsed)) continue

    if (best === null || parsed > best) best = parsed
  }

  // Small integers are counters and codes, not disc offsets.
  return best === null || best < SECTOR_BYTES
    ? null
    : Math.floor(best / SECTOR_BYTES)
}

/**
 * "The volume key is unknown for this disc - video can't be
 * decrypted". Not in `@mux-magic/tools`' code table, and not one
 * of its registration-key codes (5021, 5052, 5055): those are
 * MakeMKV's own key, and this is the disc's.
 */
const VOLUME_KEY_UNKNOWN_MESSAGE_CODE = 3303

/** Fold one parsed event into the observations. */
export const observeOutcomeEvent = (input: {
  observations: RipObservations
  event: MakemkvEvent
}): RipObservations => {
  const { observations, event } = input

  if (event.type === "MALFORMED") {
    return {
      ...observations,
      malformedLineCount:
        observations.malformedLineCount + 1,
    }
  }

  if (event.type !== "MSG") return observations

  // Checked before the code switch: the prompt is identified by
  // its flags, and it can arrive on any message code.
  if (
    getIsMakemkvPrompt(event) &&
    observations.interactivePrompt === null
  ) {
    return {
      ...observations,
      interactivePrompt: event.message,
    }
  }

  if (makemkvKeyFailureMessageCodes.includes(event.code)) {
    return { ...observations, hasKeyExpired: true }
  }

  if (event.code === VOLUME_KEY_UNKNOWN_MESSAGE_CODE) {
    return { ...observations, hasVolumeKeyUnknown: true }
  }

  // The copy has begun. Recorded BEFORE the read-error branch,
  // so a read error carried on the same line as the divider
  // could never be mistaken for a pre-backup one — MakeMKV does
  // not do that, and the ordering costs nothing.
  if (event.code === makemkvMessageCode.BACKUP_STARTED) {
    return { ...observations, hasBackupStarted: true }
  }

  if (getIsMakemkvBackupCompleteMessage(event)) {
    return { ...observations, hasBackupCompleted: true }
  }

  if (getIsMakemkvBackupFailureMessage(event)) {
    return { ...observations, hasFailureMessage: true }
  }

  if (
    event.code ===
    makemkvMessageCode.BACKUP_HASH_TABLE_LOADED
  ) {
    return { ...observations, hasContentHashTable: true }
  }

  // Checked before READ_ERROR because the hash-check messages
  // are matched by text and their codes are unknown — one of
  // them could turn out to BE 2003's neighbour, and a corrupt
  // file is a stronger fact than a sector that would not read.
  if (getIsMakemkvHashCheckFailureMessage(event)) {
    return { ...observations, hasHashCheckFailure: true }
  }

  if (event.code === makemkvMessageCode.READ_ERROR) {
    // The drive is gone. Not a sector the disc refused, so it
    // is neither a read error nor an offset — see
    // `driveDisappearedErrorCount`.
    if (getIsMakemkvDriveDisappearedError(event)) {
      return {
        ...observations,
        driveDisappearedErrorCount:
          observations.driveDisappearedErrorCount + 1,
      }
    }

    // The CSS handshake artefact: a scrambled-sector complaint
    // raised before the copy started. Every protected DVD makes
    // one and every one of them is benign, so it is recorded
    // and NOT counted. Both halves of the test must hold — see
    // `getIsMakemkvScrambledSectorError`.
    if (
      !observations.hasBackupStarted &&
      getIsMakemkvScrambledSectorError(event)
    ) {
      return {
        ...observations,
        cssProbeErrorCount:
          observations.cssProbeErrorCount + 1,
      }
    }

    const lba = parseReadErrorLba(event.params)

    return {
      ...observations,
      readErrorCount: observations.readErrorCount + 1,
      errorLbas:
        lba === null
          ? observations.errorLbas
          : [...observations.errorLbas, lba],
    }
  }

  // `mkv` mode reports its count on 5036 and 5005 (captured) or on
  // 5004 (documented). `backup` emits none of them.
  if (makemkvTitlesSavedMessageCodes.includes(event.code)) {
    return {
      ...observations,
      titlesSaved: getMakemkvTitlesSavedFromMessage(event),
    }
  }

  return observations
}

/**
 * Why the child stopped, as known from OUTSIDE the event stream.
 *
 * Kept separate from the observations because these are things
 * only the supervisor can know — makemkvcon cannot tell us that
 * the operator cancelled, or that the drive vanished off the USB
 * bus underneath it.
 */
export type RipTermination =
  | "exited"
  | "cancelled_by_operator"
  | "stall_timeout"
  | "disc_removed"
  | "drive_disappeared"
  | "wrong_drive"
  | "insufficient_space"
  | "daemon_restart"

export type RipSummary = {
  isSuccessful: boolean
  failureReason: FailureReason | null
  titlesSaved: number | null
  readErrorCount: number
  /**
   * The drive left the USB bus during this rip.
   *
   * Carried apart from `failureReason`, because a higher-ranked
   * reason can win — the stall watchdog stopping a rip whose drive
   * had already gone, or a prompt — and the lost drive must still
   * keep the disc out of the verdict and off the read-error count.
   */
  hasDriveDisappeared: boolean
  /**
   * MakeMKV reported an expired or invalid key during this rip.
   *
   * Carried apart from `failureReason` for the same reason: a
   * termination or a prompt can win the reason, and the key must
   * still outrank a lost drive in the verdict and on the card.
   */
  hasKeyExpired: boolean
  /**
   * MakeMKV could not decrypt the disc (`MSG:3303`), carried apart
   * from `failureReason` like the key above.
   */
  hasVolumeKeyUnknown: boolean
  /**
   * Trouble worth reporting on a rip that still worked.
   *
   * The third state. Empty means a clean rip; non-empty on a
   * successful one is the `warning` badge, and non-empty on a
   * failed one is extra context under the failure reason.
   */
  warnings: RipWarning[]
}

/** How many error offsets a warning sentence will name. */
const MAX_LISTED_OFFSETS = 5

/** Bytes -> a short human string, e.g. "3.4 GB". */
const formatOffset = (lba: number): string => {
  const bytes = lba * SECTOR_BYTES
  const gb = bytes / 1024 ** 3

  return gb >= 1
    ? `${gb.toFixed(2)} GB`
    : `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

/**
 * The read-error sentence, offsets and all.
 *
 * ## Why it refuses to say whether MakeMKV recovered
 *
 * The owner asked for exactly that: *"I'd like to know if there
 * are read errors, but I'd also wanna know if MakeMKV was able
 * to work around it or fix it. It has that capability
 * sometimes."*
 *
 * **Robot mode does not carry the answer, and this must not
 * pretend otherwise.** The message catalogue compiled into the
 * `libmakemkv.so.1` this image ships (MakeMKV 1.18.4) was read
 * end to end on 2026-08-27 for any retry, recovery, re-read or
 * zero-fill message. There is none. `MSG:2003` is emitted once
 * per failed read and nothing afterwards ever refers back to it;
 * the only aggregate is "Encountered %1 errors of type '%2'",
 * which counts them again rather than resolving them.
 *
 * So a warning states the fact and states the gap. Inventing a
 * "recovered" signal out of "the backup finished anyway" would
 * be the confidently-wrong reading the whole verdict model
 * exists to prevent — a backup finishes whether MakeMKV re-read
 * the sector successfully or wrote zeros over it.
 *
 * There IS one real integrity signal, and it is separate:
 * `MSG:5085` means MakeMKV loaded a content hash table and is
 * verifying the copy itself. When that happened and no hash
 * failure followed, the sentence says so — that is MakeMKV's own
 * check passing, not an inference of ours. It is Blu-ray only; a
 * DVD has no hash table, so on a DVD the honest answer stays
 * "cannot tell".
 */
export const buildRipWarnings = (
  observations: RipObservations,
): RipWarning[] => {
  const warnings: RipWarning[] = []

  if (observations.readErrorCount > 0) {
    const listed = observations.errorLbas
      .slice(0, MAX_LISTED_OFFSETS)
      .map(formatOffset)

    const where =
      listed.length === 0
        ? ""
        : ` at ${listed.join(", ")}` +
          (observations.errorLbas.length > listed.length
            ? ` and ${String(
                observations.errorLbas.length -
                  listed.length,
              )} more`
            : "")

    const recovery = observations.hasContentHashTable
      ? observations.hasHashCheckFailure
        ? " MakeMKV checked the copy against the disc's own " +
          "hash table and found corrupt files, so at least " +
          "one of these was NOT recovered."
        : " MakeMKV checked the copy against the disc's own " +
          "hash table and it passed, so the copy matches what " +
          "the disc says it should be."
      : " MakeMKV does not report whether it re-read those " +
        "sectors successfully or wrote them off, and robot " +
        "mode has no message that would say — so Rip Deck " +
        "cannot tell you which. Play the disc through before " +
        "you throw the original away."

    warnings.push({
      kind: "read_errors",
      message:
        `${String(observations.readErrorCount)} read ` +
        `error${observations.readErrorCount === 1 ? "" : "s"}` +
        `${where}. The backup finished and its structure ` +
        `verified, so there IS a copy — it may have damage ` +
        `in it.${recovery}`,
    })
  }

  if (
    observations.hasHashCheckFailure &&
    observations.readErrorCount === 0
  ) {
    warnings.push({
      kind: "hash_check_failed",
      message:
        "MakeMKV's own content-hash check found corrupt " +
        "files in this backup, even though the copy finished " +
        "and nothing failed to read. Treat this copy as " +
        "suspect and re-rip the disc if you can.",
    })
  }

  return warnings
}

/**
 * The final word on a rip.
 *
 * Reason precedence is deliberate and ordered most-explanatory
 * first, because the reason is what the owner reads on a phone:
 *
 *  1. An externally-known termination outranks everything — if
 *     we killed it, that is the reason, whatever the exit code.
 *  2. An interactive prompt, then a key problem. A key problem
 *     makes every rip fail, and mistaking it for a disc problem
 *     sends the owner to clean nine perfectly good discs (D8).
 *     It outranks a lost drive for the same reason the health
 *     engine lets key expiry outrank every other signal, so the
 *     reason and the verdict of one job always agree. Then a
 *     disc MakeMKV could not decrypt (`MSG:3303`): its key
 *     database has no key for it, so no copy can be good, and the
 *     kernel I/O errors MakeMKV's attempts leave behind are not
 *     the disc refusing a sector.
 *  3. The drive leaving the USB bus. MakeMKV reports it as read
 *     errors ("No such device"), and it can still say "Backup
 *     done" afterwards, so without this rule the rip was
 *     reported as `read_errors` and the health engine blamed the
 *     disc. A copy made while the drive was gone is never a
 *     success: nothing verified that it is complete, whatever
 *     MakeMKV or the structure check said. The health engine
 *     reads this reason back from the sealed vector, so it is
 *     the one source for the `drive_disappeared` verdict.
 *  4. Read errors outrank zero-titles, because when both are
 *     true the errors are the CAUSE and zero-titles is the
 *     symptom.
 *  5. Zero titles saved with no errors at all is its own
 *     distinct failure, and pointing at the disc would be wrong.
 *
 * ⚠️ Reason 4 is reached ONLY once the rip has already failed
 * the success test. Read errors no longer fail a rip by
 * themselves — a backup that verified is a success that carries
 * a `RipWarning` (see `isRipSuccessful`). What reason 4 still
 * does is name the better cause when there is genuinely no
 * output: "read_errors" explains an empty result and
 * "empty_output" does not.
 */
export const summariseRip = (input: {
  observations: RipObservations
  exitCode: number | null
  termination: RipTermination
  /**
   * Which command ran. Defaults to `backup` because that is the
   * only mode rip-deck currently drives (A1/A2 — never
   * transcode), and a default of `mkv` would silently reinstate
   * the title-count requirement that failed a good 33 GB rip.
   */
  mode?: RipMode
  /** Backup only: the output really holds a disc. */
  hasVerifiedStructure?: boolean
}): RipSummary => {
  const { observations, exitCode, termination } = input
  const { titlesSaved, readErrorCount } = observations

  const summary = (
    failureReason: FailureReason | null,
  ): RipSummary => ({
    isSuccessful: failureReason === null,
    failureReason,
    titlesSaved,
    readErrorCount,
    hasDriveDisappeared:
      observations.driveDisappearedErrorCount > 0 ||
      termination === "drive_disappeared",
    hasKeyExpired: observations.hasKeyExpired,
    hasVolumeKeyUnknown: observations.hasVolumeKeyUnknown,
    // A warning describes a copy that exists but may contain
    // damage. A failed backup has no verified copy to describe.
    // Building this unconditionally made `Backup failed` claim
    // that the backup finished and its structure verified.
    warnings:
      failureReason === null
        ? buildRipWarnings(observations)
        : [],
  })

  if (termination !== "exited") {
    return summary(terminationReason(termination))
  }

  // A prompt means it blocked on a question forever. Even if it
  // somehow exited 0 afterwards, the run was not unattended and
  // must not be trusted.
  if (observations.interactivePrompt !== null) {
    return summary("interactive_prompt")
  }

  if (observations.hasKeyExpired)
    return summary("key_expired")

  // Nothing on the disc could be decrypted, so no copy of it can
  // be good, whatever MakeMKV said next. Above a lost drive and
  // read errors for the same reason: Reset bay cannot work until
  // the key database has this disc's key.
  if (observations.hasVolumeKeyUnknown) {
    return summary("volume_key_unknown")
  }

  if (observations.driveDisappearedErrorCount > 0) {
    return summary("drive_disappeared")
  }

  if (
    isRipSuccessful({
      mode: input.mode ?? "backup",
      exitCode,
      titlesSaved,
      readErrorCount,
      hasVerifiedStructure: input.hasVerifiedStructure,
      hasFailureMessage: observations.hasFailureMessage,
    })
  ) {
    return summary(null)
  }

  if (readErrorCount > 0) return summary("read_errors")

  if (titlesSaved !== null && titlesSaved === 0) {
    return summary("no_titles_saved")
  }

  // Backup mode reaching here means exit 0, no errors, nothing
  // makemkvcon complained about — and no disc on disk. That is
  // an empty output directory, not an unknown.
  if ((input.mode ?? "backup") === "backup") {
    return summary("empty_output")
  }

  return summary("unknown")
}

const terminationReason = (
  termination: Exclude<RipTermination, "exited">,
): FailureReason => {
  switch (termination) {
    case "cancelled_by_operator":
      return "cancelled_by_operator"
    case "stall_timeout":
      return "stall_timeout"
    case "disc_removed":
      return "disc_removed"
    case "drive_disappeared":
      return "drive_disappeared"
    case "wrong_drive":
      return "wrong_drive"
    case "insufficient_space":
      return "insufficient_space"
    case "daemon_restart":
      return "daemon_restart"
  }
}
