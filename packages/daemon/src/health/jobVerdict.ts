import {
  type DisconnectPeer,
  HEALTH_FEATURE_SCHEMA_VERSION,
  HEALTH_THRESHOLDS,
  hubChainOf,
  type JobFeatureVector,
  makeVerdict,
  type Verdict,
} from "@rip-deck/contracts"
import type { DriveBaseline } from "./baseline.ts"
import {
  type DriveObservation,
  evaluateHealth,
  HUB_DISCONNECT_KEY_VERDICT_MESSAGE,
  HUB_DISCONNECT_VERDICT_MESSAGE,
} from "./engine.ts"
import { copyStageIoErrorDelta } from "./featureVector.ts"
import { isHealthVerdictPublished } from "./publish.ts"

/**
 * What the engine would have said about one finished job.
 *
 * `health/engine.ts` has been written, unit-tested and called by
 * nothing since it was merged. This is the wire — the adapter
 * that turns the row the sampler already seals into the
 * observation the engine already understands, so the engine runs
 * on the real path for every rip.
 *
 * ## Why the feature vector, and not the live rip
 *
 * The engine could have been fed from `ripJob`'s in-flight state.
 * Feeding it the SEALED VECTOR instead buys the one thing this
 * unit is actually for: the same function, over the same input
 * shape, answers the question retrospectively. Point a script at
 * thirty `*.features.json` files and `evaluateJobHealth` tells
 * you what the engine would have said about each of them, months
 * later, without a disc and without a re-rip. `AGENTS.md`
 * promises exactly that — "tuning is a database query rather
 * than a re-rip" — and a wire that only worked forwards would
 * have broken the promise the vectors are persisted to keep.
 *
 * ## What this evaluation can and cannot conclude
 *
 * It is ONE drive's job, judged after the fact, so some of the
 * engine's verdicts are out of reach here and that is correct
 * rather than a gap:
 *
 *  - **`hub_fault` from collapse** needs
 *    `hubCorrelationMinDrives` (2) drives collapsing together,
 *    and there is no cross-drive store of collapses. A lost
 *    drive is the exception: `evidence.disconnectPeers` carries
 *    the other drives that left the bus at about the same time
 *    (`disconnectWindow.ts`), and two or more distinct drives
 *    under one hub give `hub_fault`. A lost drive with no peers
 *    gets `drive_disappeared`.
 *  - **`drive_failing`** needs cross-disc history, and
 *    **`enumeration_flap`** needs enumeration events. Neither is
 *    recorded in the corpus, so both are passed as "no evidence"
 *    rather than as a fabricated zero-with-meaning.
 *  - A disc verdict stays `suspected` unless a second drive has
 *    agreed, which nothing tracks yet either. Per `AGENTS.md`
 *    only `confirmed` may announce, so this path cannot produce
 *    an announceable disc verdict even with the gate open.
 *
 * ## It does not decide whether the rip worked
 *
 * `isRipSuccessful` is the sole authority on that, and it has
 * already run by the time this does. Nothing here is fed back
 * into the summary — a verdict of `ok` over a rip that had read
 * errors changes nothing about that rip's failure, which is the
 * rule in `AGENTS.md` that overrides everything else.
 */

/**
 * The engine's answer for one job, recorded whether or not it is
 * allowed to be reported.
 *
 * Written to `<jobUuid>.verdict.json` beside the feature vector.
 * It carries the observation AND the thresholds it was judged
 * against, because "what would the engine have said" is
 * unanswerable later without knowing which numbers it said it
 * with — the same reason the samples carry a schema version.
 */
export type ComputedJobVerdict = {
  schemaVersion: number
  jobId: string | null
  driveId: string
  /** The instant the job ended, which is when this was judged. */
  computedAtMs: number
  /**
   * Whether the gate was open when this verdict was computed.
   *
   * A record of the moment, not a permission slip. The gate
   * counts the corpus in the state directory and opens itself
   * once it qualifies (`publish.ts`), so a job judged before it
   * opened is stamped `false` here and its verdict is still
   * shown on the card afterwards — `api/towerFeed.ts` asks the
   * LIVE gate rather than this field. Kept because "was this
   * reported at the time" is a real question about a corpus
   * that spans the day the gate opened.
   */
  isPublished: boolean
  verdict: Verdict
  /** Exactly what the engine was shown. */
  observation: DriveObservation
  /** Exactly what it judged against. */
  thresholds: Readonly<typeof HEALTH_THRESHOLDS>
}

export type JobEvidence = {
  /**
   * Read-error sector offsets, from MakeMKV and kmsg.
   *
   * The one input the feature vector cannot carry: it keeps a
   * read-error COUNT, and scratch-vs-dirt is a question about
   * where the errors were. `ripJob` has them in
   * `RipObservations`, so it passes them through; a retrospective
   * replay over old vectors has none and gets
   * `insufficient_data`, which the engine handles by declining to
   * name a pattern rather than by guessing one.
   */
  errorLbas?: number[]
  /**
   * MakeMKV reported an expired or invalid key (D8).
   *
   * Optional, because the sealed vector already says so: absent,
   * it is read from `outcome.hasKeyExpired`, and then from
   * `outcome.failureReason` for older rows. The live rip passes
   * nothing, so a replay of a saved vector judges the key the
   * same way the live rip did.
   */
  hasKeyExpired?: boolean
  /**
   * The drive left the USB bus during the rip.
   *
   * Optional, because the sealed vector already says so: absent,
   * it is read from `outcome.hasDriveDisappeared`, which holds
   * even when a higher-ranked reason such as `stall_timeout` won,
   * and then from `outcome.failureReason` for older rows. One
   * source for the rip and the engine, so a replay of a saved
   * vector gets the same answer the live rip did.
   */
  hasDriveDisappeared?: boolean
  /**
   * MakeMKV could not decrypt the disc. Optional: absent, it is
   * read from `outcome.hasVolumeKeyUnknown`, then from
   * `outcome.failureReason`.
   */
  hasVolumeKeyUnknown?: boolean
  /**
   * Other drives that left the USB bus with this one, from
   * `disconnectWindow.ts`. Read only when this drive left too.
   * Two or more distinct drives under one hub are one hub fault,
   * not several lost drives. Optional: absent, it is read from
   * `outcome.disconnectPeers`, which the live rip saves, so a
   * replay reaches the same verdict.
   */
  disconnectPeers?: DisconnectPeer[]
  /**
   * The drive's USB port path.
   *
   * Defaults to `driveId`, which IS the port path — the watcher
   * keys every bay by `drive.identity.usbPortPath`. Kept as a
   * separate parameter anyway so that a corpus recorded under a
   * different keying degrades to an empty hub chain (no hub
   * correlation) instead of to a wrong one.
   */
  usbPortPath?: string
  /**
   * This drive's hubs as physical hubs, so a drive on a USB 3
   * hub's High Speed side and one on its SuperSpeed side share
   * it. Optional: absent, it is read from
   * `outcome.physicalHubChain`, then from the port path.
   */
  physicalHubChain?: string[]
  /** This drive's earned throughput baseline, when one exists. */
  baseline?: DriveBaseline | null
}

/**
 * Turn a sealed job row into the observation the engine wants.
 *
 * Pure, and every field is either a direct reading or an
 * explicitly-named retrospective analogue of a live one:
 *
 *  - `recentThroughput` is the job's MEDIAN drive-side rate. A
 *    finished job has no "recent"; p50 is the honest whole-job
 *    stand-in, and an absent one yields an empty array, which
 *    `isCollapsed` reads as "no evidence of collapse" rather than
 *    as a collapse.
 *  - `msSinceProgress` is `longestNoProgressMs` — the longest gap
 *    the job ever had. Asking "did this job ever stall" is the
 *    retrospective form of "is it stalled now".
 *  - `ioErrorDelta` is the copy-stage total, not a window's.
 *    Probe-command increments remain in the vector's whole-job
 *    total, but do not become a disc-health verdict.
 */
export const buildDriveObservation = (input: {
  vector: JobFeatureVector
  evidence?: JobEvidence
}): DriveObservation => {
  const { vector } = input
  const evidence = input.evidence ?? {}
  const usbPortPath = evidence.usbPortPath ?? vector.driveId

  const throughput = vector.driveThroughputP50BytesPerSec

  return {
    driveId: vector.driveId,
    hubChain:
      evidence.physicalHubChain ??
      vector.outcome.physicalHubChain ??
      hubChainOf(usbPortPath),
    recentThroughput:
      throughput === null ? [] : [throughput],
    avgMsPerRead: vector.avgMsPerReadP50,
    ioErrorDelta: copyStageIoErrorDelta(vector.stages),
    errorLbas: evidence.errorLbas ?? [],
    msSinceProgress: vector.longestNoProgressMs,
    // Not measured anywhere yet. Zero is the "no evidence"
    // value the engine's flap check already treats as such,
    // and it is the only honest thing to pass.
    enumerationEvents: 0,
    hasKeyExpired:
      evidence.hasKeyExpired ??
      vector.outcome.hasKeyExpired ??
      vector.outcome.failureReason === "key_expired",
    hasVolumeKeyUnknown:
      evidence.hasVolumeKeyUnknown ??
      vector.outcome.hasVolumeKeyUnknown ??
      vector.outcome.failureReason === "volume_key_unknown",
    hasDriveDisappeared:
      evidence.hasDriveDisappeared ??
      vector.outcome.hasDriveDisappeared ??
      vector.outcome.failureReason === "drive_disappeared",
    // Both require cross-job memory that does not exist. False
    // means "nothing agrees with this yet", which keeps disc
    // verdicts at `suspected` — the conservative side.
    hasSecondDriveAgreement: false,
    hasCrossDiscHistory: false,
  }
}

/**
 * Run the engine over one finished job.
 *
 * `isPublished` defaults to the live gate, so production needs
 * no wiring: whatever `refreshHealthGate` last counted is what
 * this records. It stays a parameter so a test can drive both
 * sides of the switch without touching a state directory.
 */
export const evaluateJobHealth = (input: {
  vector: JobFeatureVector
  evidence?: JobEvidence
  isPublished?: boolean
}): ComputedJobVerdict => {
  const { vector } = input
  const observation = buildDriveObservation({
    vector,
    evidence: input.evidence,
  })

  const baseline = input.evidence?.baseline ?? null
  const baselines = new Map<string, DriveBaseline>()
  if (baseline !== null) {
    baselines.set(baseline.driveId, baseline)
  }

  // Only a lost drive is correlated, and only with other lost
  // drives. A peer is a bare "this drive left" fact: it carries
  // no key, errors, or throughput, so it can change this drive's
  // verdict only to `hub_fault`.
  const savedPeers = observation.hasDriveDisappeared
    ? (
        input.evidence?.disconnectPeers ??
        vector.outcome.disconnectPeers ??
        []
      ).filter(
        (peer) => peer.driveId !== observation.driveId,
      )
    : []
  const peers = savedPeers.map(buildPeerObservation)

  const result = evaluateHealth({
    observations: [observation, ...peers],
    baselines,
    // The shallowest node above this drive. Unused with a single
    // observation — `findFaultyHub` needs two collapsed drives
    // before a hub is ever named — but passing the real value
    // costs nothing and keeps the call honest if that changes.
    towerRootPortPath:
      observation.hubChain[0] ?? observation.driveId,
  })

  const judged = result.verdictsByDriveId.get(
    observation.driveId,
  )

  // A peer's expired key is not this drive's, so it cannot make
  // this verdict `key_expired`. It does block Reset bay for every
  // bay of the event, so the hub verdict says to refresh the key
  // first, as the tower alert does.
  const verdict =
    judged?.kind === "hub_fault" &&
    judged.message === HUB_DISCONNECT_VERDICT_MESSAGE &&
    savedPeers.some((peer) => peer.hasKeyExpired === true)
      ? {
          ...judged,
          message: HUB_DISCONNECT_KEY_VERDICT_MESSAGE,
        }
      : judged

  return {
    schemaVersion: HEALTH_FEATURE_SCHEMA_VERSION,
    jobId: vector.jobId,
    driveId: vector.driveId,
    computedAtMs: vector.endedAtMs,
    isPublished:
      input.isPublished ?? isHealthVerdictPublished(),
    // `evaluateHealth` always answers for every observation it
    // was given, so the fallback is unreachable — but a `Map`
    // lookup is optional at the type level and a thrown error
    // here would cost a rip its whole feature row.
    verdict: verdict ?? unjudged(),
    observation,
    thresholds: HEALTH_THRESHOLDS,
  }
}

/** A drive that left the bus, and nothing else known about it. */
const buildPeerObservation = (
  peer: DisconnectPeer,
): DriveObservation => ({
  driveId: peer.driveId,
  hubChain:
    peer.physicalHubChain ?? hubChainOf(peer.usbPortPath),
  recentThroughput: [],
  avgMsPerRead: null,
  ioErrorDelta: 0,
  errorLbas: [],
  msSinceProgress: 0,
  enumerationEvents: 0,
  hasKeyExpired: false,
  hasVolumeKeyUnknown: false,
  hasDriveDisappeared: true,
  hasSecondDriveAgreement: false,
  hasCrossDiscHistory: false,
})

/**
 * The engine answered for nobody. Unreachable, see above — and
 * `unknown`/`suspected` rather than `ok` if it ever is reached,
 * because "nothing judged this" is not evidence of health.
 */
const unjudged = (): Verdict =>
  makeVerdict("unknown", "suspected", [
    "The health engine returned no verdict for this drive.",
  ])
