import {
  incompleteDirName,
  pathExists,
} from "./destination.ts"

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
 *    (`verifyPartialOutputClaim`).
 *
 * ⚠️ The path is the daemon's own view of the destination. In a
 * container that is the mount point inside the container, which
 * is where this check runs, and it is not a path on the host.
 */

/** Is the folder there? `unknown` when the disk would not say. */
export type PartialOutputState =
  | "present"
  | "absent"
  | "unknown"

export type PartialOutputDeps = {
  /** Throws for anything but "it exists" and "it does not". */
  doesPathExist: (path: string) => Promise<boolean>
}

const defaultDeps: PartialOutputDeps = {
  doesPathExist: pathExists,
}

/**
 * Look for one partial-output folder.
 *
 * `pathExists` throws on `EACCES`, `EIO`, and a stale mount,
 * because none of those say whether the folder is there. That is
 * `unknown` here, and `unknown` never becomes a claim in either
 * direction.
 */
export const checkPartialOutput = async (
  path: string,
  deps: PartialOutputDeps = defaultDeps,
): Promise<PartialOutputState> => {
  try {
    return (await deps.doesPathExist(path))
      ? "present"
      : "absent"
  } catch {
    return "unknown"
  }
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
 * The claim inside a stored sentence.
 *
 * Anchored on the incomplete folder's own name rather than on
 * whitespace, so a destination root with a space in it is still
 * found whole. `\s+` because one producer once split the two
 * halves of the phrase across a line.
 */
const KEPT_CLAIM = new RegExp(
  "Partial output\\s+KEPT at (.+?" +
    incompleteDirName("").replaceAll(".", "\\.") +
    "[A-Za-z0-9-]+)",
)

/** The folder a stored sentence says is still there, or null. */
export const findPartialOutputClaim = (
  detail: string,
): string | null => KEPT_CLAIM.exec(detail)?.[1] ?? null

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
 * Re-read one stored sentence against the disk.
 *
 * Unchanged unless the folder is KNOWN to be gone. A disk that
 * would not answer leaves the sentence as it was written.
 */
export const verifyPartialOutputClaim = async (
  detail: string,
  deps: PartialOutputDeps = defaultDeps,
): Promise<string> => {
  const path = findPartialOutputClaim(detail)

  if (path === null) return detail

  return (await checkPartialOutput(path, deps)) === "absent"
    ? withdrawPartialOutputClaim(detail)
    : detail
}
