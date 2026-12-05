import { parseMakemkvLine } from "@mux-magic/tools"
import {
  EMPTY_PROGRESS,
  HEALTH_FEATURE_SCHEMA_VERSION,
  HEALTH_THRESHOLDS,
  isAnnounceable,
  type JobFeatureVector,
  type VerdictKind,
} from "@rip-deck/contracts"
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import {
  createRipObservations,
  observeOutcomeEvent,
  type RipTermination,
  summariseRip,
} from "../rip/outcome.ts"
import {
  DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE,
  describeRipOutcome,
} from "../rip/watcher.ts"
import { createBaseline } from "./baseline.ts"
import {
  createDisconnectWindow,
  DISCONNECT_WINDOW_MS,
  type DisconnectWindow,
  settleDisconnect,
} from "./disconnectWindow.ts"
import {
  HUB_DISCONNECT_KEY_VERDICT_MESSAGE,
  HUB_DISCONNECT_VERDICT_MESSAGE,
} from "./engine.ts"
import {
  buildDriveObservation,
  evaluateJobHealth,
} from "./jobVerdict.ts"
import {
  HEALTH_TUNING_MIN_JOB_COUNT,
  isHealthVerdictPublished,
  resetHealthGate,
} from "./publish.ts"

/**
 * The wire from a sealed job row to the health engine.
 *
 * ⚠️ These tests prove the WIRE — that the engine runs on real
 * job data, that its answer is recorded, and that the answer
 * cannot become a reported verdict while the gate is shut. They
 * prove nothing about whether the answer is CORRECT: every
 * threshold it is reached with is still invented, which is the
 * entire reason the gate exists.
 */

const MB = 1024 * 1024

/**
 * A job row shaped like the real ones on the tower: a 46 GB
 * Blu-ray that finished cleanly in about 33 minutes. The values
 * are made up, at the scale a healthy rip shows, so the
 * "healthy" case here clears every threshold the way a healthy
 * disc does.
 */
const vector = (
  overrides: Partial<JobFeatureVector> = {},
): JobFeatureVector => ({
  schemaVersion: HEALTH_FEATURE_SCHEMA_VERSION,
  jobId: "00000000-0000-4000-8000-000000000001",
  driveId: "6-3.2.3.3",
  kernelName: "sr9",
  discBytes: 46_000_000_000,
  startedAtMs: 1_700_000_000_000,
  endedAtMs: 1_700_002_000_000,
  durationMs: 2_000_000,

  sampleIntervalMs: HEALTH_THRESHOLDS.sampleIntervalMs,
  sampleCount: 1_000,
  missedSampleCount: 0,
  maxSchedulingJitterMs: 4,
  timedOutReadCount: 0,
  missingCounterSampleCount: 0,
  emptyTraySentinelSampleCount: 0,

  driveThroughputP10BytesPerSec: 15_000_000,
  driveThroughputP50BytesPerSec: 24_000_000,
  driveThroughputP90BytesPerSec: 33_000_000,
  driveThroughputTrimmedP90BytesPerSec: 32_500_000,
  ripThroughputP50BytesPerSec: 23_500_000,

  avgMsPerReadP50: 16,
  avgMsPerReadP90: 24,
  avgMsPerReadMax: 80,
  readUtilisationP90: 1,

  ioErrorTotalDelta: 4,
  readErrorCount: 0,
  longestNoProgressMs: 5_500,
  longestSilenceMs: 5_200,

  etaSampleCount: 990,
  etaRisingSampleCount: 130,
  etaRisingShare: 0.13,
  longestEtaRisingRunMs: 84_000,
  maxEtaRisingRunFractionSpan: 0.03,
  firstEtaRisingFraction: 0.00002,
  lastEtaRisingFraction: 0.27,
  etaRisingRuns: [],

  stages: [],
  outcome: {
    isSuccessful: true,
    failureReason: null,
    exitCode: 0,
    verdictKind: null,
  },
  ...overrides,
})

describe("the publish gate", () => {
  // The gate is process state, latched by `refreshHealthGate`.
  // A test that left it open would open it for every test file
  // sharing the worker.
  beforeEach(() => {
    resetHealthGate()
  })

  it("is shut until something counts the corpus", () => {
    // ⚠️ Not a tautology. A cold process has looked at no state
    // directory, so it knows of no corpus, so no verdict may be
    // reported. Anything that made this true by default would
    // publish guessed thresholds on a tower with three rips on
    // it.
    expect(isHealthVerdictPublished()).toBe(false)
    expect(HEALTH_TUNING_MIN_JOB_COUNT).toBe(30)
  })

  it("defaults every evaluation to unpublished", () => {
    const computed = evaluateJobHealth({ vector: vector() })

    expect(computed.isPublished).toBe(false)
  })

  it.each<VerdictKind>([
    "ok",
    "key_expired",
    "volume_key_unknown",
    "disc_scratched",
    "disc_dirty",
    "disc_marginal_slow",
  ])("records %s without publishing it", (kind) => {
    // Every engine output the single-job path can reach,
    // including the two that would be worst to get wrong: `ok`
    // over a struggling disc, and `key_expired` — which is
    // `confirmed`, and so would be ANNOUNCEABLE if anything ever
    // handed it to the MQTT bridge.
    //
    // The three it cannot reach (`hub_fault`, `drive_failing`,
    // `enumeration_flap`) need cross-drive or cross-disc memory
    // that does not exist; the gate is proved to hold for those
    // too in `rip/sampler.test.ts`, where the judge is a stub
    // that can return any kind at all.
    const computed = evaluateJobHealth({
      vector: forKind(kind),
      evidence: evidenceFor(kind),
    })

    expect(computed.verdict.kind).toBe(kind)
    expect(computed.isPublished).toBe(false)
  })
})

describe("kernel error stage attribution", () => {
  it("does not send startup probe errors to the verdict engine", () => {
    const observation = buildDriveObservation({
      vector: vector({
        ioErrorTotalDelta: 4,
        stages: [
          {
            label: "Scanning CD-ROM devices",
            firstAtMs: 0,
            lastAtMs: 2_000,
            durationMs: 2_000,
            sampleCount: 2,
            firstFraction: 0,
            lastFraction: 1,
            throughputP50BytesPerSec: 0,
            ioErrorDelta: 3,
          },
          {
            label: "Opening Blu-ray disc",
            firstAtMs: 2_000,
            lastAtMs: 4_000,
            durationMs: 2_000,
            sampleCount: 2,
            firstFraction: 0,
            lastFraction: 1,
            throughputP50BytesPerSec: 0,
            ioErrorDelta: 1,
          },
          {
            label: "Copying all files",
            firstAtMs: 4_000,
            lastAtMs: 10_000,
            durationMs: 6_000,
            sampleCount: 4,
            firstFraction: 0,
            lastFraction: 1,
            throughputP50BytesPerSec: 24 * MB,
            ioErrorDelta: 0,
          },
        ],
      }),
    })

    expect(observation.ioErrorDelta).toBe(0)
  })

  it("sends copy-stage kernel errors to the verdict engine", () => {
    const observation = buildDriveObservation({
      vector: vector({
        ioErrorTotalDelta: 5,
        stages: [
          {
            label: "Scanning CD-ROM devices",
            firstAtMs: 0,
            lastAtMs: 2_000,
            durationMs: 2_000,
            sampleCount: 2,
            firstFraction: 0,
            lastFraction: 1,
            throughputP50BytesPerSec: 0,
            ioErrorDelta: 3,
          },
          {
            label: "Copying all files",
            firstAtMs: 2_000,
            lastAtMs: 10_000,
            durationMs: 8_000,
            sampleCount: 5,
            firstFraction: 0,
            lastFraction: 1,
            throughputP50BytesPerSec: 24 * MB,
            ioErrorDelta: 2,
          },
        ],
      }),
    })

    expect(observation.ioErrorDelta).toBe(2)
  })
})

/** A job row that drives the engine to a particular answer. */
const forKind = (kind: VerdictKind): JobFeatureVector => {
  if (kind === "disc_marginal_slow") {
    // Reading at a fifth of baseline, but cleanly.
    return vector({ driveThroughputP50BytesPerSec: 3 * MB })
  }

  if (kind === "disc_dirty") {
    // Stalled far past `stallTimeoutMs`.
    return vector({ longestNoProgressMs: 600_000 })
  }

  return vector()
}

const evidenceFor = (kind: VerdictKind) => {
  if (kind === "key_expired") return { hasKeyExpired: true }

  if (kind === "volume_key_unknown") {
    return { hasVolumeKeyUnknown: true }
  }

  if (kind === "disc_scratched") {
    // Errors bunched into one band — a continuous scratch.
    return {
      errorLbas: [900_000, 902_000, 904_000, 906_000],
      // Only reached once the drive also looks unwell.
      hasKeyExpired: false,
    }
  }

  return {}
}

describe("the observation built from a sealed job", () => {
  it("reads the median rate as the job's throughput", () => {
    // A finished job has no "recent". p50 is the honest
    // whole-job stand-in, and it is named as such.
    const observation = buildDriveObservation({
      vector: vector(),
    })

    expect(observation.recentThroughput).toEqual([
      24_000_000,
    ])
  })

  it("has no throughput at all when nothing was sampled", () => {
    // Must read as "no evidence of collapse", never as a
    // collapse — a rip nobody measured is not a rip that failed.
    const observation = buildDriveObservation({
      vector: vector({
        driveThroughputP50BytesPerSec: null,
      }),
    })

    expect(observation.recentThroughput).toEqual([])
    expect(
      evaluateJobHealth({
        vector: vector({
          driveThroughputP50BytesPerSec: null,
        }),
      }).verdict.kind,
    ).toBe("ok")
  })

  it("reads the longest stall as the stall", () => {
    const observation = buildDriveObservation({
      vector: vector({ longestNoProgressMs: 600_000 }),
    })

    expect(observation.msSinceProgress).toBe(600_000)
  })

  it("derives the hub chain from the bay's port path", () => {
    // `driveId` IS the USB port path — the watcher keys every
    // bay by `drive.identity.usbPortPath`. Root-first, and the
    // drive's own leaf is not a hub.
    const observation = buildDriveObservation({
      vector: vector({ driveId: "6-3.2.3.3" }),
    })

    expect(observation.hubChain).toEqual([
      "6-3",
      "6-3.2",
      "6-3.2.3",
    ])
  })

  it("degrades to no hub chain when the id is not a path", () => {
    // A corpus recorded under a different keying must yield NO
    // hub correlation rather than a wrong one.
    const observation = buildDriveObservation({
      vector: vector({ driveId: "KE1234567890" }),
    })

    expect(observation.hubChain).toEqual([])
  })

  it("claims no cross-drive or cross-disc knowledge", () => {
    // None of the three is recorded anywhere yet. Passing a
    // fabricated value would let one bay's bad afternoon
    // quarantine a drive.
    const observation = buildDriveObservation({
      vector: vector(),
    })

    expect(observation.enumerationEvents).toBe(0)
    expect(observation.hasSecondDriveAgreement).toBe(false)
    expect(observation.hasCrossDiscHistory).toBe(false)
  })
})

describe("what one job's evaluation can conclude", () => {
  it("calls a clean 46 GB Blu-ray ok", () => {
    const computed = evaluateJobHealth({ vector: vector() })

    expect(computed.verdict.kind).toBe("ok")
    expect(isAnnounceable(computed.verdict)).toBe(false)
  })

  it("never confirms a disc verdict on one drive", () => {
    // `AGENTS.md`: only `confirmed` may announce, and a disc is
    // only confirmed once a second drive agrees. Nothing tracks
    // that yet, so this path cannot produce an announceable disc
    // verdict even with the gate open.
    const computed = evaluateJobHealth({
      vector: vector({ longestNoProgressMs: 600_000 }),
      isPublished: true,
    })

    expect(computed.verdict.kind).toBe("disc_dirty")
    expect(computed.verdict.confidence).toBe("suspected")
    expect(isAnnounceable(computed.verdict)).toBe(false)
  })

  it("cannot reach hub_fault from a single bay", () => {
    // `hubCorrelationMinDrives` is 2. Blaming a hub for one
    // bay's collapse would send the owner to check the wrong
    // thing, so the engine structurally cannot.
    const computed = evaluateJobHealth({
      vector: vector({
        driveThroughputP50BytesPerSec: 1 * MB,
        longestNoProgressMs: 600_000,
      }),
    })

    expect(computed.verdict.kind).not.toBe("hub_fault")
  })

  it("calls a bay whose drive left the bus a lost drive, not a disc", () => {
    // A healthy rip, reading fast when the hub reset. The one
    // offset MakeMKV logged after the drive was gone made this
    // `disc_read_error` before the rule.
    const computed = evaluateJobHealth({
      vector: vector({
        driveId: "6-3.2.3.6.5.4",
        driveThroughputP50BytesPerSec: 15_000_000,
        longestNoProgressMs: 7_500,
      }),
      evidence: {
        errorLbas: [40_000],
        hasDriveDisappeared: true,
      },
      isPublished: true,
    })

    expect(computed.verdict.kind).toBe("drive_disappeared")
    expect(computed.observation.hasDriveDisappeared).toBe(
      true,
    )
  })

  it("reads a lost drive from the sealed outcome", () => {
    // The live path passes no flag: the vector's own reason is
    // the one source, so a replay of a saved vector gets the
    // same answer the live rip did.
    const computed = evaluateJobHealth({
      vector: vector({
        outcome: {
          isSuccessful: false,
          failureReason: "drive_disappeared",
          exitCode: 0,
          verdictKind: null,
        },
      }),
      evidence: {
        errorLbas: [1_000, 1_000, 1_200, 1_200, 1_100],
      },
    })

    expect(computed.verdict.kind).toBe("drive_disappeared")
  })

  it("reads an expired key from an older row's reason", () => {
    // A row sealed before `outcome.hasKeyExpired` existed. Its
    // reason is the only record of the key, and a replay must
    // agree with the live verdict.
    const computed = evaluateJobHealth({
      vector: vector({
        outcome: {
          isSuccessful: false,
          failureReason: "key_expired",
          exitCode: 0,
          verdictKind: null,
        },
      }),
    })

    expect(computed.verdict.kind).toBe("key_expired")
  })

  it("reads an expired key from the sealed outcome when another reason won", () => {
    const computed = evaluateJobHealth({
      vector: vector({
        outcome: {
          isSuccessful: false,
          failureReason: "stall_timeout",
          exitCode: 143,
          verdictKind: null,
          hasDriveDisappeared: true,
          hasKeyExpired: true,
        },
      }),
    })

    expect(computed.verdict.kind).toBe("key_expired")
  })

  it("reads an unknown disc key from an older row's reason", () => {
    const computed = evaluateJobHealth({
      vector: vector({
        driveThroughputP50BytesPerSec: 1 * MB,
        outcome: {
          isSuccessful: false,
          failureReason: "volume_key_unknown",
          exitCode: 0,
          verdictKind: null,
        },
      }),
    })

    expect(computed.verdict.kind).toBe("volume_key_unknown")
  })

  it("judges a replay with no such evidence as before", () => {
    const observation = buildDriveObservation({
      vector: vector(),
    })

    expect(observation.hasDriveDisappeared).toBe(false)
  })

  it("judges against the drive's own baseline when it has one", () => {
    // 23.8 MB/s is healthy against the 17 MB/s seed and a
    // collapse against a drive that normally does 90.
    const computed = evaluateJobHealth({
      vector: vector(),
      evidence: {
        baseline: {
          ...createBaseline("6-3.2.3.3"),
          bytesPerSec: 90 * MB,
          sampleCount: 30,
        },
      },
    })

    expect(computed.verdict.kind).toBe("disc_marginal_slow")
  })
})

describe("the record it writes", () => {
  it("carries the thresholds it judged against", () => {
    // "What would the engine have said" is unanswerable months
    // later without knowing which numbers it said it with.
    const computed = evaluateJobHealth({ vector: vector() })

    expect(computed.thresholds.stallTimeoutMs).toBe(
      HEALTH_THRESHOLDS.stallTimeoutMs,
    )
    expect(
      computed.thresholds.collapseFractionOfBaseline,
    ).toBe(HEALTH_THRESHOLDS.collapseFractionOfBaseline)
  })

  it("carries the observation the engine was shown", () => {
    const computed = evaluateJobHealth({
      vector: vector(),
      evidence: { errorLbas: [1, 2, 3] },
    })

    expect(computed.observation.errorLbas).toEqual([
      1, 2, 3,
    ])
    expect(computed.observation.driveId).toBe("6-3.2.3.3")
  })

  it("is stamped with the job and the instant it ended", () => {
    const computed = evaluateJobHealth({ vector: vector() })

    expect(computed.jobId).toBe(
      "00000000-0000-4000-8000-000000000001",
    )
    expect(computed.computedAtMs).toBe(1_700_002_000_000)
    expect(computed.schemaVersion).toBe(
      HEALTH_FEATURE_SCHEMA_VERSION,
    )
  })

  it("replays a stored vector to the same answer", () => {
    // The property the whole unit exists for: tuning is a query
    // over persisted rows, not a re-rip. A judgement that
    // depended on anything but the row could not be replayed.
    const stored = vector({ longestNoProgressMs: 600_000 })

    expect(
      evaluateJobHealth({ vector: stored }).verdict,
    ).toEqual(evaluateJobHealth({ vector: stored }).verdict)
  })

  it("says nothing about whether the rip worked", () => {
    // `isRipSuccessful` is the sole authority, and it has
    // already run. A verdict of `ok` over a failed rip changes
    // nothing about the failure — the rule in `AGENTS.md` that
    // overrides everything.
    const failed = vector({
      outcome: {
        isSuccessful: false,
        failureReason: "read_errors",
        exitCode: 0,
        verdictKind: null,
      },
    })

    const computed = evaluateJobHealth({ vector: failed })

    expect(computed.verdict.kind).toBe("ok")
    expect(failed.outcome.isSuccessful).toBe(false)
    expect(failed.outcome.failureReason).toBe("read_errors")
  })
})

/**
 * A lost drive, end to end: the log lines, the rip's reason, the
 * engine's verdict, and the sentence and count on the bay card.
 *
 * The reason can be won by something else — the stall watchdog,
 * a prompt, an expired key — so these follow the fact through
 * every layer rather than stopping at the summary.
 */
describe("a lost drive through reason, verdict, and card", () => {
  const BACKUP_STARTED =
    'MSG:5072,131072,1,"Backing up disc into folder ' +
    '\\"file:///media/Disc-Rips/.rip-deck-incomplete-abc\\"",' +
    '"Backing up disc into folder \\"%1\\"",' +
    '"file:///media/Disc-Rips/.rip-deck-incomplete-abc"'

  const LOST_AT_ZERO =
    "MSG:2003,0,3,\"Error 'Posix error - No such device' " +
    "occurred while reading '/BDMV/STREAM/00002.m2ts' at offset " +
    "'0'\",\"Error '%1' occurred while reading '%2' at offset " +
    '\'%3\'","Posix error - No such device",' +
    '"/BDMV/STREAM/00002.m2ts","0"'

  const PROMPT =
    'MSG:5100,776,0,"The disc appears to be copy protected. ' +
    'Continue?","%1","x"'

  const KEY_EXPIRED =
    'MSG:5021,0,0,"The MakeMKV trial period has expired.",' +
    '"%1","expired"'

  // MakeMKV's own codes, flags, and strings; the path is made up.
  const AACS_DUMP_SAVED =
    'MSG:3332,16908288,2,"Saved AACS dump file as ' +
    '/made-up/EXAMPLE.aacs","Saved %1 dump file as %2",' +
    '"AACS","/made-up/EXAMPLE.aacs"'

  const VOLUME_KEY_UNKNOWN =
    'MSG:3303,0,0,"The volume key is unknown for this disc - ' +
    'video can\'t be decrypted","The volume key is unknown ' +
    "for this disc - video can't be decrypted\""

  const BACKUP_FAILED =
    'MSG:5069,128,0,"Backup failed","Backup failed"'

  const run = (input: {
    lines: string[]
    termination: RipTermination
    exitCode: number
    kernelIoErrorCount: number
    longestNoProgressMs: number
  }) => {
    const observations = input.lines
      .map(parseMakemkvLine)
      .reduce(
        (folded, event) =>
          observeOutcomeEvent({
            observations: folded,
            event,
          }),
        createRipObservations(),
      )

    const summary = summariseRip({
      observations,
      exitCode: input.exitCode,
      termination: input.termination,
    })

    // What `ripJob` seals and hands the engine.
    const sealed = vector({
      longestNoProgressMs: input.longestNoProgressMs,
      driveThroughputP50BytesPerSec: 1 * MB,
      outcome: {
        isSuccessful: summary.isSuccessful,
        failureReason: summary.failureReason,
        exitCode: input.exitCode,
        verdictKind: null,
        hasDriveDisappeared: summary.hasDriveDisappeared,
        hasKeyExpired: summary.hasKeyExpired,
        hasVolumeKeyUnknown: summary.hasVolumeKeyUnknown,
      },
    })

    const computed = evaluateJobHealth({
      vector: sealed,
      evidence: { errorLbas: observations.errorLbas },
      isPublished: true,
    })

    // A replay of the saved vector, months later: no evidence.
    const replayed = evaluateJobHealth({
      vector: sealed,
      isPublished: true,
    })

    const card = describeRipOutcome({
      result: {
        ...summary,
        termination: input.termination,
        exitCode: input.exitCode,
        observations,
        kernelIoErrorCount: input.kernelIoErrorCount,
        progress: EMPTY_PROGRESS,
        destinationPath: null,
        incompletePath: null,
        hasCollision: false,
        wrongDriveDevPath: null,
        verificationFailure: null,
        stderr: "",
      },
      destinationPath: "/media/Disc-Rips",
    })

    return {
      summary,
      verdict: computed.verdict,
      replayedKind: replayed.verdict.kind,
      card,
    }
  }

  it("keeps a watchdog stop of a lost drive off the disc", () => {
    // The watchdog's reason wins, a ten-minute progress gap and
    // a kernel teardown error are on the record, and MakeMKV
    // reported no genuine read error. Before the fact was carried
    // on its own, this was `disc_dirty` and "1 read error".
    const { summary, verdict, card } = run({
      lines: [BACKUP_STARTED, LOST_AT_ZERO],
      termination: "stall_timeout",
      exitCode: 143,
      kernelIoErrorCount: 1,
      longestNoProgressMs: 600_000,
    })

    expect(summary.failureReason).toBe("stall_timeout")
    expect(verdict.kind).toBe("drive_disappeared")
    expect(card.readErrorCount).toBe(0)
    expect(card.detail).toContain("left the USB bus")
  })

  it("follows a prompt stopped as exited through to the card", () => {
    // `ripJob` stops a prompting makemkvcon with `exited`.
    const { summary, verdict, card } = run({
      lines: [BACKUP_STARTED, PROMPT, LOST_AT_ZERO],
      termination: "exited",
      exitCode: 0,
      kernelIoErrorCount: 2,
      longestNoProgressMs: 5_000,
    })

    expect(summary.failureReason).toBe("interactive_prompt")
    expect(verdict.kind).toBe("drive_disappeared")
    expect(card.readErrorCount).toBe(0)
    expect(card.detail).toContain("left the USB bus")
  })

  it("lets an expired key speak for the whole job", () => {
    const { summary, verdict, replayedKind, card } = run({
      lines: [KEY_EXPIRED, BACKUP_STARTED, LOST_AT_ZERO],
      termination: "exited",
      exitCode: 0,
      kernelIoErrorCount: 0,
      longestNoProgressMs: 5_000,
    })

    expect(summary.failureReason).toBe("key_expired")
    expect(verdict.kind).toBe("key_expired")
    expect(replayedKind).toBe("key_expired")
    // The drive loss is still said, with one way back: the key
    // first.
    expect(card.detail).toContain(
      DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE,
    )
    expect(card.detail.split("Reset bay")).toHaveLength(2)
  })

  it("keeps the key first when the watchdog won the reason", () => {
    // The key expired, the drive left, and the watchdog stopped
    // the rip. The live verdict, the replay, and the card must
    // all put the key first.
    const { summary, verdict, replayedKind, card } = run({
      lines: [KEY_EXPIRED, BACKUP_STARTED, LOST_AT_ZERO],
      termination: "stall_timeout",
      exitCode: 143,
      kernelIoErrorCount: 1,
      longestNoProgressMs: 600_000,
    })

    expect(summary.failureReason).toBe("stall_timeout")
    expect(verdict.kind).toBe("key_expired")
    expect(replayedKind).toBe("key_expired")
    expect(card.detail).toContain(
      DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE,
    )
    expect(card.detail.split("Reset bay")).toHaveLength(2)
  })

  it("names the missing disc key in all three, not the disc", () => {
    // A 4K disc with no key: five kernel I/O errors and a slow,
    // stalled copy. This was `empty_output`, a slow-disc verdict,
    // and "nothing was written at the destination at all".
    const { summary, verdict, replayedKind, card } = run({
      lines: [
        BACKUP_STARTED,
        AACS_DUMP_SAVED,
        VOLUME_KEY_UNKNOWN,
        BACKUP_FAILED,
      ],
      termination: "exited",
      exitCode: 0,
      kernelIoErrorCount: 5,
      longestNoProgressMs: 600_000,
    })

    expect(summary.failureReason).toBe("volume_key_unknown")
    expect(verdict.kind).toBe("volume_key_unknown")
    expect(replayedKind).toBe("volume_key_unknown")
    expect(card.failureReason).toBe("volume_key_unknown")
    expect(card.readErrorCount).toBe(0)
    expect(card.detail).toContain("decryption key")
    expect(card.detail).not.toContain("nothing was written")
  })

  it("keeps an unknown disc key when the watchdog won the reason", () => {
    const { summary, verdict, replayedKind, card } = run({
      lines: [BACKUP_STARTED, VOLUME_KEY_UNKNOWN],
      termination: "stall_timeout",
      exitCode: 143,
      kernelIoErrorCount: 5,
      longestNoProgressMs: 600_000,
    })

    expect(summary.failureReason).toBe("stall_timeout")
    expect(verdict.kind).toBe("volume_key_unknown")
    expect(replayedKind).toBe("volume_key_unknown")
    expect(card.readErrorCount).toBe(0)
    expect(card.detail).toContain("decryption key")
  })

  it("reports a plain lost drive the same way in all three", () => {
    const { summary, verdict, replayedKind, card } = run({
      lines: [BACKUP_STARTED, LOST_AT_ZERO],
      termination: "exited",
      exitCode: 0,
      kernelIoErrorCount: 1,
      longestNoProgressMs: 5_000,
    })

    expect(summary.failureReason).toBe("drive_disappeared")
    expect(verdict.kind).toBe("drive_disappeared")
    expect(replayedKind).toBe("drive_disappeared")
    expect(card.failureReason).toBe("drive_disappeared")
    expect(card.readErrorCount).toBe(0)
  })
})

describe("drives that left the bus together, as the daemon judges them", () => {
  // What `ripJob` does: each rip records the moment its drive
  // left in the shared window, and each lost-drive job is judged
  // with the other drives that left near that moment.
  const lostVector = (driveId: string) =>
    vector({
      driveId,
      outcome: {
        isSuccessful: false,
        failureReason: "drive_disappeared",
        exitCode: 0,
        verdictKind: null,
        hasDriveDisappeared: true,
        hasKeyExpired: false,
      },
    })

  const judge = (input: {
    window: DisconnectWindow
    driveId: string
    atMs: number
  }) =>
    evaluateJobHealth({
      vector: lostVector(input.driveId),
      evidence: {
        disconnectPeers: input.window.peersOf({
          driveId: input.driveId,
          jobId: null,
          atMonoMs: input.atMs,
        }),
      },
      isPublished: true,
    }).verdict

  it("calls two drives under one hub that left together a hub fault", () => {
    const window = createDisconnectWindow()

    window.record({
      driveId: "6-3.2.3.1",
      usbPortPath: "6-3.2.3.1",
      atMs: 1_000_000,
      atMonoMs: 1_000_000,
      jobId: null,
    })
    window.record({
      driveId: "6-3.2.3.2",
      usbPortPath: "6-3.2.3.2",
      atMs: 1_000_400,
      atMonoMs: 1_000_400,
      jobId: null,
    })

    for (const [driveId, atMs] of [
      ["6-3.2.3.1", 1_000_000],
      ["6-3.2.3.2", 1_000_400],
    ] as const) {
      const verdict = judge({ window, driveId, atMs })

      expect(verdict.kind).toBe("hub_fault")
      expect(verdict.message).toBe(
        HUB_DISCONNECT_VERDICT_MESSAGE,
      )
      expect(verdict.evidence[0]).toContain(
        "2 drives under 6-3.2.3",
      )
    }
  })

  it("still names the shared hub when an unrelated drive on another root left too", () => {
    const window = createDisconnectWindow()

    for (const [driveId, atMs] of [
      ["6-3.2.3.1", 1_000_000],
      ["6-3.2.3.2", 1_000_100],
      ["3-4.1", 1_000_050],
    ] as const) {
      window.record({
        driveId,
        usbPortPath: driveId,
        atMs,
        atMonoMs: atMs,
        jobId: null,
      })
    }

    const pair = judge({
      window,
      driveId: "6-3.2.3.1",
      atMs: 1_000_000,
    })

    expect(pair.kind).toBe("hub_fault")
    expect(pair.evidence[0]).toContain(
      "2 drives under 6-3.2.3",
    )
    expect(
      judge({ window, driveId: "3-4.1", atMs: 1_000_050 })
        .kind,
    ).toBe("drive_disappeared")
  })

  it("names the shared hub even when the engine is handed an unrelated peer", () => {
    // The engine's own rule, without the window's grouping: the
    // drive on another root must not hide the pair's hub.
    const computed = evaluateJobHealth({
      vector: lostVector("6-3.2.3.1"),
      evidence: {
        disconnectPeers: [
          {
            driveId: "6-3.2.3.2",
            usbPortPath: "6-3.2.3.2",
            atMs: 1_000_100,
          },
          {
            driveId: "3-4.1",
            usbPortPath: "3-4.1",
            atMs: 1_000_050,
          },
        ],
      },
    })

    expect(computed.verdict.kind).toBe("hub_fault")
    expect(computed.verdict.evidence[0]).toContain(
      "2 drives under 6-3.2.3",
    )
  })

  it("replays a saved hub verdict from the vector alone", () => {
    // `ripJob` saves the peers in the outcome, so a replay of the
    // sealed vector, with no evidence, reaches the same verdict.
    const sealed = vector({
      driveId: "6-3.2.3.1",
      outcome: {
        isSuccessful: false,
        failureReason: "drive_disappeared",
        exitCode: 0,
        verdictKind: null,
        hasDriveDisappeared: true,
        hasKeyExpired: false,
        disconnectPeers: [
          {
            driveId: "6-3.2.3.2",
            usbPortPath: "6-3.2.3.2",
            atMs: 1_000_100,
          },
        ],
      },
    })

    expect(
      evaluateJobHealth({ vector: sealed }).verdict.kind,
    ).toBe("hub_fault")
  })

  it("joins the High Speed and SuperSpeed sides of one hub, live and on replay", () => {
    // One USB 3 hub, seen as `1-5.2` and `2-5.2`. One drive sits
    // on each side; their port paths share no root, and only the
    // physical chain read from the `peer` links joins them.
    const physicalHubChain = ["1-5/2-5", "1-5.2/2-5.2"]
    const window = createDisconnectWindow()

    window.record({
      driveId: "1-5.2.1",
      usbPortPath: "1-5.2.1",
      atMs: 1_000_000,
      atMonoMs: 1_000_000,
      jobId: null,
      physicalHubChain,
    })
    window.record({
      driveId: "2-5.2.4",
      usbPortPath: "2-5.2.4",
      atMs: 1_000_300,
      atMonoMs: 1_000_300,
      jobId: null,
      physicalHubChain,
    })

    const disconnectPeers = window.peersOf({
      driveId: "1-5.2.1",
      jobId: null,
      atMonoMs: 1_000_000,
    })
    const sealed = vector({
      driveId: "1-5.2.1",
      outcome: {
        isSuccessful: false,
        failureReason: "drive_disappeared",
        exitCode: 0,
        verdictKind: null,
        hasDriveDisappeared: true,
        hasKeyExpired: false,
        disconnectPeers,
        physicalHubChain,
      },
    })

    const live = evaluateJobHealth({
      vector: sealed,
      evidence: { disconnectPeers, physicalHubChain },
    }).verdict
    const replayed = evaluateJobHealth({
      vector: sealed,
    }).verdict

    expect(live.kind).toBe("hub_fault")
    expect(live.evidence[0]).toContain(
      "2 drives under 1-5.2/2-5.2",
    )
    expect(replayed).toEqual(live)

    // Without the physical chains, the same two port paths are
    // two lost drives on unrelated roots.
    expect(
      evaluateJobHealth({
        vector: lostVector("1-5.2.1"),
        evidence: {
          disconnectPeers: [
            {
              driveId: "2-5.2.4",
              usbPortPath: "2-5.2.4",
              atMs: 1_000_300,
            },
          ],
        },
      }).verdict.kind,
    ).toBe("drive_disappeared")
  })

  it("joins a paired chain with a raw one, live and on replay", () => {
    // This drive read its hub's `peer` links; its sibling's read
    // failed and kept the raw port path.
    const physicalHubChain = ["1-5/2-5", "1-5.2/2-5.2"]
    const disconnectPeers = [
      {
        driveId: "1-5.2.3",
        usbPortPath: "1-5.2.3",
        atMs: 1_000_200,
      },
    ]
    const sealed = vector({
      driveId: "1-5.2.1",
      outcome: {
        isSuccessful: false,
        failureReason: "drive_disappeared",
        exitCode: 0,
        verdictKind: null,
        hasDriveDisappeared: true,
        hasKeyExpired: false,
        disconnectPeers,
        physicalHubChain,
      },
    })

    const live = evaluateJobHealth({
      vector: sealed,
      evidence: { disconnectPeers, physicalHubChain },
    }).verdict

    expect(live.kind).toBe("hub_fault")
    expect(live.evidence[0]).toContain(
      "2 drives under 1-5.2/2-5.2",
    )
    expect(
      evaluateJobHealth({ vector: sealed }).verdict,
    ).toEqual(live)
  })

  it("says to refresh the key first when a peer's key expired, live and on replay", () => {
    // This bay only lost its drive. Its sibling's MakeMKV also
    // reported an expired key, so Reset bay cannot work yet.
    const disconnectPeers = [
      {
        driveId: "6-3.2.3.2",
        usbPortPath: "6-3.2.3.2",
        atMs: 1_000_100,
        hasKeyExpired: true,
      },
    ]
    const sealed = vector({
      driveId: "6-3.2.3.1",
      outcome: {
        isSuccessful: false,
        failureReason: "drive_disappeared",
        exitCode: 0,
        verdictKind: null,
        hasDriveDisappeared: true,
        hasKeyExpired: false,
        disconnectPeers,
      },
    })

    const live = evaluateJobHealth({
      vector: sealed,
      evidence: { disconnectPeers },
    }).verdict

    expect(live.kind).toBe("hub_fault")
    expect(live.message).toBe(
      HUB_DISCONNECT_KEY_VERDICT_MESSAGE,
    )
    expect(
      evaluateJobHealth({ vector: sealed }).verdict,
    ).toEqual(live)
  })

  it.each([
    [false, HUB_DISCONNECT_VERDICT_MESSAGE],
    [true, HUB_DISCONNECT_KEY_VERDICT_MESSAGE],
  ] as const)(
    "sends a disc with no key to its own card in a shared event (peer key expired %s), live and on replay",
    (hasKeyExpired, message) => {
      // This bay's disc had no decryption key, and its drive left
      // with a sibling's. Reset bay alone fails again here.
      const disconnectPeers = [
        {
          driveId: "6-3.2.3.2",
          usbPortPath: "6-3.2.3.2",
          atMs: 1_000_100,
          hasKeyExpired,
        },
      ]
      const sealed = vector({
        driveId: "6-3.2.3.1",
        outcome: {
          isSuccessful: false,
          failureReason: "volume_key_unknown",
          exitCode: 0,
          verdictKind: null,
          hasDriveDisappeared: true,
          hasKeyExpired: false,
          hasVolumeKeyUnknown: true,
          disconnectPeers,
        },
      })

      const live = evaluateJobHealth({
        vector: sealed,
        evidence: { disconnectPeers },
      }).verdict

      expect(live.kind).toBe("hub_fault")
      expect(live.message).toBe(message)
      expect(
        evaluateJobHealth({ vector: sealed }).verdict,
      ).toEqual(live)
    },
  )

  it("judges a raw path on each speed and a confirmed pair as one hub, live and on replay", () => {
    // A and B read no `peer` links, on the hub's two speeds; C
    // confirmed the pair. Each job is judged with the peers the
    // window gives it, and each saved vector replays alone.
    const physicalHubChain = ["1-5/2-5", "1-5.2/2-5.2"]
    const window = createDisconnectWindow()
    const jobs = [
      { driveId: "1-5.2.1", atMs: 1_000_000 },
      { driveId: "2-5.2.4", atMs: 1_000_100 },
      {
        driveId: "2-5.2.2",
        atMs: 1_000_200,
        physicalHubChain,
      },
    ]

    for (const job of jobs) {
      window.record({
        usbPortPath: job.driveId,
        atMonoMs: job.atMs,
        jobId: `job-${job.driveId}`,
        ...job,
      })
    }

    for (const job of jobs) {
      const disconnectPeers = window.peersOf({
        driveId: job.driveId,
        jobId: `job-${job.driveId}`,
        atMonoMs: job.atMs,
      })
      const sealed = vector({
        driveId: job.driveId,
        outcome: {
          isSuccessful: false,
          failureReason: "drive_disappeared",
          exitCode: 0,
          verdictKind: null,
          hasDriveDisappeared: true,
          hasKeyExpired: false,
          disconnectPeers,
          ...(job.physicalHubChain === undefined
            ? {}
            : { physicalHubChain: job.physicalHubChain }),
        },
      })

      const live = evaluateJobHealth({
        vector: sealed,
        evidence: { disconnectPeers },
      }).verdict

      expect(live.kind).toBe("hub_fault")
      expect(live.evidence[0]).toContain(
        "3 drives under 1-5.2/2-5.2",
      )
      expect(
        evaluateJobHealth({ vector: sealed }).verdict,
      ).toEqual(live)
    }
  })

  it("saves the grouping the alert uses when only a pruned event named the pair", () => {
    // C confirmed the pair, and its event has since been dropped.
    // A and B read raw paths on the hub's two speeds. The alert
    // groups them through the pair it remembers; each job must
    // save that grouping, or both are judged as lone drives.
    const window = createDisconnectWindow({ maxEntries: 2 })

    window.record({
      driveId: "2-5.2.2",
      usbPortPath: "2-5.2.2",
      atMs: 1_000,
      atMonoMs: 1_000,
      jobId: "job-c",
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    })

    const jobs = [
      { driveId: "1-5.2.1", jobId: "job-a", atMs: 100_000 },
      { driveId: "2-5.2.4", jobId: "job-b", atMs: 100_100 },
    ]

    for (const job of jobs) {
      window.record({
        ...job,
        usbPortPath: job.driveId,
        atMonoMs: job.atMs,
      })
    }

    expect(window.listEvents()).toMatchObject([
      {
        hubPath: "1-5.2/2-5.2",
        drives: [{ jobId: "job-a" }, { jobId: "job-b" }],
      },
    ])

    for (const job of jobs) {
      const placement = window.placementOf({
        ...job,
        atMonoMs: job.atMs,
      })
      const sealed = vector({
        driveId: job.driveId,
        outcome: {
          isSuccessful: false,
          failureReason: "drive_disappeared",
          exitCode: 0,
          verdictKind: null,
          hasDriveDisappeared: true,
          hasKeyExpired: false,
          disconnectPeers: placement.peers,
          ...(placement.physicalHubChain === undefined
            ? {}
            : {
                physicalHubChain:
                  placement.physicalHubChain,
              }),
        },
      })
      const replayed = evaluateJobHealth({
        vector: sealed,
      }).verdict

      expect(replayed.kind).toBe("hub_fault")
      expect(replayed.evidence[0]).toContain(
        "2 drives under 1-5.2/2-5.2",
      )
    }
  })

  it("judges a job that ends first with a sibling that drops 10 seconds later", async () => {
    // A's rip ends at once. B's drive drops 10 seconds after A's.
    // A waits until its event can take no more drives, so both
    // jobs are judged with both drives, live and on replay.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    })

    try {
      let monoMs = 0
      const window = createDisconnectWindow()
      const record = (driveId: string, atMs: number) => {
        const entry = {
          driveId,
          usbPortPath: driveId,
          atMs,
          atMonoMs: atMs,
          jobId: `job-${driveId}`,
        }

        window.record(entry)

        return entry
      }
      const settle = (entry: ReturnType<typeof record>) =>
        settleDisconnect({
          window,
          disconnect: entry,
          lostAtMonoMs: entry.atMonoMs,
          monoNow: () => monoMs,
        })

      const first = settle(record("6-3.2.3.1", 0))

      monoMs = 10_000
      await vi.advanceTimersByTimeAsync(10_000)

      const second = settle(record("6-3.2.3.2", 10_000))

      // Past the second drop's cutoff, which it still takes.
      monoMs = 10_000 + DISCONNECT_WINDOW_MS + 1
      await vi.advanceTimersByTimeAsync(
        DISCONNECT_WINDOW_MS + 1,
      )

      for (const [driveId, settled] of [
        ["6-3.2.3.1", first],
        ["6-3.2.3.2", second],
      ] as const) {
        const placement = await settled
        const sealed = vector({
          driveId,
          outcome: {
            isSuccessful: false,
            failureReason: "drive_disappeared",
            exitCode: 0,
            verdictKind: null,
            hasDriveDisappeared: true,
            hasKeyExpired: false,
            disconnectPeers: placement.peers,
          },
        })

        expect(
          evaluateJobHealth({ vector: sealed }).verdict
            .kind,
        ).toBe("hub_fault")
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps separate events as separate lost drives", () => {
    const window = createDisconnectWindow()

    window.record({
      driveId: "6-3.2.3.1",
      usbPortPath: "6-3.2.3.1",
      atMs: 1_000_000,
      atMonoMs: 1_000_000,
      jobId: null,
    })
    // Ten minutes later, another drive.
    window.record({
      driveId: "6-3.2.3.2",
      usbPortPath: "6-3.2.3.2",
      atMs: 1_600_000,
      atMonoMs: 1_600_000,
      jobId: null,
    })

    expect(
      judge({
        window,
        driveId: "6-3.2.3.1",
        atMs: 1_000_000,
      }).kind,
    ).toBe("drive_disappeared")
    expect(
      judge({
        window,
        driveId: "6-3.2.3.2",
        atMs: 1_600_000,
      }).kind,
    ).toBe("drive_disappeared")
  })

  it("does not count one drive that left twice as two", () => {
    const window = createDisconnectWindow()

    window.record({
      driveId: "6-3.2.3.1",
      usbPortPath: "6-3.2.3.1",
      atMs: 1_000_000,
      atMonoMs: 1_000_000,
      jobId: null,
    })
    window.record({
      driveId: "6-3.2.3.1",
      usbPortPath: "6-3.2.3.1",
      atMs: 1_000_500,
      atMonoMs: 1_000_500,
      jobId: null,
    })

    expect(
      judge({
        window,
        driveId: "6-3.2.3.1",
        atMs: 1_000_500,
      }).kind,
    ).toBe("drive_disappeared")
  })

  it("gives a healthy job no hub fault from other drives", () => {
    // Peers only matter to a drive that left itself.
    const computed = evaluateJobHealth({
      vector: vector({ driveId: "6-3.2.3.3" }),
      evidence: {
        disconnectPeers: [
          {
            driveId: "6-3.2.3.1",
            usbPortPath: "6-3.2.3.1",
            atMs: 1_000_000,
          },
          {
            driveId: "6-3.2.3.2",
            usbPortPath: "6-3.2.3.2",
            atMs: 1_000_000,
          },
        ],
      },
    })

    expect(computed.verdict.kind).toBe("ok")
  })

  it("lets this job's expired key outrank its peers", () => {
    const computed = evaluateJobHealth({
      vector: vector({
        driveId: "6-3.2.3.1",
        outcome: {
          isSuccessful: false,
          failureReason: "key_expired",
          exitCode: 0,
          verdictKind: null,
          hasDriveDisappeared: true,
          hasKeyExpired: true,
        },
      }),
      evidence: {
        disconnectPeers: [
          {
            driveId: "6-3.2.3.2",
            usbPortPath: "6-3.2.3.2",
            atMs: 1_000_000,
          },
        ],
      },
    })

    expect(computed.verdict.kind).toBe("key_expired")
  })
})
