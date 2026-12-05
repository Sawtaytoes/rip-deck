import {
  createSupervisionState,
  type DiscType,
  EMPTY_PROGRESS,
  type Job,
  type JobProgress,
  type JobState,
  makeVerdict,
  type VerdictConfidence,
  type VerdictKind,
} from "@rip-deck/contracts"
import { UNKNOWN_AT_STARTUP_DETAIL } from "../rip/bayLedger.ts"
import {
  type BaySnapshot,
  createBaySnapshot,
  createTowerSnapshot,
  type TowerSnapshot,
} from "./snapshot.ts"

/**
 * Server-side fixtures for `GET /json?fake=<name>`.
 *
 * Resolved in the API, following mux-magic's precedent: its
 * dry-run is a server-side `?fake=` in its Hono API, not a
 * browser mock. This deliberately does NOT settle the open
 * question of whether the eventual UI uses MSW — it is a backend
 * the dashboard can point at today, with `is_fake: true` on every
 * response so a fixture can never be mistaken for the rack.
 *
 * The scenarios are not decoration. They are the states that are
 * the REASON rip-deck exists, and every one of them is something
 * the tower has actually done or is expected to do:
 *
 *  - `disc_dirty` vs `disc_scratched` — the same symptom with
 *    opposite advice ("clean it" vs "source another copy"), and
 *    getting that wrong is how a tool loses the owner's trust.
 *  - a `hub_fault` across several bays, which must read as ONE
 *    problem with the hub rather than several bad discs.
 *  - `suspected` vs `confirmed`, the two-drive rule made visible.
 *  - a RISING ETA, which is a signal and not a cosmetic annoyance.
 *  - a quarantined drive with its clear control, because
 *    quarantine is never self-healing.
 *  - ZERO drives present, which is a normal state (F3) — the
 *    tower is switched off — and must not paint the rack red.
 *  - discs HELD at startup beside a genuinely failed rip, which
 *    is modelled on a real startup and is the pair the dashboard
 *    most has to keep apart.
 */

const bayLabel = (bay: number): string =>
  `${String(bay).padStart(2, "0")} - Example BD-X300`

const bayDriveId = (bay: number): string =>
  `usb-7-4-3-4-6-5-${bay}`

const buildFixtureJob = (input: {
  bay: number
  nowMs: number
  state?: JobState
  title?: string
  discType?: DiscType
  verdictKind?: VerdictKind
  confidence?: VerdictConfidence
  evidence?: string[]
  progress?: Partial<JobProgress>
  readErrorCount?: number
  /** Sentences a `completed` rip carries anyway. */
  warnings?: string[]
  elapsedMs?: number
  /**
   * Adopted from the bay ledger rather than watched.
   *
   * It DOES have a name and a destination: the bay ledger (v2)
   * carries `discName` and `destinationPath` as fields, so
   * `towerFeed.buildJob` passes both through for a held disc.
   * What it does not have is a disc TYPE — nothing recorded
   * one — so the identity here is shaped exactly as `buildJob`
   * builds it, `source: "disc"` and `discType: "unknown"`
   * included. A fixture that gave an adopted bay a `bluray` and
   * a poster would be testing a rack that does not exist.
   */
  isAdopted?: boolean
  /**
   * Where this rip landed, when the derived path is wrong.
   *
   * A data-disc image publishes a `[DATA] <title>` directory
   * rather than the bare title, and a card that showed the
   * derived path would be demonstrating a layout this build
   * does not produce.
   */
  destinationPath?: string
}): Job => {
  const {
    bay,
    nowMs,
    state = "ripping",
    title = "Larkham",
    discType = "bluray",
    verdictKind = "ok",
    confidence = "suspected",
    evidence = [],
    progress = {},
    readErrorCount = 0,
    warnings = [],
    elapsedMs = 8 * 60_000,
    isAdopted = false,
    destinationPath = null,
  } = input

  return {
    id: `fixture-job-${bay}`,
    driveId: bayDriveId(bay),
    state,
    startedAt: nowMs - elapsedMs,
    finishedAt:
      state === "completed" ||
      state === "failed" ||
      state === "cancelled"
        ? nowMs
        : null,
    identity: isAdopted
      ? {
          title,
          // Nothing looked this disc up: the ledger kept the
          // volume label and no more.
          year: null,
          discType: "unknown",
          source: "disc",
          posterUrl: null,
          volumeLabel: title,
          discNumber: null,
          discTotal: null,
        }
      : {
          title,
          year: 1950,
          discType,
          source: "tmdb",
          posterUrl: null,
          volumeLabel: title
            .toUpperCase()
            .replace(/ /g, "_"),
          discNumber: null,
          discTotal: null,
        },
    progress: {
      ...EMPTY_PROGRESS,
      totalFraction: 0.43,
      currentFraction: 0.61,
      totalLabel: "Backing up disc",
      currentLabel: "Saving file 3 of 78",
      bytesWritten: 14_000_000_000,
      throughputBytesPerSec: 21 * 1024 * 1024,
      etaSeconds: 900,
      etaTrend: "falling",
      ...progress,
    },
    verdict: makeVerdict(verdictKind, confidence, evidence),
    failureReason:
      state === "failed" ? "read_errors" : null,
    // Set for an adopted bay too, like `towerFeed.buildJob`:
    // the ledger records where the previous daemon's rip
    // landed, folder marker and all.
    destinationPath:
      destinationPath ??
      (isAdopted
        ? `/media/Disc-Rips/[BACKUP] ${title}`
        : `/media/Disc-Rips/${title}`),
    readErrorCount,
    warnings,
    isAdopted,
    isKeepTryingRequested: false,
  }
}

const buildFixtureBay = (input: {
  bay: number
  job?: Job | null
  isQuarantined?: boolean
  quarantineReason?: string | null
}): BaySnapshot => {
  const supervision = createSupervisionState(
    bayDriveId(input.bay),
  )

  return createBaySnapshot({
    driveId: bayDriveId(input.bay),
    label: bayLabel(input.bay),
    bay: input.bay,
    devPath: `/dev/sr${input.bay - 1}`,
    vendor: "EXAMPLE",
    model: "BD-RW BD-X300",
    serial: `FIXTURE00${input.bay}`,
    job: input.job ?? null,
    // A stalled fixture is what the watchdog's alert looks like
    // on a live bay: still retrying, not yet abandoned.
    stall:
      input.job?.state === "stalled"
        ? {
            kind: "hung",
            isAbandoning: false,
            reason:
              "Still running but no forward progress for 180s.",
          }
        : null,
    supervision: input.isQuarantined
      ? {
          ...supervision,
          restartCount: 3,
          isQuarantined: true,
          quarantineReason:
            input.quarantineReason ??
            "Crashed 3 times without staying up.",
        }
      : supervision,
  })
}

/** Every bay idle, so a scenario only has to name its outliers. */
const buildIdleBays = (bays: number[]): BaySnapshot[] =>
  bays.map((bay) => buildFixtureBay({ bay }))

const byBayNumber = (
  left: BaySnapshot,
  right: BaySnapshot,
): number => (left.bay ?? 0) - (right.bay ?? 0)

const ALL_SLOTS = [1, 2, 3, 4, 5, 6, 7, 8, 9]

const buildEmptyTower = (): TowerSnapshot =>
  // F3. Not an error, not an empty-state apology: the owner
  // switched the tower off, which is how he uses it.
  createTowerSnapshot({ isMqttEnabled: true })

const buildNineRips = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: ALL_SLOTS.map((bay) =>
      buildFixtureBay({
        bay,
        job: buildFixtureJob({
          bay,
          nowMs,
          title: `Fixture Disc ${bay}`,
          elapsedMs: bay * 90_000,
          progress: {
            totalFraction: bay / 10,
            etaSeconds: 3_600 - bay * 300,
          },
        }),
      }),
    ),
  })

/** One bay per verdict kind, every card the UI must render. */
const buildVerdicts = (nowMs: number): TowerSnapshot => {
  const kinds: VerdictKind[] = [
    "ok",
    "disc_dirty",
    "disc_read_error",
    "disc_scratched",
    "disc_marginal_slow",
    "drive_failing",
    "enumeration_flap",
    "drive_disappeared",
    "key_expired",
    "volume_key_unknown",
    "hub_fault",
    "unknown",
  ]

  return createTowerSnapshot({
    isMqttEnabled: true,
    bays: kinds.map((kind, index) =>
      buildFixtureBay({
        bay: index + 1,
        job: buildFixtureJob({
          bay: index + 1,
          nowMs,
          title: `Fixture ${kind}`,
          verdictKind: kind,
          confidence:
            kind === "ok" ? "suspected" : "confirmed",
          evidence:
            kind === "ok"
              ? []
              : [`Fixture evidence for ${kind}`],
          readErrorCount:
            kind === "disc_read_error"
              ? 1
              : kind === "disc_dirty" ||
                  kind === "disc_scratched"
                ? 12
                : 0,
        }),
      }),
    ),
  })
}

/**
 * A hub fault across four bays.
 *
 * Every affected bay carries the SAME hub verdict — not four
 * disc verdicts. Telling the owner to clean four discs because
 * a hub lost power is the confidently-wrong alert the verdict
 * model exists to prevent, and the tower view must group these
 * into one alert.
 */
const buildHubFault = (nowMs: number): TowerSnapshot => {
  const faultedSlots = [4, 5, 6, 7]

  return createTowerSnapshot({
    isMqttEnabled: true,
    bays: ALL_SLOTS.map((bay) =>
      faultedSlots.includes(bay)
        ? buildFixtureBay({
            bay,
            job: buildFixtureJob({
              bay,
              nowMs,
              state: "stalled",
              title: `Fixture Disc ${bay}`,
              verdictKind: "hub_fault",
              confidence: "confirmed",
              evidence: [
                "4 drives under hub 7-4.3.4.6 stopped " +
                  "together within 60s",
              ],
              progress: {
                etaSeconds: null,
                etaTrend: null,
              },
            }),
          })
        : buildFixtureBay({ bay }),
    ),
  })
}

/**
 * The two-drive rule, made visible.
 *
 * Bay 2 saw a dirty disc once — `suspected`, so it renders a
 * card and offers "retry in another drive". Bay 8 is the second
 * drive that agreed, so the same verdict is `confirmed` there,
 * and only that one may announce.
 */
const buildConfidence = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      ...buildIdleBays([1]),
      buildFixtureBay({
        bay: 2,
        job: buildFixtureJob({
          bay: 2,
          nowMs,
          title: "Larkham",
          verdictKind: "disc_dirty",
          confidence: "suspected",
          evidence: ["Errors scattered across 9 regions"],
          readErrorCount: 9,
        }),
      }),
      ...buildIdleBays([3, 4, 5, 6, 7]),
      buildFixtureBay({
        bay: 8,
        job: buildFixtureJob({
          bay: 8,
          nowMs,
          title: "Larkham",
          verdictKind: "disc_dirty",
          confidence: "confirmed",
          evidence: [
            "Errors scattered across 11 regions",
            "Second drive agrees — the disc, not the drive",
          ],
          readErrorCount: 11,
        }),
      }),
      ...buildIdleBays([9]),
    ],
  })

/**
 * A rising ETA.
 *
 * A signal in its own right (C6): the same d(progress)/dt
 * collapse the health engine watches, visible to the owner
 * before the rip fails. The bay is NOT failed and NOT alarmed —
 * a rising ETA on a healthy disc happens, so the card shows the
 * trend and the verdict stays `ok`.
 */
const buildRisingEta = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      ...buildIdleBays([1, 2]),
      buildFixtureBay({
        bay: 3,
        job: buildFixtureJob({
          bay: 3,
          nowMs,
          title: "Larkham",
          progress: {
            totalFraction: 0.11,
            etaSeconds: 5_400,
            etaTrend: "rising",
            throughputBytesPerSec: 15 * 1024 * 1024,
          },
        }),
      }),
      ...buildIdleBays([4, 5, 6, 7, 8, 9]),
    ],
  })

/**
 * A quarantined drive.
 *
 * Out of service until a human clears it — deliberately not
 * self-healing, because an automatic un-quarantine re-enters the
 * same crash loop later, at night, with nobody watching. The bay
 * therefore always offers `clear_quarantine`.
 */
const buildQuarantined = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      ...buildIdleBays([1, 2, 3, 4]),
      buildFixtureBay({
        bay: 5,
        isQuarantined: true,
        quarantineReason:
          "Crashed 3 times without staying up. Taken out of " +
          "service — clear it once the drive has been looked " +
          "at.",
      }),
      buildFixtureBay({
        bay: 6,
        job: buildFixtureJob({
          bay: 6,
          nowMs,
          title: "Fixture Disc 6",
        }),
      }),
      ...buildIdleBays([7, 8, 9]),
    ],
  })

/**
 * Three discs held at startup, and one that actually failed.
 *
 * ⚠️ This is modelled on a real startup; the titles and bays are
 * made up. `rip-deck:0.4.0` came up with finished discs still in
 * their bays, found no `bays.json`, and took
 * `adoptBayAtStartup`'s fail-closed branch on each —
 * `phase: "done"`, `outcome.kind: "needs_attention"`, carrying
 * `UNKNOWN_AT_STARTUP_DETAIL`. That is the intended outcome; it
 * is what stops duplicate ripping
 * ([decision](../../../../docs/decisions/2026-07-26-bay-memory-survives-a-restart.md)).
 *
 * Bay 1 carries a genuinely FAILED rip on purpose. The two
 * states are the pair the dashboard most has to keep apart, and
 * a fixture that only contains one of them proves nothing about
 * whether they read differently: "this disc failed to rip" wants
 * another copy of the disc, while "rip-deck does not know whether
 * this was ripped, so it did not" wants a button press.
 *
 * The verdict on a held bay is `unknown` / `suspected` because
 * that is what `towerFeed.buildVerdict` stamps on a bay no
 * health engine judged — never `confirmed`, since only a
 * confirmed verdict may announce, and announcing a verdict
 * nothing computed is the confidently-wrong alert the whole
 * model exists to prevent.
 */
const buildHeldAtStartup = (
  nowMs: number,
): TowerSnapshot => {
  const heldDiscs: {
    bay: number
    title: string
    discType: DiscType
  }[] = [
    {
      bay: 2,
      title: "KITE - BONUS DISC",
      discType: "bluray",
    },
    {
      bay: 4,
      title: "KITE - DIRECTOR'S CUT",
      discType: "uhd",
    },
    {
      bay: 6,
      title: "KITE - THEATRICAL CUT",
      discType: "uhd",
    },
  ]

  return createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      buildFixtureBay({
        bay: 1,
        job: buildFixtureJob({
          bay: 1,
          nowMs,
          state: "failed",
          title: "Fixture Scratched Disc",
          verdictKind: "disc_scratched",
          confidence: "confirmed",
          evidence: [
            "Errors concentrated in one continuous band",
          ],
          readErrorCount: 41,
          progress: {
            totalFraction: 0.62,
            etaSeconds: null,
            etaTrend: null,
            throughputBytesPerSec: null,
          },
        }),
      }),
      ...buildIdleBays([3, 5, 7, 8, 9]),
      ...heldDiscs.map(({ bay, title, discType }) =>
        buildFixtureBay({
          bay,
          job: buildFixtureJob({
            bay,
            nowMs,
            state: "needs_attention",
            title,
            discType,
            verdictKind: "unknown",
            confidence: "suspected",
            evidence: [UNKNOWN_AT_STARTUP_DETAIL],
            // Nothing ran, so there are no numbers. A held bay
            // showing 43% and "~15m left" would be a card
            // describing a rip that never started.
            progress: {
              totalFraction: 0,
              currentFraction: 0,
              totalLabel: null,
              currentLabel: null,
              bytesWritten: 0,
              throughputBytesPerSec: null,
              etaSeconds: null,
              etaTrend: null,
            },
            elapsedMs: 0,
          }),
        }),
      ),
    ].sort(byBayNumber),
  })
}

/**
 * Three rips that FINISHED, and that nothing measured.
 *
 * ⚠️ This is modelled on a real rack state under
 * `rip-deck:0.5.0`; the titles and bays are made up. Finished
 * discs were successful, verified backups adopted from the bay
 * ledger, and the dashboard
 * presented them as a fault: a full-width red banner, a yellow
 * "needs attention" heading, and a **Retry in another drive**
 * button on each — an invitation to re-rip the exact discs the
 * ledger exists to protect.
 *
 * The conflation was `verdict !== "ok"` meaning trouble.
 * `towerFeed` stamps `unknown` on every bay it did not measure,
 * and its header explains at length why `ok` there would be a
 * lie. `unknown` means "nothing judged this rip" — a statement
 * about rip-deck's instrumentation, not about the disc.
 *
 * So this scenario exists to hold that line. A `completed` job
 * must read as completed whatever its verdict: calm, out of the
 * attention bucket, no banner, no re-rip control.
 *
 * These bays are `isAdopted` and they are NAMED. That is the
 * second half of the same defect: the cards used to fall back to
 * the bay label because `identity` was null, so finished discs
 * read as "02 - Example BD-X300". The bay
 * ledger carries the disc name and the destination as fields
 * now, so an adopted bay has both — with no disc type, no year
 * and no poster, because nothing looked this disc up.
 */
const buildUnmeasured = (nowMs: number): TowerSnapshot => {
  const adoptedDiscs = [
    { bay: 2, title: "KITE - BONUS DISC" },
    { bay: 4, title: "KITE - DIRECTOR'S CUT" },
    { bay: 6, title: "KITE - THEATRICAL CUT" },
  ]

  return createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      ...buildIdleBays([1, 3, 5, 7, 8, 9]),
      ...adoptedDiscs.map(({ bay, title }) =>
        buildFixtureBay({
          bay,
          job: buildFixtureJob({
            bay,
            nowMs,
            state: "completed",
            title,
            isAdopted: true,
            verdictKind: "unknown",
            confidence: "suspected",
            // The bay's own outcome sentence, and nothing
            // else. The second line here used to explain that
            // the health engine did not run — it does, and its
            // answer is shown once `health/publish.ts` counts
            // enough corpus to allow it. A note about
            // rip-deck's build state was never a fact about
            // these discs.
            evidence: [
              "held on startup: the bay ledger already had " +
                "this disc",
            ],
            progress: {
              totalFraction: 1,
              // An adopted bay's progress is whatever the
              // ledger recorded, and it recorded no stage.
              // Leaving the default in would put "Saving file
              // 3 of 78" on a rip that finished last night.
              currentLabel: null,
              totalLabel: null,
              throughputBytesPerSec: null,
              etaSeconds: null,
              etaTrend: null,
            },
          }),
        }),
      ),
    ].sort(byBayNumber),
  })
}

/**
 * A flapping USB bus, with the two discs it held.
 *
 * The banner has to show ABOVE the held cards, so this fixture
 * pairs an unstable `usbStability` with two held bays — the exact
 * shape that would otherwise let the flap hide behind its own
 * symptom if it rode the per-bay `alerts` list. `buildTowerView`
 * turns `usbStability` into the `usb_alert` banner; the held bays
 * come from the same path as `held-at-startup`.
 */
const buildUsbFlap = (nowMs: number): TowerSnapshot => {
  const heldSlots = [7, 8]

  return createTowerSnapshot({
    isMqttEnabled: true,
    usbStability: {
      isUnstable: true,
      flappingDriveIds: heldSlots.map(bayDriveId),
      transitionCount: 11,
    },
    bays: [
      ...buildIdleBays([1, 2, 3, 4, 5, 6, 9]),
      ...heldSlots.map((bay) =>
        buildFixtureBay({
          bay,
          job: buildFixtureJob({
            bay,
            nowMs,
            state: "needs_attention",
            title: `Fixture Held Disc ${bay}`,
            verdictKind: "unknown",
            confidence: "suspected",
            evidence: [
              "could not read a name off this disc — the bus " +
                "was flapping when it was read.",
            ],
          }),
        }),
      ),
    ],
  })
}

/**
 * The nine-bay publicity view for the physical kiosk.
 *
 * It deliberately uses one empty bay and every row intent the
 * kiosk can show: active, stalled, successful, successful with
 * warnings, and failed. The four disc types appear in the same
 * frame. This is presentation data only; every fixture response
 * is marked fake and the kiosk disables its controls.
 */
const buildShowcase = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      buildFixtureBay({
        bay: 1,
        job: buildFixtureJob({
          bay: 1,
          nowMs,
          title: "Saga: Part Two",
          discType: "uhd",
          progress: {
            totalFraction: 0.18,
            etaSeconds: 2_940,
          },
        }),
      }),
      buildFixtureBay({
        bay: 2,
        job: buildFixtureJob({
          bay: 2,
          nowMs,
          title: "The Tin Robot",
          discType: "bluray",
          progress: {
            totalFraction: 0.46,
            etaSeconds: 1_680,
          },
        }),
      }),
      buildFixtureBay({
        bay: 3,
        job: buildFixtureJob({
          bay: 3,
          nowMs,
          title: "Classroom Songs!",
          discType: "dvd",
          progress: {
            totalFraction: 0.73,
            etaSeconds: 540,
          },
        }),
      }),
      buildFixtureBay({
        bay: 4,
        job: buildFixtureJob({
          bay: 4,
          nowMs,
          state: "stalled",
          title: "Midfloor",
          discType: "cd",
          progress: {
            totalFraction: 0.64,
            etaSeconds: null,
            etaTrend: null,
            throughputBytesPerSec: null,
          },
        }),
      }),
      buildFixtureBay({
        bay: 5,
        job: buildFixtureJob({
          bay: 5,
          nowMs,
          state: "completed",
          title: "Neon Chase 2049",
          discType: "uhd",
          progress: { totalFraction: 1 },
        }),
      }),
      buildFixtureBay({
        bay: 6,
        job: buildFixtureJob({
          bay: 6,
          nowMs,
          state: "completed",
          title: "Drifting Lanterns",
          discType: "bluray",
          progress: { totalFraction: 1 },
        }),
      }),
      buildFixtureBay({
        bay: 7,
        job: buildFixtureJob({
          bay: 7,
          nowMs,
          state: "completed",
          title: "The Puppet Picture",
          discType: "dvd",
          readErrorCount: 4,
          warnings: [
            "4 read errors occurred. The backup finished, " +
              "but it needs playback verification.",
          ],
          progress: { totalFraction: 1 },
        }),
      }),
      buildFixtureBay({
        bay: 8,
        job: buildFixtureJob({
          bay: 8,
          nowMs,
          state: "failed",
          title: "Shade of Teal",
          discType: "cd",
          verdictKind: "disc_scratched",
          confidence: "confirmed",
          evidence: [
            "Errors are concentrated in one continuous band.",
          ],
          readErrorCount: 41,
          progress: {
            totalFraction: 0.38,
            etaSeconds: null,
            etaTrend: null,
            throughputBytesPerSec: null,
          },
        }),
      }),
      buildFixtureBay({ bay: 9 }),
    ],
  })

/**
 * Pass, warning and fail, side by side.
 *
 * The three states of a finished rip, in one rack, because they
 * are only judgeable against each other: the question a reader
 * has is not "is amber legible" but "can I tell these three
 * apart at a glance from the doorway".
 *
 * Bay 5 is the rip this fixture was written for. A CSS DVD that
 * rode to `Backup done`, left a full ISO, and hit one bad
 * sector on the way. Before 2026-08-27 it wore bay 8's colours
 * — a `fail` badge saying there was no backup, over a backup
 * ([decision](../../../../docs/decisions/2026-08-27-a-read-error-on-a-verified-backup-is-a-warning-not-a-failure.md)).
 */
const buildThreeOutcomes = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      buildFixtureBay({
        bay: 1,
        job: buildFixtureJob({
          bay: 1,
          nowMs,
          state: "completed",
          title: "Fixture Disc 1",
          discType: "dvd",
        }),
      }),
      ...buildIdleBays([2, 3, 4]),
      buildFixtureBay({
        bay: 5,
        job: buildFixtureJob({
          bay: 5,
          nowMs,
          state: "completed",
          title: "Fixture Disc 5",
          discType: "dvd",
          readErrorCount: 4,
          warnings: [
            "4 read errors at 1.50 GB, 2.50 GB, 3.50 GB. " +
              "The backup finished and its structure " +
              "verified, so there IS a copy — it may have " +
              "damage in it. MakeMKV does not report whether " +
              "it re-read those sectors successfully or wrote " +
              "them off, and robot mode has no message that " +
              "would say — so Rip Deck cannot tell you which. " +
              "Play the disc through before you throw the " +
              "original away.",
          ],
        }),
      }),
      ...buildIdleBays([6, 7]),
      buildFixtureBay({
        bay: 8,
        job: buildFixtureJob({
          bay: 8,
          nowMs,
          state: "failed",
          title: "Fixture Disc 8",
          discType: "dvd",
          readErrorCount: 41,
        }),
      }),
      ...buildIdleBays([9]),
    ],
  })

/**
 * The three states a DATA CD-ROM leaves a bay in (A4).
 *
 * Added with the ddrescue path itself, because none of the
 * twelve fixtures before it could show one: on every earlier
 * build a data disc produced exactly one card — a refusal —
 * and there was nothing else to look at.
 *
 * The three bays are the three outcomes that path can reach:
 *
 *  1. **Imaging.** `Imaging the disc` rather than
 *     `Backing up disc`, and no `n of m` file counter: a raw
 *     image is one file. Progress is the image's own length, so
 *     it stops climbing during ddrescue's trim and scrape
 *     phases while the rip is still running.
 *  2. **Finished, with no ISO 9660 filesystem.** ⚠️ The line
 *     that looks like a fault and is not. A sampler library
 *     disc carries the sampler's own on-disc format, so the
 *     absence is normal and the success sentence says so.
 *  3. **Held for a name.** The common state for that same kind
 *     of disc: no filesystem means no volume label, and
 *     `makemkvcon` cannot read a data disc, so there is nobody
 *     left to ask but the operator.
 */
const buildDataDiscs = (nowMs: number): TowerSnapshot =>
  createTowerSnapshot({
    isMqttEnabled: true,
    bays: [
      buildFixtureBay({
        bay: 1,
        job: buildFixtureJob({
          bay: 1,
          nowMs,
          title: "Sampler Sound Library Vol 1",
          discType: "cd_rom",
          destinationPath:
            "/media/Disc-Rips/[DATA] Sampler Sound Library Vol 1",
          progress: {
            totalFraction: 0.61,
            currentFraction: 0.61,
            totalLabel: "Imaging the disc",
            currentLabel: null,
            fileIndex: null,
            fileCount: null,
            bytesWritten: 403_701_760,
            throughputBytesPerSec: 6 * 1024 * 1024,
            etaSeconds: 41,
            etaTrend: null,
          },
        }),
      }),
      buildFixtureBay({
        bay: 2,
        job: buildFixtureJob({
          bay: 2,
          nowMs,
          state: "completed",
          title: "Sampler Sound Library 2",
          discType: "cd_rom",
          destinationPath:
            "/media/Disc-Rips/[DATA] Sampler Sound Library 2",
          progress: {
            totalFraction: 1,
            // ⚠️ The defaults here are MakeMKV's, and a data rip
            // copies one file. Left alone, a finished sound
            // library would read "Saving file 3 of 78".
            totalLabel: "Imaging the disc",
            currentLabel: null,
            throughputBytesPerSec: null,
            etaSeconds: null,
            etaTrend: null,
          },
        }),
      }),
      buildFixtureBay({
        bay: 3,
        job: buildFixtureJob({
          bay: 3,
          nowMs,
          state: "needs_attention",
          title: "Unnamed data disc",
          discType: "cd_rom",
          verdictKind: "unknown",
          confidence: "suspected",
          evidence: [
            "this data disc carries no volume label, and " +
              "nothing can read a name off it — makemkvcon " +
              "does not handle data discs. Common on a sampler " +
              "or console disc, which has no ISO 9660 " +
              "filesystem to hold a label. Type its name on " +
              "this card and press Rip.",
          ],
        }),
      }),
      ...buildIdleBays([4, 5, 6, 7, 8, 9]),
    ],
  })

export const FIXTURE_NAMES = [
  "empty",
  "nine-rips",
  "verdicts",
  "hub-fault",
  "confidence",
  "rising-eta",
  "quarantined",
  "held-at-startup",
  "unmeasured",
  "usb-flap",
  "three-outcomes",
  "showcase",
  "data-disc",
] as const

export type FixtureName = (typeof FIXTURE_NAMES)[number]

export const isFixtureName = (
  name: string,
): name is FixtureName =>
  (FIXTURE_NAMES as readonly string[]).includes(name)

export const createFixtureSnapshot = (input: {
  name: FixtureName
  nowMs: number
}): TowerSnapshot => {
  const { name, nowMs } = input

  switch (name) {
    case "empty":
      return buildEmptyTower()
    case "nine-rips":
      return buildNineRips(nowMs)
    case "verdicts":
      return buildVerdicts(nowMs)
    case "hub-fault":
      return buildHubFault(nowMs)
    case "confidence":
      return buildConfidence(nowMs)
    case "rising-eta":
      return buildRisingEta(nowMs)
    case "quarantined":
      return buildQuarantined(nowMs)
    case "held-at-startup":
      return buildHeldAtStartup(nowMs)
    case "unmeasured":
      return buildUnmeasured(nowMs)
    case "usb-flap":
      return buildUsbFlap(nowMs)
    case "three-outcomes":
      return buildThreeOutcomes(nowMs)
    case "showcase":
      return buildShowcase(nowMs)
    case "data-disc":
      return buildDataDiscs(nowMs)
  }
}
