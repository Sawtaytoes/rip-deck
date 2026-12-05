import {
  deepestSharedHub,
  describeVolumeKeyUnknown,
  HEALTH_THRESHOLDS,
  makeVerdict,
  normalizeHubChains,
  type Verdict,
  type VerdictConfidence,
} from "@rip-deck/contracts"
import {
  type DriveBaseline,
  effectiveBaseline,
} from "./baseline.ts"
import { classifyErrorPattern } from "./errorPattern.ts"

/**
 * The verdict engine.
 *
 * A pure function of accumulated observations, so it can be
 * tested exhaustively without a disc, a drive, or a kernel.
 * Every threshold it reads lives in `HEALTH_THRESHOLDS`.
 *
 * Two rules make the difference between a feature the owner
 * trusts and one he learns to ignore:
 *
 *   1. `ok` is the default. Every other verdict requires
 *      positive evidence.
 *   2. Only `confirmed` announces. A disc verdict from a single
 *      drive shows in the UI and offers "retry in another
 *      drive"; two drives agreeing upgrades it. That makes
 *      "always re-test before blaming the disc" mechanical.
 *
 * Every threshold here is currently a GUESS. The samples are
 * persisted in full precisely so that tuning is a query rather
 * than a re-rip — do not tune before ~30 real jobs.
 */

export type DriveObservation = {
  driveId: string
  /** Every hub between this drive and the root, root-first. */
  hubChain: string[]
  /** Recent throughput readings, oldest first, bytes/sec. */
  recentThroughput: number[]
  /** Mean ms per read over the recent window. */
  avgMsPerRead: number | null
  /** Increase in ioerr_cnt over the recent window. */
  ioErrorDelta: number
  /** Read-error LBAs seen this job, from MakeMKV and kmsg. */
  errorLbas: number[]
  /** Milliseconds since the last observed forward progress. */
  msSinceProgress: number
  /** Enumeration events (connect/disconnect) in the window. */
  enumerationEvents: number
  /** MakeMKV reported a key problem (MSG 5021/5052/5055). */
  hasKeyExpired: boolean
  /**
   * MakeMKV could not decrypt the disc (MSG 3303): its key
   * database has no key for it. Outranks every disc verdict:
   * nothing was decrypted, so nothing about the disc was
   * measured.
   */
  hasVolumeKeyUnknown: boolean
  /**
   * The drive left the USB bus during the job: MakeMKV's reads
   * failed with "No such device". A direct observation, so it
   * outranks every disc verdict — nothing about the disc was
   * measured after the drive was gone.
   */
  hasDriveDisappeared: boolean
  /** This exact disc already failed on a different drive. */
  hasSecondDriveAgreement: boolean
  /** This drive has struggled across multiple distinct discs. */
  hasCrossDiscHistory: boolean
}

export type EngineInput = {
  observations: DriveObservation[]
  baselines: Map<string, DriveBaseline>
  /** Common ancestor of every drive — the tower's own root. */
  towerRootPortPath: string
}

/**
 * The saved `hub_fault` verdict of each drive that left the bus
 * with others. Each bay's own way back is on its card: Reset bay,
 * or the key database first for a disc with no decryption key.
 * So the verdict gives no Reset instruction for every bay, which
 * a card could show after a restart, beside a bay that needs
 * more. The event-wide instruction is the live alert's, below.
 */
export const HUB_DISCONNECT_VERDICT_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "Follow each bay's card to rip its disc again."

/**
 * The same verdict when a peer's MakeMKV key had expired: no rip
 * can work until it is refreshed.
 */
export const HUB_DISCONNECT_KEY_VERDICT_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "MakeMKV's key has also expired: refresh it first, then " +
  "follow each bay's card to rip its disc again."

/**
 * The tower alert's sentence when several drives left the bus
 * together. Exported so the alert and its tests use one string.
 */
export const HUB_DISCONNECT_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "Press Reset bay on each of them to rip its disc again."

/**
 * The same alert when a bay of the event also reported an
 * expired key: a new rip cannot work until the key is refreshed,
 * so the retry waits for it.
 */
export const HUB_DISCONNECT_KEY_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "MakeMKV's key has also expired: refresh it first, then " +
  "press Reset bay on each of them to rip its disc again."

/**
 * The same alert when a bay of the event has a disc MakeMKV has
 * no decryption key for. Reset bay alone fails again on that
 * disc, so the alert sends the owner to each bay's own
 * instruction, which says what that bay needs first.
 */
export const HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "MakeMKV also has no decryption key for a disc here, so " +
  "follow each bay's own instruction to rip its disc again."

/**
 * The alert when the event has both: an expired key and a disc
 * with no decryption key.
 */
export const HUB_DISCONNECT_BOTH_KEYS_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "MakeMKV's key has also expired, and a disc here has no " +
  "decryption key: refresh the key first, then follow each " +
  "bay's own instruction to rip its disc again."

/** True when throughput has collapsed against the baseline. */
const isCollapsed = (
  observation: DriveObservation,
  baselines: Map<string, DriveBaseline>,
): boolean => {
  if (observation.recentThroughput.length === 0)
    return false

  const baseline = baselines.get(observation.driveId)
  const expected =
    baseline === undefined
      ? HEALTH_THRESHOLDS.seedThroughputBytesPerSec
      : effectiveBaseline(baseline)

  const recent = observation.recentThroughput
  const mean =
    recent.reduce((sum, value) => sum + value, 0) /
    recent.length

  return (
    mean <
    expected * HEALTH_THRESHOLDS.collapseFractionOfBaseline
  )
}

/**
 * The deepest hub above every drive that left the bus, per root
 * port.
 *
 * Not `findFaultyHub`'s rule. Collapse is a noisy signal, so
 * that function names the most specific hub that explains at
 * least two drives. A disappearance is not noisy: every drive in
 * a group really did leave, so the hub to name is the one they
 * all share. When drives under one hub leave together and some
 * of them sit behind an internal chip further down, "deepest with
 * two drives" would name that chip and leave the rest
 * unexplained.
 *
 * Grouped by root port first, because drives on different root
 * ports share no hub at all: one unrelated drive dropping on
 * another port must not hide the hub the others share.
 */
const findSharedHubs = (
  gone: DriveObservation[],
): { hubPath: string; driveIds: Set<string> }[] => {
  // One name per hub across every chain, so a raw path and its
  // confirmed pair compare equal, whatever order they come in.
  const chains = normalizeHubChains(
    gone.map((observation) => observation.hubChain),
  )
  const byRoot = new Map<
    string,
    { group: DriveObservation[]; chains: string[][] }
  >()

  gone.forEach((observation, index) => {
    const chain = chains[index] ?? []
    const root = chain[0]

    // No hub above it, so nothing to share with another drive.
    if (root === undefined) return

    const known = byRoot.get(root) ?? {
      group: [],
      chains: [],
    }

    known.group.push(observation)
    known.chains.push(chain)
    byRoot.set(root, known)
  })

  return [...byRoot.values()].flatMap(
    ({ group, chains: groupChains }) => {
      // Counted by DRIVE. Two observations of one drive are one
      // drive that left, not two drives agreeing on a hub.
      const driveIds = new Set(
        group.map((observation) => observation.driveId),
      )

      if (
        driveIds.size <
        HEALTH_THRESHOLDS.hubCorrelationMinDrives
      ) {
        return []
      }

      const shared = deepestSharedHub(groupChains)

      return shared === null
        ? []
        : [{ hubPath: shared, driveIds }]
    },
  )
}

/** Is this hub the tower's shared cable and hub, not a chip? */
const getIsTowerWideHub = (
  hubPath: string,
  towerRootPortPath: string,
): boolean =>
  hubPath === towerRootPortPath ||
  towerRootPortPath.startsWith(`${hubPath}.`) ||
  hubPath.split(".").length <=
    towerRootPortPath.split(".").length

/**
 * Find the hub that best explains a set of collapsed drives.
 *
 * Walks each collapsed drive's hub chain and counts how many
 * collapsed drives sit under every candidate hub, then picks
 * the DEEPEST hub that still explains enough of them. Deepest
 * wins because blaming the root when one internal chip failed
 * would send the owner to check the wrong thing.
 */
const findFaultyHub = (
  collapsed: DriveObservation[],
): { hubPath: string; driveCount: number } | null => {
  // Counted by DRIVE. Two observations of one drive are one
  // drive, not two drives agreeing on a hub.
  const drivesByHub = new Map<string, Set<string>>()

  for (const observation of collapsed) {
    for (const hub of observation.hubChain) {
      const drives =
        drivesByHub.get(hub) ?? new Set<string>()
      drives.add(observation.driveId)
      drivesByHub.set(hub, drives)
    }
  }

  const countsByHub = new Map(
    [...drivesByHub].map(([hub, drives]) => [
      hub,
      drives.size,
    ]),
  )

  let best: { hubPath: string; driveCount: number } | null =
    null

  for (const [hubPath, driveCount] of countsByHub) {
    if (
      driveCount < HEALTH_THRESHOLDS.hubCorrelationMinDrives
    ) {
      continue
    }

    // Deeper = more path segments = more specific.
    const isDeeper =
      best === null ||
      hubPath.split(".").length >
        best.hubPath.split(".").length

    if (isDeeper) best = { hubPath, driveCount }
  }

  return best
}

export type EngineResult = {
  verdictsByDriveId: Map<string, Verdict>
  /** Set when a hub fault is suppressing per-disc verdicts. */
  hubFault: { hubPath: string; driveCount: number } | null
}

export const evaluateHealth = (
  input: EngineInput,
): EngineResult => {
  const { observations, baselines, towerRootPortPath } =
    input
  const verdictsByDriveId = new Map<string, Verdict>()

  // --- Key expiry outranks everything. -------------------
  // It is not a disc problem and not a drive problem; it makes
  // every rip fail, and discovering it as mass rip failure is
  // exactly what we are trying to avoid.
  const keyExpired = observations.filter(
    (observation) => observation.hasKeyExpired,
  )

  if (keyExpired.length > 0) {
    for (const observation of observations) {
      verdictsByDriveId.set(
        observation.driveId,
        makeVerdict("key_expired", "confirmed", [
          "MakeMKV reported an expired or invalid key.",
        ]),
      )
    }

    return { verdictsByDriveId, hubFault: null }
  }

  // --- Drives that left the bus together. ---------------
  // The most direct hub evidence there is: the kernel removed
  // several drives at once. One hub fault, and no disc verdict
  // for any of them.
  const gone = observations.filter(
    (observation) => observation.hasDriveDisappeared,
  )

  const sharedHubs = findSharedHubs(gone)

  for (const sharedHub of sharedHubs) {
    const verdict: Verdict = {
      ...makeVerdict("hub_fault", "confirmed", [
        `${sharedHub.driveIds.size} drives under ${sharedHub.hubPath}` +
          " left the USB bus during their rips.",
      ]),
      // The template says the drives "stopped responding". These
      // were removed from the bus, which is more specific and
      // has a different next step, so the message says so.
      message: HUB_DISCONNECT_VERDICT_MESSAGE,
    }

    for (const driveId of sharedHub.driveIds) {
      verdictsByDriveId.set(driveId, verdict)
    }
  }

  // --- Hub correlation, before any per-disc judgement. ----
  // Several drives failing together is one hardware fault, not
  // several bad discs. Getting this backwards is how a health
  // feature tells you to clean nine perfectly good discs.
  // A disc MakeMKV could not decrypt stalls in any drive, so
  // several of them at once, a new release in two bays, say,
  // are not a hub. Kept out by drive, not by observation: any
  // other observation of that drive is the same stalled copy.
  const keyUnknownDriveIds = new Set(
    observations
      .filter(
        (observation) => observation.hasVolumeKeyUnknown,
      )
      .map((observation) => observation.driveId),
  )
  const collapsed = observations.filter(
    (observation) =>
      !verdictsByDriveId.has(observation.driveId) &&
      !keyUnknownDriveIds.has(observation.driveId) &&
      (isCollapsed(observation, baselines) ||
        observation.msSinceProgress >
          HEALTH_THRESHOLDS.stallTimeoutMs),
  )

  const collapsedHub = findFaultyHub(collapsed)

  if (collapsedHub !== null) {
    const isTowerWide = getIsTowerWideHub(
      collapsedHub.hubPath,
      towerRootPortPath,
    )

    const evidence = [
      `${collapsedHub.driveCount} drives under ${collapsedHub.hubPath}` +
        ` collapsed together.`,
      isTowerWide
        ? "That node is the tower's shared USB extension and " +
          "hub. Check the extension cable's aux power first — " +
          "run passively its repeater is undervolted and the " +
          "whole bank drops."
        : "That node is one internal hub chip, so the fault is " +
          "below the shared cable.",
    ]

    const affected = new Set(
      collapsed
        .filter((observation) =>
          observation.hubChain.includes(
            collapsedHub.hubPath,
          ),
        )
        .map((observation) => observation.driveId),
    )

    for (const observation of observations) {
      if (!affected.has(observation.driveId)) continue

      verdictsByDriveId.set(
        observation.driveId,
        makeVerdict("hub_fault", "confirmed", evidence),
      )
    }
  }

  // --- A disc with no key, before a lost drive or a disc. --
  // Seeded here for the same reason as a lost drive below: one
  // drive can have several observations, and a read error or a
  // lost drive in one must not hide the missing key in another.
  // A flap still wins, as it does in `evaluateDrive`.
  for (const driveId of keyUnknownDriveIds) {
    if (verdictsByDriveId.has(driveId)) continue

    const own = observations.filter(
      (observation) => observation.driveId === driveId,
    )
    const deciding =
      own.find(
        (observation) =>
          observation.enumerationEvents >=
          HEALTH_THRESHOLDS.flapMinEvents,
      ) ??
      own.find(
        (observation) => observation.hasVolumeKeyUnknown,
      )

    if (deciding === undefined) continue

    const verdict = evaluateDrive(deciding, baselines)

    // Its drive left the USB bus too, alone: no hub alert says
    // so, and Reset bay waits for the drive to come back, so the
    // verdict's one instruction says both.
    verdictsByDriveId.set(
      driveId,
      verdict.kind === "volume_key_unknown" &&
        own.some(
          (observation) => observation.hasDriveDisappeared,
        )
        ? {
            ...verdict,
            message: `${describeVolumeKeyUnknown({
              isDriveLost: true,
              isKeyExpired: false,
            })}.`,
          }
        : verdict,
    )
  }

  // --- A lost drive alone, before any disc judgement. ------
  // Seeded here, not left to the loop below, because one drive
  // can have several observations. A genuine read error in one
  // and a lost drive in another must give the lost drive in
  // either order: once the drive has left, nothing it reported
  // is evidence about the disc.
  for (const observation of gone) {
    if (verdictsByDriveId.has(observation.driveId)) continue

    verdictsByDriveId.set(
      observation.driveId,
      evaluateDrive(observation, baselines),
    )
  }

  // --- Per-drive judgement for everyone still unexplained.
  for (const observation of observations) {
    if (verdictsByDriveId.has(observation.driveId)) continue

    verdictsByDriveId.set(
      observation.driveId,
      evaluateDrive(observation, baselines),
    )
  }

  return {
    verdictsByDriveId,
    hubFault:
      sharedHubs[0] === undefined
        ? collapsedHub
        : {
            hubPath: sharedHubs[0].hubPath,
            driveCount: sharedHubs[0].driveIds.size,
          },
  }
}

/** Judge one drive in isolation. Exported for testing. */
export const evaluateDrive = (
  observation: DriveObservation,
  baselines: Map<string, DriveBaseline>,
): Verdict => {
  // A drive that keeps vanishing and reappearing invalidates
  // everything else we might say about it, including any rip
  // it claims to have completed.
  if (
    observation.enumerationEvents >=
    HEALTH_THRESHOLDS.flapMinEvents
  ) {
    return makeVerdict("enumeration_flap", "confirmed", [
      `${observation.enumerationEvents} connect/disconnect ` +
        "events in the last few minutes.",
    ])
  }

  // MakeMKV had no decryption key for this disc. Its attempts to
  // read the encrypted data can leave kernel I/O errors and a
  // slow, stalled copy, and none of that is the disc: no disc
  // verdict below may run on it.
  if (observation.hasVolumeKeyUnknown) {
    return makeVerdict("volume_key_unknown", "confirmed", [
      'MakeMKV reported "The volume key is unknown for this ' +
        'disc" (MSG:3303).',
      "No disc evidence was collected: nothing was decrypted.",
    ])
  }

  // The drive left the USB bus mid-rip. Whatever MakeMKV
  // reported after that was the kernel saying "no such device",
  // not the disc refusing a sector, so no disc verdict below may
  // run on it. One drive alone is not a hub fault: a hub needs
  // two drives (`evaluateHealth`).
  if (observation.hasDriveDisappeared) {
    return makeVerdict("drive_disappeared", "confirmed", [
      'MakeMKV\'s reads failed with "No such device": the ' +
        "drive was removed from the USB bus while it was " +
        "reading.",
      "No disc evidence was collected after that point.",
    ])
  }

  // A drive that struggles with discs that read fine elsewhere
  // is a drive problem. Requires cross-disc history, so that
  // one bad disc can never get a drive quarantined.
  if (observation.hasCrossDiscHistory) {
    return makeVerdict("drive_failing", "confirmed", [
      "This drive has had read errors on multiple different " +
        "discs that read cleanly in other drives.",
    ])
  }

  const collapsed = isCollapsed(observation, baselines)
  const isStalled =
    observation.msSinceProgress >
    HEALTH_THRESHOLDS.stallTimeoutMs

  // Disc verdicts are only `confirmed` once a second drive
  // agrees. Until then they are shown, and offer a retry, but
  // they do not announce.
  const confidence: VerdictConfidence =
    observation.hasSecondDriveAgreement
      ? "confirmed"
      : "suspected"

  const pattern = classifyErrorPattern(
    observation.errorLbas,
  )

  if (pattern.pattern === "band") {
    return makeVerdict("disc_scratched", confidence, [
      `${pattern.errorCount} read errors, ` +
        `${Math.round(pattern.bandShare * 100)}% of them ` +
        `inside a single ${pattern.bandSpanSectors}-sector band.`,
      "Continuous damage — cleaning will not help.",
    ])
  }

  if (pattern.pattern === "scattered") {
    return makeVerdict("disc_dirty", confidence, [
      `${pattern.errorCount} read errors spread across the ` +
        "disc rather than clustered.",
      "Scattered damage is what fingerprints and dust look " +
        "like.",
    ])
  }

  // One or two errors do not contain enough shape to call the
  // disc dirty or scratched. They are still positive evidence
  // of a failed read. Never let a later throughput branch call
  // such a run "reading cleanly", as the live bay 4 failure did.
  if (observation.errorLbas.length > 0) {
    return makeVerdict("disc_read_error", confidence, [
      `${observation.errorLbas.length} read ` +
        `error${observation.errorLbas.length === 1 ? "" : "s"} ` +
        "without enough locations to identify a surface pattern.",
    ])
  }

  // No usable error pattern, but the drive is clearly unwell.
  //
  // The kernel-invisible-retry case: MakeMKV's own retry
  // counter only moves AFTER the OS reports an error, but the
  // `sr` layer retries first. So a disc can hang for minutes
  // emitting nothing at all while reads quietly take an order
  // of magnitude longer. Throughput collapse plus a rising
  // avg-ms-per-read plus NO reported errors is that signature.
  const hasInvisibleRetries =
    observation.avgMsPerRead !== null &&
    observation.avgMsPerRead >
      HEALTH_THRESHOLDS.invisibleRetryAvgMsPerRead

  if (isStalled || (collapsed && hasInvisibleRetries)) {
    if (observation.ioErrorDelta > 0 || isStalled) {
      return makeVerdict("disc_dirty", confidence, [
        isStalled
          ? `No forward progress for ` +
            `${Math.round(observation.msSinceProgress / 1000)}s.`
          : "Throughput collapsed with reads taking far " +
            "longer than normal.",
        "The drive is retrying below the point where errors " +
          "get reported, which usually means surface " +
          "contamination.",
      ])
    }
  }

  if (collapsed) {
    // Slow, but reading cleanly. Some pressings just are, and
    // saying so is as valuable as raising an alarm — it is what
    // stops the owner cleaning a disc that is fine.
    return makeVerdict("disc_marginal_slow", confidence, [
      "Reading well below this drive's usual rate, but with " +
        "no read errors.",
    ])
  }

  return makeVerdict("ok", "confirmed", [])
}
