import { firstValueFrom, from, raceWith } from "rxjs"
import {
  incompleteDirName,
  pathExists,
} from "./destination.ts"
import { unrefTimeout } from "./unrefTimers.ts"

/**
 * The "partial output" sentence of a failed rip, kept true.
 *
 * A failed rip says where it left what it had written:
 * `Partial output KEPT at <path>`. That sentence is frozen into
 * the bay ledger and into the append-only history the moment the
 * rip ends, and both are replayed for as long as the disc sits in
 * the bay and for ever after on the History page.
 *
 * The folder is not frozen. The operator deletes it from the
 * leftovers panel, or names and keeps it, or someone removes it
 * by hand. On 2026-09-11 a `stall_timeout` report still said
 * "KEPT at …" after the folder was gone: MakeMKV had created it
 * and written into it, the daemon had found it there when the
 * rip failed, and it was removed afterwards. Nothing in the
 * daemon removes one on its own.
 *
 * So the sentence is checked twice, and both checks live here:
 *
 *  - **When it is written.** A rip claims partial output only
 *    after looking (`partialOutputClause`). The MakeMKV path did
 *    that already; the audio-CD and data-disc paths claimed it
 *    without looking.
 *  - **When it is replayed.** A stored sentence is re-read
 *    against the disk, and a claim about a folder that is gone is
 *    reworded as the past event it now is
 *    (`verifyPartialOutputClaim`). The same re-read puts the
 *    claim back if the folder is there again, so a destination
 *    that was not mounted for a while cannot leave a bay saying
 *    "no longer there" about a folder that is.
 *
 * ⚠️ The path is the daemon's own view of the destination. In a
 * container that is the mount point inside the container, which
 * is where this check runs, and it is not a path on the host.
 */

export const PARTIAL_OUTPUT_TUNING = {
  /**
   * How long one look at the disk may take.
   *
   * A destination that has stopped answering holds a `stat` for
   * as long as it likes. The History page and the daemon's
   * startup both wait for this look, so it is bounded, and a look
   * that runs out of time is `unknown`. Three seconds is the same
   * bound the drive probe has.
   */
  checkTimeoutMs: 3_000,
} as const

/** Is the folder there? `unknown` when the disk would not say. */
export type PartialOutputState =
  | "present"
  | "absent"
  | "unknown"

export type PartialOutputDeps = {
  /** Throws for anything but "it exists" and "it does not". */
  doesPathExist: (path: string) => Promise<boolean>
  /** Tests only. Production reads `PARTIAL_OUTPUT_TUNING`. */
  checkTimeoutMs?: number
}

const defaultDeps: PartialOutputDeps = {
  doesPathExist: pathExists,
}

/**
 * Look for one partial-output folder, and never hang the caller.
 *
 * `pathExists` throws on `EACCES`, `EIO`, and a stale mount,
 * because none of those say whether the folder is there. That is
 * `unknown` here, and so is a look that does not come back in
 * time. `unknown` never becomes a claim in either direction.
 */
export const checkPartialOutput = async (
  path: string,
  deps: PartialOutputDeps = defaultDeps,
): Promise<PartialOutputState> => {
  // Settled BEFORE the race, so a late rejection can never
  // surface as an unhandled rejection after the watchdog has won.
  // Called inside a `then`, so a `doesPathExist` that throws
  // before it returns a promise is `unknown` too.
  const look = Promise.resolve()
    .then(() => deps.doesPathExist(path))
    .then(
      (isThere): PartialOutputState =>
        isThere ? "present" : "absent",
      (): PartialOutputState => "unknown",
    )

  return await firstValueFrom(
    from(look).pipe(
      raceWith(
        unrefTimeout<PartialOutputState>({
          delayMs:
            deps.checkTimeoutMs ??
            PARTIAL_OUTPUT_TUNING.checkTimeoutMs,
          value: "unknown",
        }),
      ),
    ),
  )
}

/**
 * What a failed rip says when it left output behind.
 *
 * One spelling, because `findPartialOutputClaim` has to find it
 * again in a sentence written months ago.
 */
export const keptPartialOutputSentence = (
  path: string,
): string => `Partial output KEPT at ${path}`

/**
 * The closing clause of a failure sentence, after looking.
 *
 * For the rippers whose folder the daemon creates itself, so a
 * missing folder is news worth a sentence. Starts with the full
 * stop that ends the clause before it.
 */
export const partialOutputClause = async (
  incompletePath: string,
  deps: PartialOutputDeps = defaultDeps,
): Promise<string> => {
  const state = await checkPartialOutput(
    incompletePath,
    deps,
  )

  if (state === "present") {
    return `. ${keptPartialOutputSentence(incompletePath)}`
  }

  if (state === "absent") {
    return ". No partial output was left"
  }

  return (
    ". Rip Deck could not check whether partial output is " +
    `at ${incompletePath}`
  )
}

/**
 * The path of one incomplete folder, as a capture group.
 *
 * Anchored on the incomplete folder's own name rather than on
 * whitespace, so a destination root with a space in it is still
 * found whole.
 */
const INCOMPLETE_PATH =
  "(.+?" +
  incompleteDirName("").replaceAll(".", "\\.") +
  "[A-Za-z0-9-]+)"

/**
 * The claim inside a stored sentence.
 *
 * `\s+` because one producer once split the two halves of the
 * phrase across a line.
 */
const KEPT_CLAIM = new RegExp(
  `Partial output\\s+KEPT at ${INCOMPLETE_PATH}`,
)

/** What `withdrawPartialOutputClaim` writes, found again. */
const WITHDRAWN_CLAIM = new RegExp(
  `Partial output was kept at ${INCOMPLETE_PATH}, ` +
    "but that folder is no longer there",
)

/** What a stored sentence says about one partial-output folder. */
export type PartialOutputMention = {
  path: string
  /** The sentence already says that the folder is gone. */
  isWithdrawn: boolean
}

/** The folder a stored sentence says is still there, or null. */
export const findPartialOutputClaim = (
  detail: string,
): string | null => KEPT_CLAIM.exec(detail)?.[1] ?? null

/**
 * The folder a stored sentence talks about, in either wording,
 * or null. This is what is worth re-reading against the disk.
 */
export const findPartialOutputMention = (
  detail: string,
): PartialOutputMention | null => {
  const kept = findPartialOutputClaim(detail)

  if (kept !== null)
    return { path: kept, isWithdrawn: false }

  const withdrawn = WITHDRAWN_CLAIM.exec(detail)?.[1]

  return withdrawn === undefined
    ? null
    : { path: withdrawn, isWithdrawn: true }
}

/**
 * Reword a claim about a folder that is gone.
 *
 * It says what was true and what is true now, and it no longer
 * matches `findPartialOutputClaim`, so it is never reworded
 * twice.
 */
export const withdrawPartialOutputClaim = (
  detail: string,
): string =>
  detail.replace(
    KEPT_CLAIM,
    (_claim, path: string) =>
      `Partial output was kept at ${path}, but that folder ` +
      "is no longer there",
  )

/**
 * Put a withdrawn claim back, because the folder is there again.
 *
 * The reverse of `withdrawPartialOutputClaim`. A folder comes
 * back when the destination was not mounted while it was looked
 * for, and a sentence that stayed withdrawn then would be as
 * wrong as the one this file exists to correct.
 */
export const restorePartialOutputClaim = (
  detail: string,
): string =>
  detail.replace(WITHDRAWN_CLAIM, (_claim, path: string) =>
    keptPartialOutputSentence(path),
  )

/**
 * Re-read one stored sentence against the disk.
 *
 * Changed only when the disk KNOWS otherwise: a claim whose
 * folder is gone is withdrawn, and a withdrawn claim whose folder
 * is there is put back. A disk that would not answer leaves the
 * sentence as it is.
 */
export const verifyPartialOutputClaim = async (
  detail: string,
  deps: PartialOutputDeps = defaultDeps,
): Promise<string> => {
  const mention = findPartialOutputMention(detail)

  if (mention === null) return detail

  const state = await checkPartialOutput(mention.path, deps)

  if (state === "absent" && !mention.isWithdrawn) {
    return withdrawPartialOutputClaim(detail)
  }

  if (state === "present" && mention.isWithdrawn) {
    return restorePartialOutputClaim(detail)
  }

  return detail
}
