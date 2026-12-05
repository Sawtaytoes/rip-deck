import {
  describeVolumeKeyUnknown,
  EMPTY_PROGRESS,
  type Job,
  KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_RESET_INSTRUCTION,
  makeVerdict,
  RESET_BAY_INSTRUCTION,
  type Verdict,
  type VerdictConfidence,
  type VerdictKind,
} from "@rip-deck/contracts"
import { describe, expect, it } from "vitest"
import {
  createDisconnectWindow,
  type DisconnectEvent,
} from "../health/disconnectWindow.ts"
import {
  HUB_DISCONNECT_BOTH_KEYS_MESSAGE,
  HUB_DISCONNECT_KEY_MESSAGE,
  HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE,
  HUB_DISCONNECT_MESSAGE,
  HUB_DISCONNECT_VERDICT_MESSAGE,
} from "../health/engine.ts"
import type { DriveAlertPayload } from "../mqtt/announcement.ts"
import { createRipDeckMqtt } from "../mqtt/bridge.ts"
import type {
  MqttClientLike,
  MqttConnectionConfig,
} from "../mqtt/client.ts"
import type {
  BayDiscFacts,
  DriveStatePayload,
} from "../mqtt/driveState.ts"
import { DEFAULT_TOPIC_CONFIG } from "../mqtt/topics.ts"
import { createRipObservations } from "../rip/outcome.ts"
import {
  type BayState,
  createBayState,
  describeRipOutcome,
} from "../rip/watcher.ts"
import {
  type BaySnapshot,
  createBaySnapshot,
  createTowerSnapshot,
} from "./snapshot.ts"
import { buildTowerView } from "./towerView.ts"

/**
 * Stage 4's headline claim is PARITY: the `/json` view and the
 * MQTT payloads say the same thing about the same bay.
 *
 * These tests do not assert that two hand-written shapes look
 * alike. They run the real bridge against a fake broker, capture
 * what it would have published, and demand byte-for-byte
 * equality with what `/json` serves. If someone reshapes a
 * payload on either side, this fails — which matters most for
 * `rip/event`, whose shape is a contract owned by
 * `automation.job_status_announcement` in Home Assistant.
 */

const NOW_MS = 1_800_000_000_000

const buildJob = (overrides: Partial<Job> = {}): Job => ({
  id: "job-a",
  driveId: "usb-6-3-1-2-4-4-2",
  state: "ripping",
  startedAt: NOW_MS - 600_000,
  finishedAt: null,
  identity: {
    title: "Larkham",
    year: 1950,
    discType: "bluray",
    source: "tmdb",
    posterUrl: null,
    volumeLabel: "LARKHAM",
    discNumber: null,
    discTotal: null,
  },
  progress: {
    ...EMPTY_PROGRESS,
    totalFraction: 0.43,
    totalLabel: "Backing up disc",
    currentLabel: "Saving file 3 of 78",
    throughputBytesPerSec: 22_020_096,
    etaSeconds: 900,
    etaTrend: "falling",
  },
  verdict: makeVerdict("ok", "suspected", []),
  failureReason: null,
  destinationPath: "/media/Disc-Rips/Larkham",
  readErrorCount: 0,
  warnings: [],
  isAdopted: false,
  isKeepTryingRequested: false,
  ...overrides,
})

/** A bay latched on a disc it has finished with. */
const heldDiscFacts = (
  overrides: Partial<BayState> = {},
): BayDiscFacts => ({
  bay: {
    ...createBayState({
      driveId: "usb-6-3-1-2-4-4-2",
      atMs: NOW_MS,
    }),
    phase: "done",
    sizeSectors: 22_500_000,
    discName: "KITE",
    discType: "bluray",
    destinationPath: "/media/Disc-Rips/KITE",
    outcome: {
      kind: "completed",
      detail: "/media/Disc-Rips/KITE",
    },
    latchedAtMs: NOW_MS - 600_000,
    ...overrides,
  },
  isDrivePresent: true,
})

const buildBay = (input: {
  bay: number
  job?: Job | null
  isQuarantined?: boolean
  disc?: BayDiscFacts
}) =>
  createBaySnapshot({
    driveId: `usb-6-3-1-2-4-4-${input.bay}`,
    label: `0${input.bay} - Pioneer BDR-211M`,
    bay: input.bay,
    devPath: `/dev/sr${9 - input.bay}`,
    job: input.job ?? null,
    disc: input.disc ?? null,
    supervision: {
      driveId: `usb-6-3-1-2-4-4-${input.bay}`,
      restartCount: input.isQuarantined ? 3 : 0,
      startedAt: null,
      isQuarantined: input.isQuarantined ?? false,
      quarantineReason: input.isQuarantined
        ? "Crashed 3 times without staying up."
        : null,
    },
  })

type PublishedMessage = {
  topic: string
  payload: string | Uint8Array
  isRetained: boolean
}

const createFakeBroker = () => {
  const published: PublishedMessage[] = []

  const client: MqttClientLike = {
    publishAsync: async (message) => {
      published.push(message)
    },
    subscribeAsync: async () => {},
    onMessage: () => {},
    onConnect: () => {},
    endAsync: async () => {},
  }

  return { client, published }
}

const brokerConfig: MqttConnectionConfig = {
  url: "mqtts://broker.invalid:8883",
  username: "rip-deck",
  password: "not-a-real-password",
  caFile: undefined,
  isRejectUnauthorized: true,
}

const parsePayload = <Payload>(
  payload: string | Uint8Array,
): Payload =>
  JSON.parse(
    typeof payload === "string"
      ? payload
      : Buffer.from(payload).toString("utf8"),
  ) as Payload

const view = (input: {
  bays: ReturnType<typeof buildBay>[]
  lastRip?: {
    job: Job
    verdict: ReturnType<typeof makeVerdict>
    driveLabel: string
  } | null
  disconnectEvents?: DisconnectEvent[]
}) =>
  buildTowerView({
    snapshot: {
      ...createTowerSnapshot({
        bays: input.bays,
        lastRip: input.lastRip ?? null,
        isMqttEnabled: true,
      }),
      disconnectEvents: input.disconnectEvents,
    },
    nowMs: NOW_MS,
    topicConfig: DEFAULT_TOPIC_CONFIG,
  })

describe("MQTT parity", () => {
  it("serves the same bay body the bridge publishes", async () => {
    const broker = createFakeBroker()
    const mqtt = await createRipDeckMqtt({
      config: brokerConfig,
      topicConfig: DEFAULT_TOPIC_CONFIG,
      connect: async () => broker.client,
    })

    const job = buildJob()

    await mqtt.publishDriveState({
      driveId: "usb-6-3-1-2-4-4-2",
      job,
      driveLabel: "02 - Pioneer BDR-211M",
      bay: 2,
      nowMs: NOW_MS,
    })

    const bay = view({ bays: [buildBay({ bay: 2, job })] })
      .bays[0]

    const message = broker.published.find(
      (candidate) => candidate.topic === bay.state_topic,
    )

    expect(message).toBeDefined()
    expect(
      parsePayload<DriveStatePayload>(
        message?.payload ?? "",
      ),
    ).toEqual(bay.state)
  })

  it("serves the TRAY half too, not just the job half", async () => {
    // `/json` promised "byte-for-byte the retained
    // `drive/<slug>` payload" while passing no tray facts at
    // all, so seven fields — `has_disc`,
    // `is_holding_finished_disc`, `disc_name`,
    // `destination_path`, `is_present`, `disc_size_sectors`,
    // `is_adopted` — were simply absent from every bay it
    // served. Those are exactly the fields that tell a bay
    // holding a finished disc apart from an empty one.
    const broker = createFakeBroker()
    const mqtt = await createRipDeckMqtt({
      config: brokerConfig,
      topicConfig: DEFAULT_TOPIC_CONFIG,
      connect: async () => broker.client,
    })

    const disc = heldDiscFacts()

    await mqtt.publishDriveState({
      driveId: "usb-6-3-1-2-4-4-2",
      job: null,
      driveLabel: "02 - Pioneer BDR-211M",
      bay: 2,
      nowMs: NOW_MS,
      disc,
    })

    const bay = view({
      bays: [buildBay({ bay: 2, disc })],
    }).bays[0]

    expect(bay.state).toMatchObject({
      has_disc: true,
      is_holding_finished_disc: true,
      disc_name: "KITE",
    })

    const message = broker.published.find(
      (candidate) => candidate.topic === bay.state_topic,
    )

    expect(
      parsePayload<DriveStatePayload>(
        message?.payload ?? "",
      ),
    ).toEqual(bay.state)
  })

  it("omits the tray fields when nobody described a tray", () => {
    // Absent, never defaulted. `has_disc: false` invented on
    // behalf of a producer that was never told about the tray —
    // a fixture, say — is the exact false "nothing loaded" the
    // fields exist to correct.
    const bay = view({ bays: [buildBay({ bay: 2 })] })
      .bays[0]

    expect("has_disc" in bay.state).toBe(false)
    expect("disc_name" in bay.state).toBe(false)
  })

  it("serves the tray command the ⏏ toggle reads", () => {
    // ⚠️ Not a reading of the drawer — there is none. It is
    // rip-deck's memory of its own last act, and without it
    // `nextTrayCommandFor` degrades to `open_bay` for every
    // empty bay, so the toggle never closes anything.
    expect(
      view({
        bays: [
          buildBay({
            bay: 2,
            disc: heldDiscFacts({
              lastTrayCommand: "open_bay",
            }),
          }),
        ],
      }).bays[0].last_tray_command,
    ).toBe("open_bay")

    expect(
      view({ bays: [buildBay({ bay: 2 })] }).bays[0]
        .last_tray_command,
    ).toBeNull()
  })

  it("serves the announcement payload unreshaped", async () => {
    const broker = createFakeBroker()
    const mqtt = await createRipDeckMqtt({
      config: brokerConfig,
      topicConfig: DEFAULT_TOPIC_CONFIG,
      connect: async () => broker.client,
    })

    const job = buildJob({
      state: "completed",
      finishedAt: NOW_MS,
    })
    const verdict = makeVerdict("ok", "confirmed", [])

    await mqtt.publishRipEvent({
      job,
      verdict,
      driveLabel: "02 - Pioneer BDR-211M",
    })

    const towerView = view({
      bays: [buildBay({ bay: 2, job })],
      lastRip: {
        job,
        verdict,
        driveLabel: "02 - Pioneer BDR-211M",
      },
    })

    const retained = broker.published.find(
      (candidate) =>
        candidate.topic === towerView.last_rip_topic,
    )

    // The retained `rip/last` copy is the one a dashboard reads,
    // so it is the one `/json` has to agree with.
    expect(retained?.isRetained).toBe(true)
    expect(parsePayload(retained?.payload ?? "")).toEqual(
      towerView.last_rip,
    )
  })

  it("serves the same alert body for a confirmed verdict", async () => {
    const broker = createFakeBroker()
    const mqtt = await createRipDeckMqtt({
      config: brokerConfig,
      topicConfig: DEFAULT_TOPIC_CONFIG,
      connect: async () => broker.client,
    })

    const verdict = makeVerdict("disc_dirty", "confirmed", [
      "Errors scattered across 11 regions",
    ])
    const job = buildJob({ verdict, readErrorCount: 11 })

    const isPublished = await mqtt.publishDriveAlert({
      driveId: "usb-6-3-1-2-4-4-2",
      verdict,
      driveLabel: "02 - Pioneer BDR-211M",
      bay: 2,
    })

    const bay = view({ bays: [buildBay({ bay: 2, job })] })
      .bays[0]

    expect(isPublished).toBe(true)

    const message = broker.published.find(
      (candidate) => candidate.topic === bay.alert_topic,
    )

    expect(
      parsePayload<DriveAlertPayload>(
        message?.payload ?? "",
      ),
    ).toEqual(bay.alert)
  })
})

describe("suspected vs confirmed", () => {
  it("shows a suspected verdict MQTT will not announce", () => {
    const verdict = makeVerdict("disc_dirty", "suspected", [
      "Errors scattered across 9 regions",
    ])

    const bay = view({
      bays: [
        buildBay({ bay: 2, job: buildJob({ verdict }) }),
      ],
    }).bays[0]

    // The card exists — that is the whole point of `suspected`.
    expect(bay.alert?.verdict).toBe("disc_dirty")
    expect(bay.verdict_confidence).toBe("suspected")
    // …but only two drives agreeing may wake the house.
    expect(bay.is_announceable).toBe(false)
    expect(bay.actions).not.toContain(
      "retry_in_another_drive",
    )
  })

  it("marks the confirmed twin announceable", () => {
    const verdict = makeVerdict("disc_dirty", "confirmed", [
      "Second drive agrees",
    ])

    const bay = view({
      bays: [
        buildBay({ bay: 8, job: buildJob({ verdict }) }),
      ],
    }).bays[0]

    expect(bay.is_announceable).toBe(true)
    expect(bay.actions).not.toContain(
      "retry_in_another_drive",
    )
  })

  it("offers no card at all for the default verdict", () => {
    const bay = view({
      bays: [buildBay({ bay: 2, job: buildJob() })],
    }).bays[0]

    // `ok` is the default and requires no evidence, so it is
    // not news and must not render as trouble.
    expect(bay.alert).toBeNull()
    expect(bay.is_announceable).toBe(false)
  })
})

describe("the tower view", () => {
  it("represents nine simultaneously-active bays", () => {
    const bays = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((bay) =>
      buildBay({
        bay,
        job: buildJob({ id: `job-${bay}` }),
      }),
    )

    const towerView = view({ bays })

    expect(towerView.bays).toHaveLength(9)
    expect(towerView.active_count).toBe(9)
    expect(
      new Set(towerView.bays.map((bay) => bay.state_topic))
        .size,
    ).toBe(9)
  })

  it("treats zero drives as normal, not as a fault", () => {
    const towerView = view({ bays: [] })

    // F3: the owner powers the tower independently. An empty
    // rack means "switched off".
    expect(towerView.is_tower_present).toBe(false)
    expect(towerView.drive_count).toBe(0)
    expect(towerView.error).toBe("")
    expect(towerView.alerts).toEqual([])
  })

  it("groups a hub fault into ONE alert, not four", () => {
    const verdict = makeVerdict("hub_fault", "confirmed", [
      "4 drives under hub 6-3.1.2.4 stopped together",
    ])

    const towerView = view({
      bays: [4, 5, 6, 7].map((bay) =>
        buildBay({
          bay,
          job: buildJob({ id: `job-${bay}`, verdict }),
        }),
      ),
    })

    expect(towerView.alerts).toHaveLength(1)
    expect(towerView.alerts[0].verdict).toBe("hub_fault")
    expect(towerView.alerts[0].subject).toBe("hub")
    expect(towerView.alerts[0].action).toBe("check_hub")
    expect(towerView.alerts[0].drive_ids).toHaveLength(4)
  })

  describe("drives that left the bus together", () => {
    const driveIdOf = (bay: number) =>
      `usb-6-3-1-2-4-4-${bay}`

    const event = (
      bays: number[],
      atMs = 1_000_000,
    ): DisconnectEvent => ({
      id: `disconnect:job-1-${String(atMs)}`,
      rootPath: "6-3",
      hubPath: "6-3.1.2",
      atMs,
      hasKeyExpired: false,
      drives: bays.map((bay) => ({
        driveId: driveIdOf(bay),
        usbPortPath: `6-3.1.2.${bay}`,
        atMs,
        atMonoMs: atMs,
        jobId: `job-${bay}-${String(atMs)}`,
      })),
    })

    const failedBay = (
      bay: number,
      verdict: Verdict,
      atMs = 1_000_000,
    ) =>
      buildBay({
        bay,
        job: buildJob({
          id: `job-${bay}-${String(atMs)}`,
          driveId: driveIdOf(bay),
          state: "failed",
          verdict,
        }),
      })

    const hubVerdict: Verdict = {
      ...makeVerdict("hub_fault", "suspected", [
        "2 drives under 6-3.1.2 left the USB bus during their rips.",
      ]),
      message: HUB_DISCONNECT_VERDICT_MESSAGE,
    }

    it("names both bays when a late sibling alone got the hub verdict", () => {
      // The first rip was judged before its sibling noticed, so
      // it kept `drive_disappeared`. The event still names both.
      const towerView = view({
        bays: [
          failedBay(
            1,
            makeVerdict(
              "drive_disappeared",
              "suspected",
              [],
            ),
          ),
          failedBay(2, hubVerdict),
        ],
        disconnectEvents: [event([1, 2])],
      })

      expect(towerView.alerts).toEqual([
        expect.objectContaining({
          id: "disconnect:job-1-1000000",
          verdict: "hub_fault",
          message: HUB_DISCONNECT_MESSAGE,
          confidence: "confirmed",
          is_announceable: false,
          drive_ids: [driveIdOf(1), driveIdOf(2)],
        }),
      ])
    })

    it("shows the event while the publish gate hides the verdicts", () => {
      // A fresh install: every finished bay shows `unknown`. The
      // event is an observed fact and is not gated.
      const unknown = makeVerdict(
        "unknown",
        "suspected",
        [],
      )
      const towerView = view({
        bays: [
          failedBay(1, unknown),
          failedBay(2, unknown),
        ],
        disconnectEvents: [event([1, 2])],
      })

      expect(towerView.alerts).toHaveLength(1)
      expect(towerView.alerts[0].message).toBe(
        HUB_DISCONNECT_MESSAGE,
      )
      expect(towerView.alerts[0].drive_ids).toHaveLength(2)
    })

    it("keeps the alert until its last bay is reset", () => {
      // Two bays, then one after a reset, then none.
      const twoBays = view({
        bays: [
          failedBay(1, hubVerdict),
          failedBay(2, hubVerdict),
        ],
        disconnectEvents: [event([1, 2])],
      })

      expect(twoBays.alerts[0].drive_ids).toHaveLength(2)
      expect(twoBays.alerts[0].is_shared_event).toBe(true)

      const oneBay = view({
        bays: [
          failedBay(1, hubVerdict),
          // Reset bay started a new job here.
          buildBay({
            bay: 2,
            job: buildJob({
              id: "job-new-2",
              driveId: driveIdOf(2),
            }),
          }),
        ],
        disconnectEvents: [event([1, 2])],
      })

      expect(oneBay.alerts).toHaveLength(1)
      expect(oneBay.alerts[0].drive_ids).toEqual([
        driveIdOf(1),
      ])
      expect(oneBay.alerts[0].is_shared_event).toBe(true)

      const noBay = view({
        bays: [
          buildBay({
            bay: 1,
            job: buildJob({
              id: "job-new-1",
              driveId: driveIdOf(1),
            }),
          }),
          buildBay({
            bay: 2,
            job: buildJob({
              id: "job-new-2",
              driveId: driveIdOf(2),
            }),
          }),
        ],
        disconnectEvents: [event([1, 2])],
      })

      expect(noBay.alerts).toEqual([])
    })

    it.each([
      ["the key bay", 1, "open"],
      ["the key bay", 1, "shut"],
      ["the other bay", 2, "open"],
      ["the other bay", 2, "shut"],
    ] as const)(
      "waits for the key after %s is reset first (gate %s)",
      (_, resetBay, gate) => {
        // Bay 1's MakeMKV reported an expired key; bay 2's did
        // not. Whichever bay is reset first, the bay left cannot
        // rip until the key is refreshed, so the banner must not
        // send the owner straight to Reset bay.
        const window = createDisconnectWindow()

        window.record({
          driveId: driveIdOf(1),
          usbPortPath: "6-3.1.2.1",
          atMs: 1_000_000,
          atMonoMs: 1_000_000,
          jobId: "job-1-1000000",
          hasKeyExpired: true,
        })
        window.record({
          driveId: driveIdOf(2),
          usbPortPath: "6-3.1.2.2",
          atMs: 1_000_000,
          atMonoMs: 1_000_000,
          jobId: "job-2-1000000",
        })

        // Each bay's own outcome sentence, as the rip writes it.
        // Bay 1's key is its reason; bay 2's drive loss is.
        const outcomeOf = (bay: number) =>
          describeRipOutcome({
            result: {
              isSuccessful: false,
              failureReason:
                bay === 1
                  ? "key_expired"
                  : "drive_disappeared",
              titlesSaved: null,
              readErrorCount: 0,
              hasDriveDisappeared: true,
              hasKeyExpired: bay === 1,
              hasVolumeKeyUnknown: false,
              warnings: [],
              termination: "exited",
              exitCode: 0,
              observations: createRipObservations(),
              kernelIoErrorCount: 0,
              progress: EMPTY_PROGRESS,
              destinationPath: null,
              incompletePath: "/made-up/incomplete",
              hasCollision: false,
              wrongDriveDevPath: null,
              verificationFailure: null,
              stderr: "",
            },
            destinationPath: "/made-up",
          }).detail
        // As the feed builds a card's verdict: the engine's lines,
        // then the rip's own, or the rip's alone with the gate
        // shut.
        const verdictOf = (bay: number): Verdict => {
          const outcome = outcomeOf(bay)

          if (gate === "shut") {
            return makeVerdict("unknown", "suspected", [
              outcome,
            ])
          }

          const computed =
            bay === 1
              ? makeVerdict("key_expired", "confirmed", [
                  "MakeMKV reported an expired or invalid key.",
                ])
              : hubVerdict

          return {
            ...computed,
            evidence: [...computed.evidence, outcome],
          }
        }
        const leftBay = resetBay === 1 ? 2 : 1

        const towerView = view({
          bays: [
            buildBay({
              bay: resetBay,
              job: buildJob({
                id: `job-new-${String(resetBay)}`,
                driveId: driveIdOf(resetBay),
              }),
            }),
            failedBay(leftBay, verdictOf(leftBay)),
          ],
          disconnectEvents: window.listEvents(),
        })

        expect(towerView.alerts).toHaveLength(1)
        expect(towerView.alerts[0].drive_ids).toEqual([
          driveIdOf(leftBay),
        ])
        expect(towerView.alerts[0].message).toBe(
          HUB_DISCONNECT_KEY_MESSAGE,
        )

        // The card agrees with the banner and gives one
        // instruction, the key first, and keeps its other lines:
        // the drive left, the disc is fine, and where the partial
        // copy was kept.
        const leftEvidence = (
          towerView.bays.find(
            (bay) => bay.drive_id === driveIdOf(leftBay),
          )?.alert?.evidence ?? []
        ).join(" ")

        expect(leftEvidence).toContain("left the USB bus")
        expect(leftEvidence).toContain(
          KEY_FIRST_RESET_INSTRUCTION,
        )
        expect(leftEvidence).not.toContain(
          RESET_BAY_INSTRUCTION,
        )
        expect(
          leftEvidence.split("Reset bay").length - 1,
        ).toBe(1)
        expect(leftEvidence).toContain(
          "The disc is not at fault",
        )
        expect(leftEvidence).toContain(
          "/made-up/incomplete",
        )
      },
    )

    // The outcome sentence of bay 1, whose disc had no decryption
    // key, as the rip writes it: its own reason, or a stall
    // timeout that won the reason.
    const keyUnknownOutcome = (
      failureReason:
        | "volume_key_unknown"
        | "stall_timeout"
        | "key_expired",
    ) =>
      describeRipOutcome({
        result: {
          isSuccessful: false,
          failureReason,
          titlesSaved: null,
          readErrorCount: 0,
          hasDriveDisappeared: true,
          // Its own MakeMKV reported both codes.
          hasKeyExpired: failureReason === "key_expired",
          hasVolumeKeyUnknown: true,
          warnings: [],
          termination:
            failureReason === "stall_timeout"
              ? "stall_timeout"
              : "exited",
          exitCode: 0,
          observations: createRipObservations(),
          kernelIoErrorCount: 0,
          progress: EMPTY_PROGRESS,
          destinationPath: null,
          incompletePath: null,
          hasCollision: false,
          wrongDriveDevPath: null,
          verificationFailure: null,
          stderr: "",
        },
        destinationPath: "/made-up",
      })

    const keyUnknownBay = (input: {
      failureReason:
        | "volume_key_unknown"
        | "stall_timeout"
        | "key_expired"
      gate: "open" | "shut"
      /** An older record stored only the reason. */
      isFactSaved?: boolean
    }) => {
      const outcome = keyUnknownOutcome(input.failureReason)

      return buildBay({
        bay: 1,
        job: buildJob({
          id: "job-1-1000000",
          driveId: driveIdOf(1),
          state: "failed",
          failureReason: input.failureReason,
          ...(input.isFactSaved === false
            ? {}
            : {
                hasVolumeKeyUnknown:
                  outcome.hasVolumeKeyUnknown === true,
              }),
          verdict:
            input.gate === "shut"
              ? makeVerdict("unknown", "suspected", [
                  outcome.detail,
                ])
              : input.failureReason === "key_expired"
                ? makeVerdict("key_expired", "suspected", [
                    "MakeMKV reported an expired or invalid key.",
                    outcome.detail,
                  ])
                : {
                    ...hubVerdict,
                    evidence: [
                      ...hubVerdict.evidence,
                      outcome.detail,
                    ],
                  },
        }),
      })
    }

    it.each([
      ["volume_key_unknown", "open", false],
      ["volume_key_unknown", "shut", false],
      ["volume_key_unknown", "open", true],
      ["volume_key_unknown", "shut", true],
      ["stall_timeout", "open", false],
      ["stall_timeout", "shut", false],
      ["stall_timeout", "open", true],
      ["stall_timeout", "shut", true],
    ] as const)(
      "sends the owner to each bay's own instruction when a disc has no key (reason %s, gate %s, expired key %s)",
      (failureReason, gate, hasKeyExpired) => {
        // Bay 1's disc had no decryption key; bay 2's drive just
        // left. Reset bay alone fails again on bay 1, so the
        // banner must not tell the owner to press it on each,
        // even when a stall timeout won bay 1's reason.
        const towerView = view({
          bays: [
            keyUnknownBay({ failureReason, gate }),
            failedBay(
              2,
              gate === "shut"
                ? makeVerdict("unknown", "suspected", [])
                : hubVerdict,
            ),
          ],
          disconnectEvents: [
            { ...event([1, 2]), hasKeyExpired },
          ],
        })

        expect(towerView.alerts).toHaveLength(1)
        expect(towerView.alerts[0].message).toBe(
          hasKeyExpired
            ? HUB_DISCONNECT_BOTH_KEYS_MESSAGE
            : HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE,
        )

        // The card says what its bay needs, in one ordered
        // instruction: MakeMKV's key first when it expired too.
        const evidence = (
          towerView.bays.find(
            (bay) => bay.drive_id === driveIdOf(1),
          )?.alert?.evidence ?? []
        ).join(" ")

        expect(evidence).toContain(
          "MakeMKV does not have this disc's decryption key, " +
            "so it could not decrypt the video, and the drive " +
            "left the USB bus. The disc is not at fault. " +
            (hasKeyExpired
              ? "MakeMKV's key has expired: refresh it first, " +
                "then update the key database, then press Reset " +
                "bay"
              : "Update the key database, then press Reset bay") +
            " when the drive is back",
        )
        expect(evidence.split("Reset bay").length - 1).toBe(
          1,
        )
        expect(evidence).not.toContain(
          KEY_FIRST_RESET_INSTRUCTION,
        )
      },
    )

    it("puts MakeMKV's key first in a sealed lone verdict when a peer's key expired later", () => {
      // Bay 1 sealed as a lone disconnect, so its saved verdict
      // says to update the key database. Bay 2 then joined the
      // event with an expired key. The card gives one ordered
      // instruction, not the saved shorter one beside it.
      const towerView = view({
        bays: [
          buildBay({
            bay: 1,
            job: buildJob({
              id: "job-1-1000000",
              driveId: driveIdOf(1),
              state: "failed",
              failureReason: "volume_key_unknown",
              hasVolumeKeyUnknown: true,
              verdict: {
                ...makeVerdict(
                  "volume_key_unknown",
                  "suspected",
                  [],
                ),
                message: `${describeVolumeKeyUnknown({
                  isDriveLost: true,
                  isKeyExpired: false,
                })}.`,
              },
            }),
          }),
          failedBay(2, hubVerdict),
        ],
        disconnectEvents: [
          { ...event([1, 2]), hasKeyExpired: true },
        ],
      })
      const alert = towerView.bays.find(
        (bay) => bay.drive_id === driveIdOf(1),
      )?.alert
      const card = [
        alert?.message ?? "",
        ...(alert?.evidence ?? []),
      ].join(" ")

      expect(card).toContain(
        `${KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION} when the drive is back`,
      )
      expect(card).not.toContain(
        KEY_DATABASE_RESET_INSTRUCTION,
      )
      expect(card.split("Reset bay").length - 1).toBe(1)
    })

    it.each(["open", "shut"] as const)(
      "gives one ordered instruction to a bay that reported both keys (gate %s)",
      (gate) => {
        // Bay 1's own MakeMKV reported an expired key and no
        // decryption key for the disc. The expired key wins the
        // reason; the card still names the key database.
        const window = createDisconnectWindow()

        window.record({
          driveId: driveIdOf(1),
          usbPortPath: "6-3.1.2.1",
          atMs: 1_000_000,
          atMonoMs: 1_000_000,
          jobId: "job-1-1000000",
          hasKeyExpired: true,
          hasVolumeKeyUnknown: true,
        })
        window.record({
          driveId: driveIdOf(2),
          usbPortPath: "6-3.1.2.2",
          atMs: 1_000_000,
          atMonoMs: 1_000_000,
          jobId: "job-2-1000000",
        })

        const towerView = view({
          bays: [
            keyUnknownBay({
              failureReason: "key_expired",
              gate,
            }),
            failedBay(
              2,
              gate === "shut"
                ? makeVerdict("unknown", "suspected", [])
                : hubVerdict,
            ),
          ],
          disconnectEvents: window.listEvents(),
        })

        expect(towerView.alerts[0].message).toBe(
          HUB_DISCONNECT_BOTH_KEYS_MESSAGE,
        )

        const evidence = (
          towerView.bays.find(
            (bay) => bay.drive_id === driveIdOf(1),
          )?.alert?.evidence ?? []
        ).join(" ")

        expect(evidence).toContain(
          "MakeMKV also does not have this disc's decryption " +
            "key. MakeMKV's key has expired: refresh it first, " +
            "then update the key database, then press Reset bay",
        )
        expect(evidence.split("Reset bay").length - 1).toBe(
          1,
        )
      },
    )

    it.each([false, true])(
      "tells the owner about a missing key before the rip is sealed (expired key %s)",
      (hasKeyExpired) => {
        // Bay 1's MakeMKV has said MSG:3303 and its drive left,
        // and maybe that MakeMKV's key expired too, but the rip is
        // still settling: no outcome yet. The rip put the facts on
        // its disconnect entry the moment it knew them.
        const window = createDisconnectWindow()

        window.record({
          driveId: driveIdOf(1),
          usbPortPath: "6-3.1.2.1",
          atMs: 1_000_000,
          atMonoMs: 1_000_000,
          jobId: "job-1-1000000",
          hasKeyExpired,
          hasVolumeKeyUnknown: true,
        })
        window.record({
          driveId: driveIdOf(2),
          usbPortPath: "6-3.1.2.2",
          atMs: 1_000_000,
          atMonoMs: 1_000_000,
          jobId: "job-2-1000000",
        })

        // A settling rip's card: no outcome, so no lines yet.
        const settling = (bay: number) =>
          buildBay({
            bay,
            job: buildJob({
              id: `job-${String(bay)}-1000000`,
              driveId: driveIdOf(bay),
              state: "ripping",
              verdict: makeVerdict(
                "unknown",
                "suspected",
                [],
              ),
            }),
          })

        const towerView = view({
          bays: [settling(1), settling(2)],
          disconnectEvents: window.listEvents(),
        })
        const evidenceOf = (bay: number) =>
          (
            towerView.bays.find(
              (one) => one.drive_id === driveIdOf(bay),
            )?.alert?.evidence ?? []
          ).join(" ")

        expect(towerView.alerts).toHaveLength(1)
        expect(towerView.alerts[0].message).toBe(
          hasKeyExpired
            ? HUB_DISCONNECT_BOTH_KEYS_MESSAGE
            : HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE,
        )
        // Bay 1's card never tells it to skip the key database.
        expect(evidenceOf(1)).not.toContain("Reset bay")
        // Bay 2 can rip once MakeMKV's key is refreshed.
        expect(evidenceOf(2)).toBe(
          hasKeyExpired
            ? `${KEY_FIRST_RESET_INSTRUCTION}.`
            : "",
        )
      },
    )

    it("keeps the key first on a restored bay after a peer's key expired, with the gate shut", () => {
      // The daemon restarted: no live event. Bay 1's disc had no
      // key, and another drive of its event had reported MakeMKV's
      // key expired when the rip was sealed.
      const outcome = describeRipOutcome({
        result: {
          isSuccessful: false,
          failureReason: "volume_key_unknown",
          titlesSaved: null,
          readErrorCount: 0,
          hasDriveDisappeared: true,
          hasKeyExpired: false,
          hasPeerKeyExpired: true,
          hasVolumeKeyUnknown: true,
          warnings: [],
          termination: "exited",
          exitCode: 0,
          observations: createRipObservations(),
          kernelIoErrorCount: 0,
          progress: EMPTY_PROGRESS,
          destinationPath: null,
          incompletePath: null,
          hasCollision: false,
          wrongDriveDevPath: null,
          verificationFailure: null,
          stderr: "",
        },
        destinationPath: "/made-up",
      })
      const towerView = view({
        bays: [
          buildBay({
            bay: 1,
            job: buildJob({
              id: "job-1-1000000",
              driveId: driveIdOf(1),
              state: "failed",
              failureReason: "volume_key_unknown",
              hasVolumeKeyUnknown: true,
              verdict: makeVerdict("unknown", "suspected", [
                outcome.detail,
              ]),
            }),
          }),
        ],
      })

      const evidence = (
        towerView.bays[0]?.alert?.evidence ?? []
      ).join(" ")

      expect(evidence).toContain(
        "MakeMKV's key has expired: refresh it first, then " +
          "update the key database, then press Reset bay when " +
          "the drive is back",
      )
      expect(evidence.split("Reset bay").length - 1).toBe(1)
    })

    it("reads a missing key from the reason of an older record", () => {
      const towerView = view({
        bays: [
          keyUnknownBay({
            failureReason: "volume_key_unknown",
            gate: "shut",
            isFactSaved: false,
          }),
          failedBay(
            2,
            makeVerdict("unknown", "suspected", []),
          ),
        ],
        disconnectEvents: [event([1, 2])],
      })

      expect(towerView.alerts[0].message).toBe(
        HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE,
      )
    })

    it("tells no bay to reset every bay from saved verdicts after a restart", () => {
      // The daemon restarted, so the event is gone and only the
      // saved verdicts are left. Bay 1's disc had no key; bay 2
      // only lost its drive.
      const towerView = view({
        bays: [
          keyUnknownBay({
            failureReason: "volume_key_unknown",
            gate: "open",
          }),
          failedBay(2, hubVerdict),
        ],
      })

      for (const alert of towerView.alerts) {
        expect(alert.message).toBe(
          HUB_DISCONNECT_VERDICT_MESSAGE,
        )
        expect(alert.message).not.toContain("Reset bay")
      }

      expect(
        towerView.bays
          .find((bay) => bay.drive_id === driveIdOf(1))
          ?.alert?.evidence.join(" "),
      ).toContain(
        describeVolumeKeyUnknown({
          isDriveLost: true,
          isKeyExpired: false,
        }),
      )
    })

    it("keeps two separate events apart", () => {
      const towerView = view({
        bays: [
          failedBay(1, hubVerdict),
          failedBay(2, hubVerdict),
          failedBay(3, hubVerdict, 2_000_000),
          failedBay(4, hubVerdict, 2_000_000),
        ],
        disconnectEvents: [
          event([1, 2]),
          event([3, 4], 2_000_000),
        ],
      })

      expect(
        towerView.alerts.map((alert) => alert.id),
      ).toEqual([
        "disconnect:job-1-1000000",
        "disconnect:job-1-2000000",
      ])
    })

    it("keeps the event apart from a hub whose drives slowed down", () => {
      const collapsed = makeVerdict(
        "hub_fault",
        "suspected",
        ["2 drives under 6-3.1.2.4 collapsed together."],
      )
      const towerView = view({
        bays: [
          failedBay(1, hubVerdict),
          failedBay(2, hubVerdict),
          buildBay({
            bay: 5,
            job: buildJob({
              id: "job-5",
              verdict: collapsed,
            }),
          }),
          buildBay({
            bay: 6,
            job: buildJob({
              id: "job-6",
              verdict: collapsed,
            }),
          }),
        ],
        disconnectEvents: [event([1, 2])],
      })

      const ids = towerView.alerts.map((alert) => alert.id)

      expect(ids).toEqual([
        "disconnect:job-1-1000000",
        "verdict:hub_fault",
      ])
      expect(new Set(ids).size).toBe(ids.length)
    })

    it("still keeps a saved shared-disconnect verdict apart after a restart", () => {
      // A restart forgets the events. The saved verdicts are all
      // that is left, and their own message keeps them apart.
      const collapsed = makeVerdict(
        "hub_fault",
        "suspected",
        [],
      )
      const towerView = view({
        bays: [
          failedBay(1, hubVerdict),
          failedBay(2, hubVerdict),
          buildBay({
            bay: 5,
            job: buildJob({
              id: "job-5",
              verdict: collapsed,
            }),
          }),
        ],
      })

      expect(towerView.alerts).toHaveLength(2)
      expect(
        towerView.alerts.find(
          (alert) =>
            alert.message ===
            HUB_DISCONNECT_VERDICT_MESSAGE,
        )?.drive_ids,
      ).toHaveLength(2)
    })
  })

  it("keeps two discs with no decryption key on their own cards", () => {
    // Two unrelated discs, the same verdict. Grouping them would
    // put one banner over both bays that says "this disc".
    const towerView = view({
      bays: [1, 2].map((bay) =>
        buildBay({
          bay,
          job: buildJob({
            id: `job-key-${String(bay)}`,
            verdict: makeVerdict(
              "volume_key_unknown",
              "confirmed",
              [],
            ),
          }),
        }),
      ),
    })

    expect(towerView.alerts).toHaveLength(2)
    expect(
      towerView.alerts.map(
        (alert) => alert.drive_ids.length,
      ),
    ).toEqual([1, 1])
  })

  it("keeps a dirty disc and a scratched one apart", () => {
    const kinds: VerdictKind[] = [
      "disc_dirty",
      "disc_scratched",
    ]

    const towerView = view({
      bays: kinds.map((kind, index) =>
        buildBay({
          bay: index + 1,
          job: buildJob({
            id: `job-${kind}`,
            verdict: makeVerdict(kind, "confirmed", []),
          }),
        }),
      ),
    })

    expect(towerView.alerts).toHaveLength(2)
    // Opposite advice — cleaning a scratch never helps.
    expect(towerView.alerts[0].action).toBe("clean_disc")
    expect(towerView.alerts[1].action).toBe("replace_disc")
  })

  it("upgrades a grouped alert when any bay confirms", () => {
    const confidences: VerdictConfidence[] = [
      "suspected",
      "confirmed",
    ]

    const towerView = view({
      bays: confidences.map((confidence, index) =>
        buildBay({
          bay: index + 1,
          job: buildJob({
            id: `job-${confidence}`,
            verdict: makeVerdict(
              "disc_dirty",
              confidence,
              [],
            ),
          }),
        }),
      ),
    })

    expect(towerView.alerts).toHaveLength(1)
    expect(towerView.alerts[0].confidence).toBe("confirmed")
    expect(towerView.alerts[0].is_announceable).toBe(true)
  })

  it("surfaces a rising ETA rather than hiding it", () => {
    const bay = view({
      bays: [
        buildBay({
          bay: 3,
          job: buildJob({
            progress: {
              ...EMPTY_PROGRESS,
              totalFraction: 0.11,
              etaSeconds: 5_400,
              etaTrend: "rising",
            },
          }),
        }),
      ],
    }).bays[0]

    // C6: the same d(progress)/dt collapse the health engine
    // watches, visible before the rip fails.
    expect(bay.state.eta_trend).toBe("rising")
    expect(bay.state.verdict).toBe("ok")
  })

  it("offers the clear control on a quarantined drive", () => {
    const bay = view({
      bays: [buildBay({ bay: 5, isQuarantined: true })],
    }).bays[0]

    expect(bay.is_quarantined).toBe(true)
    expect(bay.quarantine_reason).not.toBeNull()
    // Quarantine is never self-healing; a human clears it.
    expect(bay.actions).toEqual(["clear_quarantine"])
  })

  it("offers a reset for a present terminal bay", () => {
    const bay = view({
      bays: [
        buildBay({
          bay: 7,
          disc: heldDiscFacts({
            outcome: {
              kind: "failed",
              failureReason: "stall_timeout",
              detail: "stall_timeout",
            },
          }),
        }),
      ],
    }).bays[0]

    expect(bay.actions).toContain("reset_bay")
  })

  it("offers keep-trying only while a bay is in trouble", () => {
    const troubled = view({
      bays: [
        buildBay({
          bay: 2,
          job: buildJob({
            verdict: makeVerdict(
              "disc_marginal_slow",
              "suspected",
              [],
            ),
          }),
        }),
      ],
    }).bays[0]

    const healthy = view({
      bays: [buildBay({ bay: 2, job: buildJob() })],
    }).bays[0]

    // D4: "keep trying" is an answer to a bad verdict, so it
    // must not clutter a bay that is simply working.
    expect(troubled.actions).toContain("keep_trying")
    expect(troubled.actions).not.toContain("give_up")
    expect(healthy.actions).toEqual(["cancel"])
    for (const kind of ["unknown", "hub_fault"] as const) {
      const bay = view({
        bays: [
          buildBay({
            bay: 2,
            job: buildJob({
              verdict: makeVerdict(kind, "suspected", []),
            }),
          }),
        ],
      }).bays[0]
      expect(bay.actions).toEqual(["cancel"])
    }
  })

  it("offers keep-trying when the stall watchdog flags a rip", () => {
    const stalledBay = (input: {
      stall: BaySnapshot["stall"]
      job?: Partial<Job>
    }) =>
      view({
        bays: [
          {
            ...buildBay({
              bay: 4,
              job: buildJob({
                state: "stalled",
                ...input.job,
              }),
            }),
            stall: input.stall,
          },
        ],
      }).bays[0]
    const hung = {
      kind: "hung" as const,
      isAbandoning: false,
      reason:
        "Still running but no forward progress for 180s.",
    }

    // The verdict stays `unknown` for the whole rip, so the
    // watchdog's flag is the only known problem a live rip has.
    expect(
      stalledBay({
        stall: hung,
        job: {
          verdict: makeVerdict("unknown", "suspected", []),
        },
      }).actions,
    ).toEqual(["keep_trying", "cancel"])
    // Spent once pressed.
    expect(
      stalledBay({
        stall: hung,
        job: { isKeepTryingRequested: true },
      }).actions,
    ).toEqual(["cancel"])
    // A rip the watchdog is already stopping, a drive that has
    // stopped answering, and a verdict that says continuing is
    // pointless get no Keep trying.
    for (const stall of [
      { ...hung, isAbandoning: true },
      { ...hung, kind: "silent" as const },
    ]) {
      expect(stalledBay({ stall }).actions).toEqual([
        "cancel",
      ])
    }
    expect(
      stalledBay({
        stall: hung,
        job: {
          verdict: makeVerdict(
            "hub_fault",
            "confirmed",
            [],
          ),
        },
      }).actions,
    ).toEqual(["cancel"])
    // A `stalled` state with no watchdog reading behind it.
    expect(stalledBay({ stall: null }).actions).toEqual([
      "cancel",
    ])
  })

  it("labels a fixture response as fake", () => {
    const towerView = buildTowerView({
      snapshot: createTowerSnapshot(),
      nowMs: NOW_MS,
      isFake: true,
      fixture: "empty",
      topicConfig: DEFAULT_TOPIC_CONFIG,
    })

    expect(towerView.is_fake).toBe(true)
    expect(towerView.fixture).toBe("empty")
  })
})

describe("the USB-flap banner", () => {
  it("is null while the bus is steady", () => {
    const towerView = buildTowerView({
      snapshot: createTowerSnapshot(),
      nowMs: NOW_MS,
      topicConfig: DEFAULT_TOPIC_CONFIG,
    })

    expect(towerView.usb_alert).toBeNull()
  })

  it("raises a hub-fault banner naming the flapping bays", () => {
    const towerView = buildTowerView({
      snapshot: createTowerSnapshot({
        bays: [
          createBaySnapshot({
            driveId: "2-2.3",
            label: "07 - Pioneer BDR-211M",
            bay: 7,
          }),
        ],
        usbStability: {
          isUnstable: true,
          flappingDriveIds: ["2-2.3"],
          transitionCount: 5,
        },
      }),
      nowMs: NOW_MS,
      topicConfig: DEFAULT_TOPIC_CONFIG,
    })

    // The red hardware tone and the "check the hub/cable" action,
    // reused from `hub_fault` — but with a flap-specific message.
    expect(towerView.usb_alert?.verdict).toBe("hub_fault")
    expect(towerView.usb_alert?.action).toBe("check_hub")
    expect(towerView.usb_alert?.drive_ids).toEqual([
      "2-2.3",
    ])
    expect(towerView.usb_alert?.labels).toEqual([
      "07 - Pioneer BDR-211M",
    ])
    expect(towerView.usb_alert?.message).toContain(
      "keeps dropping and reconnecting",
    )
    // A banner, not a voice announcement.
    expect(towerView.usb_alert?.is_announceable).toBe(false)
  })

  it("stays out of the per-bay alerts list", () => {
    // The flap is what HOLDS bays, so folding it into `alerts` —
    // which the dashboard filters to non-held bays — would let its
    // own symptom hide it. It lives in `usb_alert` alone.
    const towerView = buildTowerView({
      snapshot: createTowerSnapshot({
        usbStability: {
          isUnstable: true,
          flappingDriveIds: ["2-2.3"],
          transitionCount: 5,
        },
      }),
      nowMs: NOW_MS,
      topicConfig: DEFAULT_TOPIC_CONFIG,
    })

    expect(towerView.alerts).toEqual([])
    expect(towerView.usb_alert).not.toBeNull()
  })
})
