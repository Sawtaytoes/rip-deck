import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  EMPTY_TRAY_SECTORS,
  inferDiscType,
} from "@rip-deck/contracts"
import { describe, expect, it, vi } from "vitest"
import {
  type DriveRegistry,
  loadDriveRegistry,
} from "../drives/registry.ts"
import type { ProbedDrive } from "../drives/sysfs.ts"
import {
  BAY_LEDGER_VERSION,
  type BayLedger,
  parseBayLedger,
} from "./bayLedger.ts"
import type { CyanripCommand } from "./cyanripCommand.ts"
import type { DdrescueCommand } from "./ddrescueCommand.ts"
import { createGovernor } from "./governor.ts"
import type { MakemkvCommand } from "./ripCommand.ts"
import type { TrayResult } from "./tray.ts"
import {
  applyBayDecision,
  applyBayOutcome,
  applyRipStarted,
  type BayDecision,
  type BayObservation,
  type BayOutcome,
  type BayRipInput,
  type BayState,
  buildBayCyanripInvocation,
  createBayState,
  decideBayAction,
  startWatcher,
  WATCHER_TUNING,
  type WatcherConfig,
  type WatcherDeps,
} from "./watcher.ts"

/**
 * The watcher.
 *
 * ⚠️ **Read this before trusting a green run.** These tests prove
 * the STATE MACHINE and the LOOP: that a finished disc is never
 * picked up again, that nothing here can eject, that one wedged
 * bay costs one bay, and that the cap is a cap. They prove
 * nothing at all about hardware. Nine concurrent rips have never
 * happened; no disc has ever been auto-detected by this code; the
 * cyanrip path has never met a CD. Every `runBayRip` below is a
 * fake that resolves when the test tells it to.
 *
 * The most important assertions in this file are the negative
 * ones. An auto-ripper's characteristic failure is not "it did
 * not rip" — it is "it ripped again, and again", which is the
 * flap-storm that killed valid rips in neighbouring bays wearing
 * different clothes.
 */

const SLOT_9 = "3-1.1.2.4.4.2"
const BLURAY_SECTORS = 66_000_000

/** The capture id a previous daemon left in the ledger. */
const LEDGER_JOB_UUID =
  "9c1e6a5d-2b8f-4e11-8d4a-3f2b1c8e0d4a"
const CD_SECTORS = 1_200_000

const probedDrive = (input: {
  driveId: string
  kernelName: string
  sizeSectors: number
}): ProbedDrive => ({
  address: {
    kernelName: input.kernelName,
    devPath: `/dev/${input.kernelName}`,
    scsiHost: 29,
    scsiAddress: "29:0:0:0",
  },
  identity: {
    usbPortPath: input.driveId,
    bridgeSerial: null,
    hubPath: input.driveId,
    hubChain: [],
    vendor: "PIONEER",
    model: "BD-RW BDR-211M",
    revision: "1.53",
    linkSpeed: 5_000,
  },
  media: {
    sizeSectors: input.sizeSectors,
    hasMedia: inferDiscType(input.sizeSectors) !== "none",
    capacityBytes: input.sizeSectors * 512,
    discType: inferDiscType(input.sizeSectors),
  },
})

const observation = (input: {
  isDrivePresent?: boolean
  hasMedia: boolean
  sizeSectors: number
}): BayObservation => ({
  isDrivePresent: input.isDrivePresent ?? true,
  hasMedia: input.hasMedia,
  sizeSectors: input.sizeSectors,
})

const discObservation = observation({
  hasMedia: true,
  sizeSectors: BLURAY_SECTORS,
})

const emptyObservation = observation({
  hasMedia: false,
  sizeSectors: EMPTY_TRAY_SECTORS,
})

/** Run one decide/apply round, the way the loop does. */
const step = (input: {
  bay: BayState
  observation: BayObservation
  isSlotAvailable?: boolean
  atMs?: number
}): { bay: BayState; decision: BayDecision } => {
  const decision = decideBayAction({
    bay: input.bay,
    observation: input.observation,
    isSlotAvailable: input.isSlotAvailable ?? true,
  })

  return {
    decision,
    bay: applyBayDecision({
      bay: input.bay,
      observation: input.observation,
      action: decision,
      atMs: input.atMs ?? 0,
      jobUuid: "job-uuid",
    }),
  }
}

/** An idle bay that has just been handed a disc and started. */
const ripping = (): BayState => {
  const started = step({
    bay: createBayState({ driveId: SLOT_9, atMs: 0 }),
    observation: discObservation,
  }).bay

  return applyRipStarted({ bay: started, atMs: 1 })
}

const finishedWith = (outcome: BayOutcome): BayState =>
  applyBayOutcome({ bay: ripping(), outcome, atMs: 2 })

describe("the per-bay state machine", () => {
  it("starts a rip when an armed bay gets a disc", () => {
    const { decision, bay } = step({
      bay: createBayState({ driveId: SLOT_9, atMs: 0 }),
      observation: discObservation,
    })

    expect(decision.action).toBe("start")
    expect(bay.phase).toBe("starting")
    expect(bay.startCount).toBe(1)
    expect(bay.sizeSectors).toBe(BLURAY_SECTORS)
    expect(bay.jobUuid).toBe("job-uuid")
  })

  it("holds an empty bay, forever, silently", () => {
    // Zero media is the normal state of eight bays while one rips
    // and of all nine while the tower is off (F3).
    const { decision, bay } = step({
      bay: createBayState({ driveId: SLOT_9, atMs: 0 }),
      observation: emptyObservation,
    })

    expect(decision.action).toBe("hold")
    expect(bay.phase).toBe("idle")
  })

  it("holds a bay that is already busy, disc or no disc", () => {
    for (const bay of [
      step({
        bay: createBayState({ driveId: SLOT_9, atMs: 0 }),
        observation: discObservation,
      }).bay,
      ripping(),
    ]) {
      expect(
        decideBayAction({
          bay,
          observation: discObservation,
          isSlotAvailable: true,
        }).action,
      ).toBe("hold")
    }
  })

  it("holds when the governor has no bay free", () => {
    const { decision, bay } = step({
      bay: createBayState({ driveId: SLOT_9, atMs: 0 }),
      observation: discObservation,
      isSlotAvailable: false,
    })

    expect(decision.action).toBe("hold")
    // Still armed: the disc is not rejected, it is queued by the
    // simple expedient of being asked about again next tick.
    expect(bay.phase).toBe("idle")
    expect(bay.startCount).toBe(0)
  })

  describe("never re-ripping the same disc", () => {
    // THE rule this file exists for. A poll loop that starts a rip
    // because the bay has media starts it again on the next tick.
    for (const outcome of [
      { kind: "completed", detail: "…" },
      { kind: "failed", detail: "…" },
      { kind: "needs_attention", detail: "…" },
    ] as const) {
      it(`holds a ${outcome.kind} disc that is still in the drive`, () => {
        let bay = finishedWith(outcome)
        expect(bay.phase).toBe("done")

        // Twenty polls, a hundred seconds of the disc sitting
        // there. Not one of them may start anything.
        for (let tick = 0; tick < 20; tick += 1) {
          const stepped = step({
            bay,
            observation: discObservation,
            atMs: tick * 5_000,
          })

          expect(stepped.decision.action).toBe("hold")
          bay = stepped.bay
        }

        expect(bay.phase).toBe("done")
        expect(bay.startCount).toBe(1)
      })
    }

    it("re-arms only after the tray is CONFIRMED empty", () => {
      let bay = finishedWith({
        kind: "completed",
        detail: "…",
      })

      // One empty reading is not evidence: the kernel reports the
      // same 1 GiB sentinel for an empty tray and an unreadable
      // one, and a disc being re-read mid-spin can produce it.
      const first = step({
        bay,
        observation: emptyObservation,
      })
      expect(first.decision.action).toBe("hold")
      expect(first.bay.phase).toBe("done")
      expect(first.bay.emptyObservationCount).toBe(1)

      const second = step({
        bay: first.bay,
        observation: emptyObservation,
      })
      expect(second.decision.action).toBe("rearm")
      bay = second.bay

      expect(bay.phase).toBe("idle")
      expect(bay.startCount).toBe(0)
      expect(bay.sizeSectors).toBeNull()
      expect(bay.outcome).toBeNull()
      // The capture id goes with the disc: `<uuid>.robot.log`
      // describes what was in the tray, and the tray is empty.
      expect(bay.jobUuid).toBeNull()

      // And only THEN does a new disc rip.
      expect(
        step({ bay, observation: discObservation }).decision
          .action,
      ).toBe("start")
    })

    it("does not treat a vanished drive as an ejected disc", () => {
      // USB re-enumeration is routine on this tower. If a drive
      // dropping off the bus counted as "the disc left", every
      // finished disc in the rack would be re-ripped the moment
      // the tower was power-cycled.
      let bay = finishedWith({
        kind: "completed",
        detail: "…",
      })

      for (let tick = 0; tick < 10; tick += 1) {
        const stepped = step({
          bay,
          observation: observation({
            isDrivePresent: false,
            hasMedia: false,
            sizeSectors: 0,
          }),
        })

        expect(stepped.decision.action).toBe("hold")
        bay = stepped.bay
      }

      expect(bay.phase).toBe("done")
      expect(bay.emptyObservationCount).toBe(0)

      // The drive comes back with the same disc still in it.
      expect(
        step({ bay, observation: discObservation }).decision
          .action,
      ).toBe("hold")
    })

    it("re-arms across a drive that flaps off the bus between empty reads", () => {
      // Regression — the 2026-07-27 12V-into-5V incident. A rip
      // failed while the tower's USB power was unstable, the
      // operator pulled the disc, and the bay stayed latched with
      // an empty tray. `emptyObservationCount` used to reset to 0
      // on any off-bus poll, so a drive flapping between two
      // confirmed-empty reads oscillated 1 → 0 → 1 → 0 and never
      // reached `rearmEmptyObservations`. An empty tray must clear
      // the verdict even when the drive cannot hold the bus.
      const bay = finishedWith({
        kind: "needs_attention",
        detail: "cyanrip exited null",
      })

      // First CONFIRMED-empty read: one is not evidence on its own.
      const first = step({
        bay,
        observation: emptyObservation,
      })
      expect(first.decision.action).toBe("hold")
      expect(first.bay.emptyObservationCount).toBe(1)

      // The drive drops off the bus — the exact poll that used to
      // zero the tally. It must HOLD it instead.
      const flap = step({
        bay: first.bay,
        observation: observation({
          isDrivePresent: false,
          hasMedia: false,
          sizeSectors: 0,
        }),
      })
      expect(flap.decision.action).toBe("hold")
      expect(flap.bay.emptyObservationCount).toBe(1)

      // Second CONFIRMED-empty read: NOW it re-arms to a fresh bay.
      const second = step({
        bay: flap.bay,
        observation: emptyObservation,
      })
      expect(second.decision.action).toBe("rearm")
      expect(second.bay.phase).toBe("idle")
      expect(second.bay.outcome).toBeNull()
    })

    it("keeps the capture id after the rip lands", () => {
      // It used to be cleared here, and that is what made an
      // adopted disc's card lose its log button: the ledger had
      // nothing to write down, so the restart restored no id and
      // `armView` refused to name a file from the placeholder.
      // The rip is over; `<uuid>.robot.log` is not.
      expect(
        finishedWith({ kind: "completed", detail: "…" })
          .jobUuid,
      ).toBe("job-uuid")
    })

    it("drops the capture id when the disc leaves", () => {
      // `no_media` is the disc going away before anything could
      // be done with it. Nothing about the last rip describes
      // this bay any more.
      expect(
        applyBayOutcome({
          bay: ripping(),
          outcome: { kind: "no_media", detail: "…" },
          atMs: 2,
        }).jobUuid,
      ).toBeNull()
    })

    it("does start when a different disc appears", () => {
      // A swap the poll loop happened not to catch mid-way. The
      // fingerprint is what notices.
      const bay = finishedWith({
        kind: "completed",
        detail: "…",
      })

      const stepped = step({
        bay,
        observation: observation({
          hasMedia: true,
          sizeSectors: CD_SECTORS,
        }),
      })

      expect(stepped.decision.action).toBe("start")
      expect(stepped.bay.startCount).toBe(2)
    })
  })

  describe("the flap backstop", () => {
    it("quarantines a bay whose disc keeps changing size", () => {
      // The one input the fingerprint latch cannot hold: a drive
      // reporting alternating sizes looks like a new disc every
      // time, forever. Bounded here rather than diagnosed.
      let bay = createBayState({ driveId: SLOT_9, atMs: 0 })
      const sizes = [BLURAY_SECTORS, CD_SECTORS]

      for (
        let attempt = 0;
        attempt < WATCHER_TUNING.maxStartsPerDisc;
        attempt += 1
      ) {
        const stepped = step({
          bay,
          observation: observation({
            hasMedia: true,
            sizeSectors: sizes[attempt % 2],
          }),
        })

        expect(stepped.decision.action).toBe("start")

        bay = applyBayOutcome({
          bay: applyRipStarted({
            bay: stepped.bay,
            atMs: attempt,
          }),
          outcome: { kind: "failed", detail: "…" },
          atMs: attempt,
        })
      }

      const stepped = step({
        bay,
        observation: observation({
          hasMedia: true,
          sizeSectors: sizes[1],
        }),
      })

      expect(stepped.decision.action).toBe("quarantine")
      expect(stepped.bay.phase).toBe("quarantined")
      expect(stepped.bay.outcome?.kind).toBe(
        "needs_attention",
      )
    })

    it("keeps counting starts across a no_media outcome", () => {
      // `no_media` re-arms the bay, so without the counter
      // surviving it a drive that produces it every time would
      // retry until someone noticed.
      let bay = createBayState({ driveId: SLOT_9, atMs: 0 })

      for (
        let attempt = 0;
        attempt < WATCHER_TUNING.maxStartsPerDisc;
        attempt += 1
      ) {
        const stepped = step({
          bay,
          observation: discObservation,
        })
        expect(stepped.decision.action).toBe("start")

        bay = applyBayOutcome({
          bay: stepped.bay,
          outcome: { kind: "no_media", detail: "…" },
          atMs: attempt,
        })

        expect(bay.phase).toBe("idle")
      }

      expect(
        step({ bay, observation: discObservation }).decision
          .action,
      ).toBe("quarantine")
    })

    it("leaves quarantine only when the disc is taken out", () => {
      let bay: BayState = {
        ...createBayState({ driveId: SLOT_9, atMs: 0 }),
        phase: "quarantined",
        startCount: WATCHER_TUNING.maxStartsPerDisc,
      }

      expect(
        step({ bay, observation: discObservation }).decision
          .action,
      ).toBe("hold")

      bay = step({ bay, observation: emptyObservation }).bay
      const rearmed = step({
        bay,
        observation: emptyObservation,
      })

      expect(rearmed.decision.action).toBe("rearm")
      expect(rearmed.bay.phase).toBe("idle")
      expect(rearmed.bay.startCount).toBe(0)
    })
  })

  it("has no decision that ejects, from any state", () => {
    // The hard constraint, asserted structurally rather than by
    // reading the code: whatever the bay and whatever the reading,
    // the machine can only ever start, re-arm, quarantine or hold.
    // There is no eject to reach.
    const phases = [
      "idle",
      "starting",
      "ripping",
      "done",
      "quarantined",
    ] as const

    const readings = [
      discObservation,
      emptyObservation,
      observation({
        hasMedia: true,
        sizeSectors: CD_SECTORS,
      }),
      observation({
        isDrivePresent: false,
        hasMedia: false,
        sizeSectors: 0,
      }),
      observation({ hasMedia: true, sizeSectors: 0 }),
    ]

    for (const phase of phases) {
      for (const reading of readings) {
        for (const startCount of [0, 3]) {
          for (const isSlotAvailable of [true, false]) {
            const decision = decideBayAction({
              bay: {
                ...createBayState({
                  driveId: SLOT_9,
                  atMs: 0,
                }),
                phase,
                startCount,
                emptyObservationCount: 5,
                sizeSectors: BLURAY_SECTORS,
              },
              observation: reading,
              isSlotAvailable,
            })

            expect([
              "start",
              "rearm",
              "quarantine",
              "hold",
            ]).toContain(decision.action)
          }
        }
      }
    }
  })
})

/* ------------------------------------------------------------ *
 * The loop.
 * ------------------------------------------------------------ */

const noopConfig: WatcherConfig = {
  destinationRoot: "/dev/null/dest",
  stateDir: "/dev/null/state",
  registryPath: "/dev/null/drives.json",
  makemkv: {
    command: "true",
    prefixArgs: [],
    wrapperArgs: null,
  } satisfies MakemkvCommand,
  cyanrip: {
    command: "true",
    prefixArgs: [],
    wrapperArgs: null,
  } satisfies CyanripCommand,
  ddrescue: {
    command: "true",
    prefixArgs: [],
    wrapperArgs: null,
  } satisfies DdrescueCommand,
  eject: { command: "true", prefixArgs: [] },
  isolation: null,
  ripCacheMb: 1024,
}

/**
 * Let the dispatched task's promise chain settle.
 *
 * `dispatch` runs the outcome through catch/then/finally, so a
 * couple of microtask turns are not enough to see the bay's phase
 * change. A macrotask is.
 */
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** A `runBayRip` whose every call is resolved by the test. */
const controllableRipper = (
  options: {
    /**
     * Report `onRipStarted`, moving the bay `starting` ->
     * `ripping` the way a real ripper does the instant its child
     * begins reading.
     *
     * Opt-in rather than the default only because the existing
     * suite pins the `starting` phase in six places; a rip on the
     * real tower is in `starting` for an instant at most. Turn it
     * on for anything that cares what a bay looks like AFTER it
     * has genuinely ripped.
     */
    reportsRipStarted?: boolean
  } = {},
) => {
  const started: BayRipInput[] = []
  const resolvers = new Map<
    string,
    (outcome: BayOutcome) => void
  >()

  const runBayRip = async (
    input: BayRipInput,
  ): Promise<BayOutcome> => {
    started.push(input)

    if (options.reportsRipStarted) input.onRipStarted?.()

    return await new Promise<BayOutcome>((resolve) => {
      resolvers.set(input.driveId, resolve)

      // A real ripper answers a cancel, so the fake has to as
      // well — otherwise `stop()` waits forever for it and the
      // test hangs rather than failing.
      input.signal.addEventListener("abort", () =>
        resolve({
          kind: "failed",
          detail: "cancelled_by_operator",
        }),
      )
    })
  }

  return {
    runBayRip,
    started,
    finish: (
      driveId: string,
      outcome: BayOutcome = {
        kind: "completed",
        detail: "/dest/Movie",
      },
    ) => {
      resolvers.get(driveId)?.(outcome)
      resolvers.delete(driveId)
    },
  }
}

const watcherDeps = (input: {
  probeDrives: () => Promise<ProbedDrive[]>
  runBayRip: WatcherDeps["runBayRip"]
  readLedger?: WatcherDeps["readLedger"]
  writeLedger?: WatcherDeps["writeLedger"]
  appendHistory?: WatcherDeps["appendHistory"]
  runTray?: WatcherDeps["runTray"]
  resetDrive?: WatcherDeps["resetDrive"]
}): WatcherDeps => ({
  probeDrives: input.probeDrives,
  loadRegistry: async () => ({
    towerRootPortPath: "",
    entries: [],
  }),
  runBayRip: input.runBayRip,
  // `hasPriorState: true` with no records is "rip-deck has run
  // before and nothing is recorded as finished", which is the
  // state every loop test below means. It is NOT the same as
  // the no-ledger case, which fails closed on a loaded disc —
  // that has its own tests in `bayLedger.test.ts` and below.
  readLedger:
    input.readLedger ??
    (async () => ({
      version: BAY_LEDGER_VERSION,
      records: [],
      trayCommands: [],
      hasPriorState: true,
    })),
  writeLedger: input.writeLedger ?? (async () => {}),
  appendHistory: input.appendHistory ?? (async () => {}),
  runTray:
    input.runTray ??
    (async () => ({
      isSuccessful: true,
      isCommandMissing: false,
      isTimedOut: false,
      exitCode: 0,
      detail: "opened",
    })),
  resetDrive: input.resetDrive,
  now: () => Date.now(),
})

const nineLoadedDrives = (): ProbedDrive[] =>
  Array.from({ length: 9 }, (_unused, index) =>
    probedDrive({
      driveId: `3-1.1.${index}`,
      kernelName: `sr${index}`,
      sizeSectors: BLURAY_SECTORS,
    }),
  )

const trayRegistry = (
  placements: { driveId: string; bay: number }[],
): DriveRegistry => ({
  towerRootPortPath: "3-1",
  entries: placements.map(({ driveId, bay }) => ({
    bay,
    name: `${bay.toString().padStart(2, "0")} - Test drive`,
    firmwareSerial: `TEST-${bay}`,
    trueModel: "Test drive",
    reportedModel: "Test drive",
    usbPortPath: driveId,
    bridgeSerial: "",
    isUhdCapable: true,
    readOffsetSamples: null,
  })),
})

describe("startWatcher", () => {
  it("starts nine rips for nine inserted discs", async () => {
    // The owner's request, in one assertion.
    const ripper = controllableRipper()
    const drives = nineLoadedDrives()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()

    expect(ripper.started).toHaveLength(9)
    expect(
      watcher
        .getBays()
        .every((bay) => bay.phase === "starting"),
    ).toBe(true)

    await watcher.stop()
  })

  it("honours a smaller cap and picks the rest up later", async () => {
    const ripper = controllableRipper()
    const drives = nineLoadedDrives()
    const governor = createGovernor({
      maxConcurrentRips: 3,
    })

    const watcher = startWatcher(
      { config: noopConfig, governor },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(3)

    // Polling again while the cap is full must not start a fourth.
    await watcher.tickNow()
    expect(ripper.started).toHaveLength(3)

    ripper.finish("3-1.1.0")
    await flush()

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(4)
    expect(governor.getActiveCount()).toBe(3)

    await watcher.stop()
  })

  it("never re-rips a bay that already finished", async () => {
    const ripper = controllableRipper()
    const drives = [
      probedDrive({
        driveId: SLOT_9,
        kernelName: "sr0",
        sizeSectors: BLURAY_SECTORS,
      }),
    ]

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    expect(watcher.getBays()[0].phase).toBe("done")

    // Forty polls with the finished disc still in the tray.
    for (let tick = 0; tick < 40; tick += 1) {
      await watcher.tickNow()
    }

    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  it("lets one wedged bay cost exactly one bay", async () => {
    // The architectural claim, tested: bay 0's rip never resolves.
    // The other eight must still start, and the poll loop must
    // still be answering.
    const ripper = controllableRipper()
    const drives = nineLoadedDrives()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(9)

    for (let index = 1; index < 9; index += 1) {
      ripper.finish(`3-1.1.${index}`)
    }
    await flush()

    const bays = watcher.getBays()
    expect(
      bays.filter((bay) => bay.phase === "done"),
    ).toHaveLength(8)
    expect(
      bays.filter((bay) => bay.phase === "starting"),
    ).toHaveLength(1)

    // And the loop still works.
    await watcher.tickNow()
    expect(ripper.started).toHaveLength(9)

    await watcher.stop()
  })

  it("abandons a probe that never answers, without wedging", async () => {
    // sysfs reads are not supposed to be able to hang. "Not
    // supposed to" is not a guarantee worth betting nine bays on.
    vi.useFakeTimers()

    try {
      const ripper = controllableRipper()
      const notes: string[] = []

      const watcher = startWatcher(
        {
          config: noopConfig,
          governor: createGovernor({
            maxConcurrentRips: 9,
          }),
          handlers: {
            onNote: (message) => notes.push(message),
          },
        },
        watcherDeps({
          probeDrives: () => new Promise(() => {}),
          runBayRip: ripper.runBayRip,
        }),
      )

      const tick = watcher.tickNow()
      await vi.advanceTimersByTimeAsync(
        WATCHER_TUNING.probeTimeoutMs + 1,
      )
      await tick

      expect(
        notes.some((note) =>
          note.includes("did not answer"),
        ),
      ).toBe(true)
      expect(ripper.started).toHaveLength(0)

      // A second tick must not queue a second probe behind the
      // first — that is how a wedge becomes a pile of handles.
      const second = watcher.tickNow()
      await vi.advanceTimersByTimeAsync(
        WATCHER_TUNING.probeTimeoutMs + 1,
      )
      await second

      await watcher.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it("treats an empty bus as normal, not as a fault", async () => {
    // F3: the tower is powered independently of this service.
    const notes: string[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        handlers: { onNote: (note) => notes.push(note) },
      },
      watcherDeps({
        probeDrives: async () => [],
        runBayRip: controllableRipper().runBayRip,
      }),
    )

    await watcher.tickNow()
    await watcher.tickNow()

    expect(notes).toEqual([
      expect.stringContaining("valid state"),
    ])

    await watcher.stop()
  })

  it("turns a thrown pipeline into an outcome, not a crash", async () => {
    // This promise is created inside a timer callback. A rejection
    // there takes down all nine bays and the API with them.
    const governor = createGovernor({
      maxConcurrentRips: 9,
    })
    const outcomes: BayOutcome[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor,
        handlers: {
          onBayOutcome: (event) =>
            outcomes.push(event.outcome),
        },
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: async () => {
          throw new Error("makemkvcon is not installed")
        },
      }),
    )

    await watcher.tickNow()
    await flush()

    expect(outcomes).toEqual([
      {
        kind: "failed",
        detail: "makemkvcon is not installed",
      },
    ])
    expect(governor.getActiveCount()).toBe(0)
    expect(watcher.getBays()[0].phase).toBe("done")

    await watcher.stop()
  })

  it("cancels running rips on stop rather than orphaning them", async () => {
    // E5 in its smallest form. `runRipJob` escalates the signal to
    // SIGKILL on its own; the watcher's job is to raise it.
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: async (input) => {
          return await new Promise<BayOutcome>(
            (resolve) => {
              input.signal.addEventListener("abort", () =>
                resolve({
                  kind: "failed",
                  detail: "cancelled_by_operator",
                }),
              )
            },
          )
        },
      }),
    )

    await watcher.tickNow()
    await watcher.stop()

    expect(watcher.getBays()[0].outcome?.detail).toBe(
      "cancelled_by_operator",
    )
  })

  it("keys bays on the port path, never on /dev/srN", async () => {
    // srN reshuffles on every USB re-enumeration. A bay's memory
    // of "already ripped" attached to a name that moves is worse
    // than no memory: it latches the wrong bay and re-rips the
    // right one.
    const ripper = controllableRipper()
    let kernelName = "sr0"

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName,
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    // The bus renumbers. Same physical drive, same disc.
    kernelName = "sr7"
    await watcher.tickNow()
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)
    expect(watcher.getBays()).toHaveLength(1)
    expect(watcher.getBays()[0].driveId).toBe(SLOT_9)

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * Startup adoption — bay memory across a restart.
 * ------------------------------------------------------------ */

describe("startWatcher bay memory", () => {
  it("does not re-rip a finished disc after a restart", async () => {
    // The regression the ledger exists for. Before it, a
    // restart with three finished discs still in their trays
    // re-ripped all three: a fresh bay is `idle`, so THE RULE
    // could not fire.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [
            {
              driveId: SLOT_9,
              phase: "done",
              sizeSectors: BLURAY_SECTORS,
              discName: "KITE - THEATRICAL CUT",
              discType: "bluray",
              destinationPath: "/dest/[BACKUP] KITE",
              jobUuid: LEDGER_JOB_UUID,
              outcome: {
                kind: "completed",
                detail: "/dest/[BACKUP] KITE",
              },
              isLoadedDismissed: false,
              updatedAtMs: 1,
            },
          ],
        }),
      }),
    )

    await watcher.tickNow()
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)
    expect(watcher.getBays()[0].phase).toBe("done")
    expect(watcher.getBays()[0].outcome?.kind).toBe(
      "completed",
    )
    // And it knows WHICH disc it is holding. Without these the
    // dashboard falls back to the bay's own label, which is how
    // three Kite discs came back as "07 - Pioneer BDR-211M".
    expect(watcher.getBays()[0].discName).toBe(
      "KITE - THEATRICAL CUT",
    )
    expect(watcher.getBays()[0].destinationPath).toBe(
      "/dest/[BACKUP] KITE",
    )
    // And what it is and where its log is. The type routes the
    // poster lookup; the capture id is what keeps the held
    // card's log button — `armView` mints no filename from
    // `towerFeed`'s `<driveId>@<ms>` placeholder.
    expect(watcher.getBays()[0].discType).toBe("bluray")
    expect(watcher.getBays()[0].jobUuid).toBe(
      LEDGER_JOB_UUID,
    )

    await watcher.stop()
  })

  it("writes down what the disc was and which rip read it", async () => {
    // The write side of the same two fields. `onIdentified`
    // already fires minutes before the outcome, so both are in
    // hand with no extra device access — and if they do not
    // reach the ledger here, the restart above has nothing to
    // restore.
    const ripper = controllableRipper()
    const written: BayLedger[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: CD_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        writeLedger: async ({ ledger }) => {
          written.push(ledger)
        },
      }),
    )

    await watcher.tickNow()

    const jobUuid = ripper.started[0].jobUuid

    ripper.started[0].onIdentified?.({
      title: "BEETHOVEN - SYMPHONY NO 9",
      discType: "cd",
    })

    ripper.finish(SLOT_9)
    await flush()

    const [record] = written[written.length - 1].records

    expect(record.discType).toBe("cd")
    expect(record.jobUuid).toBe(jobUuid)

    await watcher.stop()
  })

  it("holds a loaded disc when it has no memory at all", async () => {
    // No ledger on disk: rip-deck cannot tell a fresh tower from
    // three finished discs left in their trays. Fail closed.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => nineLoadedDrives(),
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: false,
          records: [],
          trayCommands: [],
        }),
      }),
    )

    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)
    expect(
      watcher
        .getBays()
        .every((bay) => bay.phase === "done"),
    ).toBe(true)

    await watcher.stop()
  })

  it("writes the latched bays down when a rip finishes", async () => {
    const ripper = controllableRipper()
    const written: unknown[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        writeLedger: async (params) => {
          written.push(params.ledger)
        },
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    // Two writes, and both earn their place. The first is the
    // empty ledger the first tick lays down — that is what
    // gives the NEXT restart `hasPriorState`, so the fail-closed
    // hold on a loaded disc happens once per state directory
    // and not forever. The second is the outcome, written
    // immediately rather than at the next tick: a rip that
    // finishes and is SIGKILLed five seconds later must not
    // come back as a disc nobody remembers ripping.
    expect(written).toHaveLength(2)
    expect(written[0]).toMatchObject({ records: [] })
    expect(written[1]).toMatchObject({
      records: [
        {
          driveId: SLOT_9,
          phase: "done",
          sizeSectors: BLURAY_SECTORS,
        },
      ],
    })

    await watcher.stop()
  })

  it("remembers what the disc was and where it went", async () => {
    // The rip is the only thing that ever knows either: the
    // name comes off `identifyDisc` minutes before the outcome,
    // and the destination is decided by the ripper at publish
    // time (a collision renames it). Both have to land on the
    // bay and then on the disk, or the next restart holds a
    // disc it cannot name — which is the state the dashboard
    // was in.
    const ripper = controllableRipper()
    const written: { records: unknown[] }[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        writeLedger: async (params) => {
          written.push(params.ledger)
        },
      }),
    )

    await watcher.tickNow()

    const rip = ripper.started[0]

    rip.onIdentified?.({
      title: "KITE - BONUS DISC",
      discType: "bluray",
    })

    // Known before the outcome is, exactly as a real rip has
    // it — and readable while the rip is still running.
    expect(watcher.getBays()[0].discName).toBe(
      "KITE - BONUS DISC",
    )

    rip.onDestination?.("/dest/[BACKUP] KITE - BONUS DISC")
    ripper.finish(SLOT_9)
    await flush()

    expect(watcher.getBays()[0]).toMatchObject({
      discName: "KITE - BONUS DISC",
      destinationPath: "/dest/[BACKUP] KITE - BONUS DISC",
    })

    expect(written[written.length - 1]).toMatchObject({
      records: [
        {
          driveId: SLOT_9,
          discName: "KITE - BONUS DISC",
          destinationPath:
            "/dest/[BACKUP] KITE - BONUS DISC",
        },
      ],
    })

    await watcher.stop()
  })

  it("does not label a new disc with the last one's name", async () => {
    // The tray was emptied and reloaded, so `applyBayDecision`
    // starts a fresh rip. Carrying the previous disc's name and
    // folder into it would put the wrong title on the card for
    // as long as identify takes — and, if that rip failed
    // before identify, forever.
    const ripper = controllableRipper()
    // A genuinely DIFFERENT disc has a different size — and it must,
    // for this test to mean what it says. A disc that reappears at
    // the SAME sector count as the one just finished is held as that
    // same disc coming back (the power-cycle fail-closed rule), not
    // re-ripped, so modelling "a different disc" with the same size
    // would test the hold, not the fresh-rip this is about.
    let sizeSectors = BLURAY_SECTORS

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    ripper.started[0].onIdentified?.({
      title: "KITE - BONUS DISC",
      discType: "bluray",
    })
    ripper.started[0].onDestination?.("/dest/KITE")
    ripper.finish(SLOT_9)
    await flush()

    // Out it comes. The re-arm debounce wants more than one
    // empty reading before it believes the tray.
    sizeSectors = 0
    await watcher.tickNow()
    await watcher.tickNow()
    await watcher.tickNow()

    // And a different disc goes in — a different film, a different
    // size.
    sizeSectors = BLURAY_SECTORS - 4_000_000
    await watcher.tickNow()

    expect(watcher.getBays()[0].phase).toBe("starting")
    expect(watcher.getBays()[0].discName).toBeNull()
    expect(watcher.getBays()[0].destinationPath).toBeNull()

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * Loaded-discs memory — the "still in the tower" reminder,
 * rebuilt from the on-disk ledger so it survives a restart with
 * the tower off.
 * ------------------------------------------------------------ */

describe("startWatcher loaded-discs memory", () => {
  const kiteRecord = {
    driveId: SLOT_9,
    phase: "done" as const,
    sizeSectors: BLURAY_SECTORS,
    discName: "KITE - THEATRICAL CUT",
    discType: "bluray" as const,
    destinationPath: "/dest/[BACKUP] KITE",
    jobUuid: LEDGER_JOB_UUID,
    outcome: {
      kind: "completed" as const,
      detail: "/dest/[BACKUP] KITE",
    },
    isLoadedDismissed: false,
    updatedAtMs: 1,
  }

  it("rebuilds the reminder from the ledger with the tower off, and never re-rips it", async () => {
    // The gap this closes: a daemon restarted against a dark
    // tower probes, sees zero drives and builds no bays — so the
    // old fold answered "nothing loaded" even though the ledger
    // on disk knew about a finished disc still in bay 9.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        // Tower off: nothing on the bus at all.
        probeDrives: async () => [],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [kiteRecord],
        }),
      }),
    )

    await watcher.tickNow()

    const loaded = watcher.getLoadedDiscs()

    expect(loaded.count).toBe(1)
    expect(loaded.isTowerOn).toBe(false)
    // Readable ledger, so a genuine finding — not blind, and
    // therefore publishable rather than withheld.
    expect(loaded.isBlind).toBe(false)
    expect(loaded.discs[0].title).toBe(
      "KITE - THEATRICAL CUT",
    )

    // ⚠️ The safety half: the phantom is display-only. No bay was
    // built for a drive that is not on the bus, so nothing could
    // start a rip.
    expect(watcher.getBays()).toHaveLength(0)
    expect(ripper.started).toHaveLength(0)

    await watcher.stop()
  })

  it("targeted removal preserves another disc and never starts a second rip", async () => {
    const ripper = controllableRipper()
    const written: BayLedger[] = []
    const otherRecord = {
      ...kiteRecord,
      driveId: "other-drive",
    }
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [kiteRecord, otherRecord],
        }),
        writeLedger: async ({ ledger }) => {
          written.push(ledger)
        },
      }),
    )
    await watcher.tickNow()
    expect(watcher.getLoadedDiscs().count).toBe(2)
    const report = await watcher.runTrayCommand({
      request: {
        kind: "clear_loaded",
        target: { driveId: SLOT_9 },
      },
    })
    expect(report.message).toContain("marked as taken out")
    expect(watcher.getLoadedDiscs().count).toBe(1)
    await watcher.tickNow()
    expect(ripper.started).toHaveLength(0)
    expect(watcher.getBays()[0]?.phase).toBe("done")
    expect(
      written
        .at(-1)
        ?.records.some(
          (record) =>
            record.driveId === "other-drive" &&
            !record.isLoadedDismissed,
        ),
    ).toBe(true)
    const unknown = await watcher.runTrayCommand({
      request: {
        kind: "clear_loaded",
        target: { driveId: "missing-drive" },
      },
    })
    expect(unknown.counts.failed).toBe(1)
    expect(watcher.getLoadedDiscs().count).toBe(1)
    await watcher.stop()
  })

  it("refuses targeted removal while the bay starts or runs a rip", async () => {
    const ripper = controllableRipper({
      reportsRipStarted: true,
    })
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )
    await watcher.tickNow()
    const report = await watcher.runTrayCommand({
      request: {
        kind: "clear_loaded",
        target: { driveId: SLOT_9 },
      },
    })
    expect(report.counts.refused).toBe(1)
    expect(watcher.getBays()[0]?.isLoadedDismissed).toBe(
      false,
    )
    await watcher.stop()
  })

  it("clear_loaded forgets the reminder, persists the clear, and reports the count", async () => {
    const ripper = controllableRipper()
    const written: BayLedger[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [kiteRecord],
        }),
        writeLedger: async ({ ledger }) => {
          written.push(ledger)
        },
      }),
    )

    await watcher.tickNow()
    expect(watcher.getLoadedDiscs().count).toBe(1)

    const report = await watcher.runTrayCommand({
      request: { kind: "clear_loaded" },
    })

    expect(report.is_accepted).toBe(true)
    expect(report.command).toBe("clear_loaded")
    expect(report.message).toContain("1 disc")

    // Forgotten: the phantom is gone, and the answer is a real
    // all-clear (readable, not blind) that a publish can clear the
    // retained reminder with.
    const cleared = watcher.getLoadedDiscs()
    expect(cleared.count).toBe(0)
    expect(cleared.isBlind).toBe(false)

    // And it was written through, so a restart reads the same
    // all-clear rather than the record we just dropped.
    expect(
      written[written.length - 1]?.records,
    ).toHaveLength(0)

    await watcher.stop()
  })

  it("⚠️ clear_loaded clears a PRESENT bay whose drive still claims the disc", async () => {
    // The defect: with the tower ON — the normal case, since the
    // reminder itself says "Press Open trays" — every loaded disc
    // is a PRESENT one, and `clear_loaded` used to leave those
    // alone so as not to "claim a disc anyone can see is gone".
    // Nobody can see it. These drives keep reporting their disc
    // long after the tray opens, so the owner took the disc out,
    // pressed Mark as taken out repeatedly, and the banner never
    // moved.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        // On the bus, and still reporting the finished disc.
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [kiteRecord],
        }),
      }),
    )

    await watcher.tickNow()

    const before = watcher.getLoadedDiscs()

    expect(before.count).toBe(1)
    expect(before.isTowerOn).toBe(true)

    const report = await watcher.runTrayCommand({
      request: { kind: "clear_loaded" },
    })

    expect(report.is_accepted).toBe(true)
    expect(report.message).toContain("1 disc")
    expect(watcher.getLoadedDiscs().count).toBe(0)

    // ⚠️ The safety half, and the reason this is a flag rather
    // than a deleted bay: the disc may genuinely still be in
    // there. The bay stays latched and the next poll — which
    // still reads media — must not rip it.
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)
    expect(watcher.getBays()[0]?.phase).toBe("done")
    expect(watcher.getLoadedDiscs().count).toBe(0)

    await watcher.stop()
  })

  it("⚠️ a dismissed record is not resurrected as a phantom", async () => {
    // The gap a bay-only flag would leave. With the tower dark a
    // restarted daemon builds NO bays, so the LEDGER RECORD is
    // what speaks for the bay (`phantomLoadedBays`) — and
    // switching the rack off is the very next thing the owner does
    // after taking the discs out. Without the dismissal riding the
    // record, the reminder he just cleared comes straight back on
    // the next deploy.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        // Tower off, exactly as `clear_loaded`'s own ledger test:
        // no bay is built, so only the record can answer.
        probeDrives: async () => [],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [
            { ...kiteRecord, isLoadedDismissed: true },
          ],
        }),
      }),
    )

    await watcher.tickNow()

    expect(watcher.getLoadedDiscs().count).toBe(0)
    // ⚠️ And still a REAL all-clear rather than a blind one, so a
    // publish clears the retained reminder instead of withholding.
    expect(watcher.getLoadedDiscs().isBlind).toBe(false)

    await watcher.stop()
  })

  it("a new disc in a dismissed bay reminds again", async () => {
    // The dismissal is about ONE disc. It dies with that disc, or
    // it silences the reminder for every disc that follows.
    const ripper = controllableRipper({
      reportsRipStarted: true,
    })

    let sizeSectors: number | null = BLURAY_SECTORS

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () =>
          sizeSectors === null
            ? [
                probedDrive({
                  driveId: SLOT_9,
                  kernelName: "sr0",
                  sizeSectors: 0,
                }),
              ]
            : [
                probedDrive({
                  driveId: SLOT_9,
                  kernelName: "sr0",
                  sizeSectors,
                }),
              ],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [kiteRecord],
        }),
      }),
    )

    await watcher.tickNow()
    await watcher.runTrayCommand({
      request: { kind: "clear_loaded" },
    })
    expect(watcher.getLoadedDiscs().count).toBe(0)

    // The drive finally agrees: the tray reads empty, the bay
    // re-arms, and the dismissal goes with the disc it was about.
    sizeSectors = null
    await watcher.tickNow()
    await watcher.tickNow()
    await watcher.tickNow()

    // Re-armed, so the dismissal died with the disc rather than
    // outliving it — and the bay is ready to remind about the
    // next one.
    expect(watcher.getBays()[0]?.phase).toBe("idle")
    expect(watcher.getBays()[0]?.isLoadedDismissed).toBe(
      false,
    )

    await watcher.stop()
  })

  it("does not wipe the ledger while blind (tower off)", async () => {
    // ⚠️ The root-cause fix. A daemon restarted against a dark
    // tower builds NO bays, so a naive persist would write an
    // empty record set over the disk — erasing the memory of a
    // disc left in a powered-off tower, which the next daemon then
    // re-rips. The poll must leave the ledger alone when it can
    // see nothing.
    const ripper = controllableRipper()
    const written: BayLedger[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        // Tower off: no drive answers, so no bay is built.
        probeDrives: async () => [],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [kiteRecord],
        }),
        writeLedger: async ({ ledger }) => {
          written.push(ledger)
        },
      }),
    )

    await watcher.tickNow()
    await watcher.tickNow()

    // The empty-and-blind poll wrote nothing — the record on disk
    // survives untouched, and the in-memory reminder still has it.
    expect(
      written.some((l) => l.records.length === 0),
    ).toBe(false)
    expect(watcher.getLoadedDiscs().count).toBe(1)

    await watcher.stop()
  })

  it("does not wipe latched records while blind just because trayCommands remain", async () => {
    // Measured 2026-08-09 after THE PEOPLE VS LARRY FLYNT finished:
    // bays.json had `records: []` but a full set of close_bay
    // trayCommands. The old guard only skipped a blind write when
    // BOTH records AND trayCommands were empty, so tray memory
    // alone punched a hole and wiped finished-disc records.
    const ripper = controllableRipper()
    const written: BayLedger[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [],
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          // The standing tray-command section that used to defeat
          // the blind guard.
          trayCommands: [
            {
              driveId: SLOT_9,
              lastTrayCommand: "close_bay" as const,
              updatedAtMs: 1,
            },
          ],
          records: [kiteRecord],
        }),
        writeLedger: async ({ ledger }) => {
          written.push(ledger)
        },
      }),
    )

    await watcher.tickNow()
    await watcher.tickNow()

    expect(
      written.some((l) => l.records.length === 0),
    ).toBe(false)
    expect(watcher.getLoadedDiscs().count).toBe(1)

    await watcher.stop()
  })

  it("keeps a just-finished disc in the ledger when the tower then goes dark", async () => {
    // Live path: rip completes → tower powers off (user walks away
    // or auto power-off). The latched bay must stay in memory AND
    // on disk so discs_loaded and the next restart both know.
    const ripper = controllableRipper()
    const written: BayLedger[] = []
    let drives: ProbedDrive[] = [
      probedDrive({
        driveId: SLOT_9,
        kernelName: "sr0",
        sizeSectors: BLURAY_SECTORS,
      }),
    ]

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        writeLedger: async ({ ledger }) => {
          written.push(structuredClone(ledger))
        },
      }),
    )

    await watcher.tickNow()
    await flush()
    ripper.finish(SLOT_9)
    await flush()

    expect(watcher.getBays()[0]?.phase).toBe("done")
    expect(watcher.getLoadedDiscs().count).toBe(1)
    expect(written.some((l) => l.records.length > 0)).toBe(
      true,
    )

    // Bus goes dark — same shape as a powered-off tower.
    drives = []
    await watcher.tickNow()
    await watcher.tickNow()

    expect(watcher.getBays()[0]?.phase).toBe("done")
    expect(watcher.getLoadedDiscs().count).toBe(1)
    expect(watcher.getLoadedDiscs().isTowerOn).toBe(false)

    const firstRecordIdx = written.findIndex(
      (l) => l.records.length > 0,
    )
    expect(firstRecordIdx).toBeGreaterThanOrEqual(0)
    for (
      let i = firstRecordIdx + 1;
      i < written.length;
      i++
    ) {
      expect(written[i]?.records.length).toBeGreaterThan(0)
    }

    await watcher.stop()
  })

  it("does not drop a completion write that races a poll write", async () => {
    // Completion calls persistLedger while a slow poll write can
    // still be in flight. Dropping the newer payload left the disk
    // on the older empty set.
    const ripper = controllableRipper()
    const written: BayLedger[] = []
    // Boxed so the assignment inside writeLedger is not narrowed
    // to `never` by control-flow analysis when we call it later.
    const gate: { release: (() => void) | null } = {
      release: null,
    }

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        writeLedger: async ({ ledger }) => {
          // First write blocks until the test releases it, so the
          // completion's persist collides with an in-flight poll.
          if (written.length === 0) {
            await new Promise<void>((resolve) => {
              gate.release = resolve
            })
          }
          written.push(structuredClone(ledger))
        },
      }),
    )

    await watcher.tickNow()
    // Poll write is now in flight (blocked). Finish the rip so
    // completion queues a second persist.
    ripper.finish(SLOT_9)
    await flush()

    expect(gate.release).not.toBeNull()
    gate.release?.()
    await flush()
    await flush()

    expect(
      written.some((l) =>
        l.records.some(
          (r) => r.driveId === SLOT_9 && r.phase === "done",
        ),
      ),
    ).toBe(true)
    expect(watcher.getLoadedDiscs().count).toBe(1)

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * Cold power-on — a disc present when the tower comes on is
 * adopted (held / ledger-recognised), never blind-re-ripped,
 * because the drive enumerates a moment before its disc is
 * readable and the first sighting looks empty.
 * ------------------------------------------------------------ */

describe("startWatcher cold power-on", () => {
  const empty = () =>
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: 0,
    })
  const loaded = () =>
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: BLURAY_SECTORS,
    })

  it("holds a disc that appears after the empty first-sight — never re-rips it", async () => {
    // ⚠️ The Amber Harvest regression. Tower off, then on: the
    // drive enumerates EMPTY (spin-up), then the loaded disc
    // becomes readable a poll later. It must NOT be treated as a
    // fresh insert and ripped.
    const ripper = controllableRipper()
    let drives: ProbedDrive[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: false,
          trayCommands: [],
          records: [],
        }),
      }),
    )

    await watcher.tickNow() // tower off
    drives = [empty()] // powers on, disc not readable yet
    await watcher.tickNow()
    drives = [loaded()] // disc becomes readable
    await watcher.tickNow()
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)
    const bay = watcher.getBays()[0]
    expect(bay.phase).toBe("done")
    expect(bay.outcome?.kind).toBe("needs_attention")

    await watcher.stop()
  })

  it("recognises a finished disc across a cold power-on from its ledger record", async () => {
    const ripper = controllableRipper()
    let drives: ProbedDrive[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          trayCommands: [],
          records: [
            {
              driveId: SLOT_9,
              phase: "done",
              sizeSectors: BLURAY_SECTORS,
              discName: "KITE - THEATRICAL CUT",
              discType: "bluray",
              destinationPath: "/dest/[BACKUP] KITE",
              jobUuid: LEDGER_JOB_UUID,
              outcome: {
                kind: "completed",
                detail: "/dest/[BACKUP] KITE",
              },
              isLoadedDismissed: false,
              updatedAtMs: 1,
            },
          ],
        }),
      }),
    )

    await watcher.tickNow()
    drives = [empty()]
    await watcher.tickNow()
    drives = [loaded()]
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)
    const bay = watcher.getBays()[0]
    expect(bay.phase).toBe("done")
    expect(bay.outcome?.kind).toBe("completed")
    expect(bay.discName).toBe("KITE - THEATRICAL CUT")

    await watcher.stop()
  })

  it("rips a genuinely new disc loaded before power-on (the owner's decision)", async () => {
    // hasPriorState with no record for this disc: the "load the
    // tower, then power it on" case. A new disc still rips — held
    // is only for discs rip-deck already finished.
    const ripper = controllableRipper()
    let drives: ProbedDrive[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    drives = [empty()]
    await watcher.tickNow()
    drives = [loaded()]
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  it("still rips a disc that is present at the very first sighting", async () => {
    // Drive already spun up (daemon started after the tower was
    // on): the disc is readable at first sight, so the owner's
    // load-then-start decision rips it, unchanged.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [loaded()],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  it("rips a real insert once the tray has settled empty", async () => {
    // The normal path must survive: a drive that has been empty
    // long enough to settle rips the next disc inserted into it.
    const ripper = controllableRipper()
    let drives = [empty()]

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
      }),
    )

    // Settle: empty for more than `settleEmptyObservations` polls.
    await watcher.tickNow()
    await watcher.tickNow()
    await watcher.tickNow()
    await watcher.tickNow()
    expect(ripper.started).toHaveLength(0)

    // Now a genuine insert.
    drives = [loaded()]
    await watcher.tickNow()
    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * Tower power-cycle on a RUNNING daemon — the case the cold
 * power-on guard misses, because the daemon never restarts, the
 * in-memory ledger is a snapshot frozen before this disc was
 * ripped, and the ~10s spin-up re-arms the finished bay. The
 * disc that comes back must be held from the bay's OWN memory,
 * never re-ripped
 * ([decision](docs/decisions/2026-07-31-power-cycle-holds-a-finished-disc-from-bay-memory.md)).
 * ------------------------------------------------------------ */

describe("startWatcher tower power-cycle", () => {
  const empty = () =>
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: 0,
    })
  const loaded = (sectors: number = BLURAY_SECTORS) =>
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: sectors,
    })

  // The daemon read its ledger at boot and it was EMPTY — this
  // disc is ripped later, in-session. So nothing on disk can
  // recognise it across the power-cycle; only the bay's own
  // `lastFinished` can. This is the exact production condition
  // (Tin Roof finished during a 10-hour uptime).
  const emptyLedger = async () => ({
    version: BAY_LEDGER_VERSION,
    hasPriorState: true,
    trayCommands: [],
    records: [],
  })

  it("holds a disc it ripped THIS session across a power-cycle — never re-rips it", async () => {
    const ripper = controllableRipper()
    let drives: ProbedDrive[] = [loaded()]

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        readLedger: emptyLedger,
      }),
    )

    // Rip it to completion, as a running daemon would.
    await watcher.tickNow()
    expect(ripper.started).toHaveLength(1)
    ripper.finish(SLOT_9, {
      kind: "completed",
      detail: "/dest/[BACKUP] Tin Roof - Blu-ray",
    })
    await flush()
    expect(watcher.getBays()[0].phase).toBe("done")

    // Tower powers OFF — the drive drops off the bus.
    drives = []
    await watcher.tickNow()
    await watcher.tickNow()

    // Tower powers ON — the drive enumerates but its disc is not
    // readable yet. Six empty polls is well past both the re-arm
    // and the settle thresholds: the bug's whole cause.
    drives = [empty()]
    for (let tick = 0; tick < 6; tick += 1) {
      await watcher.tickNow()
    }

    // The disc finally reads. It must be recognised as the one
    // already backed up, and held — not re-ripped.
    drives = [loaded()]
    await watcher.tickNow()
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)
    const bay = watcher.getBays()[0]
    expect(bay.phase).toBe("done")
    expect(bay.outcome?.kind).toBe("completed")

    await watcher.stop()
  })

  it("still rips a genuinely different disc after the finished one is taken out", async () => {
    // The fail-closed hold must not swallow the normal path: eject
    // the finished disc, load a DIFFERENT one, and it rips.
    const ripper = controllableRipper()
    let drives: ProbedDrive[] = [loaded()]

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        readLedger: emptyLedger,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "completed",
      detail: "/dest/[BACKUP] Tin Roof - Blu-ray",
    })
    await flush()
    expect(watcher.getBays()[0].phase).toBe("done")

    // The operator takes the disc out — a genuine, settled empty.
    drives = [empty()]
    for (let tick = 0; tick < 6; tick += 1) {
      await watcher.tickNow()
    }
    expect(watcher.getBays()[0].phase).toBe("idle")

    // A different disc goes in. Different size → not the finished
    // one → it rips.
    drives = [loaded(CD_SECTORS)]
    await watcher.tickNow()
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(2)

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * Tray commands — the operator's button.
 * ------------------------------------------------------------ */

describe("startWatcher tray commands", () => {
  const trayRecorder = () => {
    const moved: {
      action: string
      devPath: string
    }[] = []

    return {
      moved,
      runTray: async (params: {
        action: "open" | "close"
        devPath: string
      }) => {
        moved.push({
          action: params.action,
          devPath: params.devPath,
        })

        return {
          isSuccessful: true,
          isCommandMissing: false,
          isTimedOut: false,
          exitCode: 0,
          detail:
            params.action === "open" ? "opened" : "closed",
        }
      },
    }
  }

  it("powers the tower on for Open trays when the tower is off", async () => {
    // Off = no drives on the bus (a valid state — the rack is
    // powered independently). The bulk Open publishes the power-on
    // request an HA automation acts on, and moves no tray this
    // press. Close on an off tower does NOT power it on.
    let powerOns = 0
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        publishTowerPowerOn: () => {
          powerOns += 1
        },
      },
      watcherDeps({
        probeDrives: async () => [],
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
      }),
    )

    const openReport = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(powerOns).toBe(1)
    expect(openReport.message).toContain("powering it on")
    expect(tray.moved).toEqual([])

    const closeReport = await watcher.runTrayCommand({
      request: { kind: "close_trays" },
    })

    expect(powerOns).toBe(1)
    expect(closeReport.counts.closed).toBe(0)

    await watcher.stop()
  })

  it("opens every safe tray on the first press", async () => {
    const ripper = controllableRipper()
    const tray = trayRecorder()
    const SLOT_8 = "3-1.1.2.4.4.3"

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
          probedDrive({
            driveId: SLOT_8,
            kernelName: "sr1",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    const first = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved).toEqual([
      { action: "open", devPath: "/dev/sr0" },
      { action: "open", devPath: "/dev/sr1" },
    ])
    expect(
      first.bays.find((b) => b.drive_id === SLOT_8)?.result,
    ).toBe("opened_not_ripped")

    const second = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved).toHaveLength(2)
    expect(
      second.bays.find((b) => b.drive_id === SLOT_8)
        ?.result,
    ).toBe("skipped_untouched")

    await watcher.stop()
  })

  it("opens every safe bay when a completed rip corrected stale drawer memory", async () => {
    // The regression, measured on the live tower 2026-08-20:
    // "Opened 9 drives" on the FIRST press, with a single finished
    // disc in the rack and eight empty bays.
    //
    // `lastTrayCommand` is the only drawer knowledge there is, and
    // it is written ONLY when rip-deck itself moves a tray - never
    // when the operator pushes one shut by hand, which is how a
    // disc gets loaded after pressing ▲. So a bay can carry
    // `open_bay` into a rip and out the far side of it.
    //
    // `open_trays` folds that field to ask "is every finished bay
    // already open?". Against the stale value it answered yes,
    // widened the scope to `"all"`, and opened every empty drawer
    // too. The tower proved the mechanism the other way round the
    // same night: with the same bay's memory reading `close_bay`,
    // the identical press opened bay 2 alone and skipped the
    // other eight.
    //
    // `applyRipStarted` now records `close_bay`, because a drive
    // cannot read a disc with its drawer hanging out.
    const ripper = controllableRipper({
      reportsRipStarted: true,
    })
    const tray = trayRecorder()
    const SLOT_8 = "3-1.1.2.4.4.3"

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
          probedDrive({
            driveId: SLOT_8,
            kernelName: "sr1",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
        // The drawer rip-deck last opened, remembered across the
        // disc going in. This is the state the live tower was in.
        readLedger: async () => ({
          version: BAY_LEDGER_VERSION,
          hasPriorState: true,
          records: [],
          trayCommands: [
            {
              driveId: SLOT_9,
              lastTrayCommand: "open_bay" as const,
              updatedAtMs: 1,
            },
          ],
        }),
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    tray.moved.length = 0

    const first = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved).toEqual([
      { action: "open", devPath: "/dev/sr0" },
      { action: "open", devPath: "/dev/sr1" },
    ])
    expect(
      first.bays.find((b) => b.drive_id === SLOT_8)?.result,
    ).toBe("opened_not_ripped")

    await watcher.stop()
  })

  it("⚠️ never opens a bay that is ripping", async () => {
    // The assertion this whole command surface is judged on.
    const ripper = controllableRipper()
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => nineLoadedDrives(),
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(9)

    const report = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved).toHaveLength(0)
    expect(report.counts.refused).toBe(9)
    expect(report.counts.opened).toBe(0)
    expect(report.message.startsWith("Refused")).toBe(true)

    await watcher.stop()
  })

  it("opens exactly the finished bays, and says which", async () => {
    const ripper = controllableRipper()
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: "3-1.1.0",
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
          probedDrive({
            driveId: "3-1.1.1",
            kernelName: "sr1",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()

    ripper.finish("3-1.1.0")
    await flush()

    const report = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
      requestId: "press-1",
    })

    expect(tray.moved).toEqual([
      { action: "open", devPath: "/dev/sr0" },
    ])
    expect(report.request_id).toBe("press-1")
    expect(report.counts.opened).toBe(1)
    expect(report.counts.refused).toBe(0)

    await watcher.stop()
  })

  it("opens every loaded bay when NOTHING is finished", async () => {
    // ⚠️ Tonight's tower, in one assertion (G5). Nine bays with
    // the owner's audio CDs in them, nothing ripped this
    // session: the selective rule answered
    // `skipped_not_finished` nine times and moved no drawer at
    // all, twice, while he stood at the rack. *"If there's no
    // pass-fail like right now, the button should open and
    // close all of them."*
    //
    // No tick first, on purpose: the poll loop has not adopted
    // these bays, so every one of them is unknown — which is
    // also the shortest way to say "nothing on this tower is
    // finished with".
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => nineLoadedDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
      }),
    )

    const report = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved).toHaveLength(9)
    expect(
      tray.moved.every((move) => move.action === "open"),
    ).toBe(true)
    expect(report.counts.refused).toBe(0)
    expect(report.message).toContain("Opened 9 drives")
    // The spoken line describes THIS command, not a rip
    // session that never happened.
    expect(report.message).not.toContain("never ripped")

    await watcher.stop()
  })

  it("opens bulk trays from the highest bay down, one at a time", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const opened: string[] = []
    const drives = Array.from(
      { length: 9 },
      (_unused, index) =>
        probedDrive({
          driveId: `drive-bay-${index + 1}`,
          kernelName: `sr${index}`,
          sizeSectors: EMPTY_TRAY_SECTORS,
        }),
    )

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => drives,
          runBayRip: async () => {
            throw new Error("no rip may start in this test")
          },
          runTray: async ({ action, devPath }) => {
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            opened.push(devPath)
            await Promise.resolve()
            inFlight -= 1

            return {
              isSuccessful: true,
              isCommandMissing: false,
              isTimedOut: false,
              exitCode: 0,
              detail:
                action === "open" ? "opened" : "closed",
            }
          },
        }),
        loadRegistry: async () =>
          trayRegistry(
            Array.from({ length: 9 }, (_unused, index) => ({
              driveId: `drive-bay-${index + 1}`,
              bay: index + 1,
            })),
          ),
      },
    )

    await watcher.tickNow()
    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(opened).toEqual([
      "/dev/sr8",
      "/dev/sr7",
      "/dev/sr6",
      "/dev/sr5",
      "/dev/sr4",
      "/dev/sr3",
      "/dev/sr2",
      "/dev/sr1",
      "/dev/sr0",
    ])
    expect(maxInFlight).toBe(1)
    await watcher.stop()
  })

  it("opens unknown bays after numbered bays in drive-id order", async () => {
    const tray = trayRecorder()
    const drives = [
      probedDrive({
        driveId: "unknown-z",
        kernelName: "sr8",
        sizeSectors: EMPTY_TRAY_SECTORS,
      }),
      probedDrive({
        driveId: "drive-bay-3",
        kernelName: "sr3",
        sizeSectors: EMPTY_TRAY_SECTORS,
      }),
      probedDrive({
        driveId: "unknown-a",
        kernelName: "sr7",
        sizeSectors: EMPTY_TRAY_SECTORS,
      }),
    ]

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => drives,
          runBayRip: async () => {
            throw new Error("no rip may start in this test")
          },
          runTray: tray.runTray,
        }),
        loadRegistry: async () =>
          trayRegistry([
            { driveId: "drive-bay-3", bay: 3 },
          ]),
      },
    )

    await watcher.tickNow()
    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved.map((move) => move.devPath)).toEqual([
      "/dev/sr3",
      "/dev/sr7",
      "/dev/sr8",
    ])

    await watcher.stop()
  })

  it("opens idle bays quietly, then reports active bays on another press", async () => {
    // The fallback's safety case. The cap is one, so bay 1 rips
    // and the other eight sit idle holding discs — nothing is
    // finished, so ▲ falls back to "open all". "All" still
    // excludes the bay holding 90 GB half-written.
    const ripper = controllableRipper()
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      watcherDeps({
        probeDrives: async () => nineLoadedDrives(),
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(1)

    const report = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(report.counts.refused).toBe(0)
    expect(tray.moved).toHaveLength(8)
    expect(
      tray.moved.some(
        (move) => move.devPath === "/dev/sr0",
      ),
    ).toBe(false)
    expect(report.message.startsWith("Refused")).toBe(false)

    const second = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(second.counts.refused).toBe(1)
    expect(tray.moved).toHaveLength(8)
    expect(second.message.startsWith("Refused")).toBe(true)

    await watcher.stop()
  })

  it("opens the empty bay too in 'all' scope", async () => {
    // ⚠️ Flipped by the 2026-07-30 redesign. Nothing here is
    // finished, so the fold resolves `openScope: "all"` — the
    // escalation opens EVERY non-ripping bay, empty ones included,
    // so a disc can be loaded into them. The old fallback skipped
    // an empty drawer; "open all" no longer does.
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: "3-1.1.0",
            kernelName: "sr0",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
          probedDrive({
            driveId: "3-1.1.1",
            kernelName: "sr1",
            sizeSectors: CD_SECTORS,
          }),
        ],
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
      }),
    )

    const report = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    // Both open — order is concurrent, so assert the set.
    expect(
      tray.moved.map((move) => move.devPath).sort(),
    ).toEqual(["/dev/sr0", "/dev/sr1"])
    expect(
      tray.moved.every((m) => m.action === "open"),
    ).toBe(true)
    // Neither disc was ripped, so both count as opened_not_ripped.
    expect(report.counts.opened_not_ripped).toBe(2)

    await watcher.stop()
  })

  it("skips a bay it never opened, on close", async () => {
    // ⚠️ Flipped by the 2026-07-30 redesign. Close trays now closes
    // only what `lastTrayCommand` says is open. The bay below holds
    // a disc and rip-deck has no memory of touching its drawer, so
    // it is left alone as `skipped_already_closed` — the old
    // close-all would have sent it a no-op close.
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: CD_SECTORS,
          }),
        ],
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
      }),
    )

    const report = await watcher.runTrayCommand({
      request: { kind: "close_trays" },
    })

    expect(tray.moved).toEqual([])
    expect(report.counts.closed).toBe(0)
    expect(report.bays[0].result).toBe(
      "skipped_already_closed",
    )

    await watcher.stop()
  })

  it("⚠️ closes the safe drawers on bulk close while another bay rips", async () => {
    const ripper = controllableRipper()
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: "3-1.1.0",
            kernelName: "sr0",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
          probedDrive({
            driveId: "3-1.1.1",
            kernelName: "sr1",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()

    // Open the idle bay while sr1 keeps ripping. This is the
    // exact state the live failure reached before Close Trays.
    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })
    expect(tray.moved).toEqual([
      { action: "open", devPath: "/dev/sr0" },
    ])
    tray.moved.length = 0

    const report = await watcher.runTrayCommand({
      request: { kind: "close_trays" },
    })

    // ⚠️ THE REGRESSION THE OWNER REPORTED FOUR TIMES. sr0's
    // drawer is open, sr1 is ripping, and the press must shut
    // sr0. Between 2026-08-29 and 2026-09-11 this asserted
    // `tray.moved` was EMPTY: one live rip anywhere on the tower
    // turned Close trays into a no-op, which is the state the
    // button is pressed in
    // ([decision](docs/decisions/2026-09-11-close-trays-closes-the-safe-bays-during-a-rip.md)).
    //
    // sr1's own motor is still never touched, and the moves are
    // still serial — that loop, not a tower-wide veto, is what
    // fixed the hub reset of 2026-08-29.
    expect(tray.moved).toEqual([
      { action: "close", devPath: "/dev/sr0" },
    ])
    expect(report.counts.closed).toBe(1)
    expect(report.counts.refused).toBe(0)
    expect(report.message).toBe(
      "Closed 1 drive: bay 3-1.1.0.",
    )
    expect(report.spoken_message).toBe("Closed 1 tray.")
    expect(
      report.bays.find(
        (entry) => entry.drive_id === "3-1.1.0",
      )?.result,
    ).toBe("closed")
    expect(
      report.bays.find(
        (entry) => entry.drive_id === "3-1.1.1",
      )?.result,
    ).toBe("skipped_untouched")

    await watcher.stop()
  })

  it("⚠️ never sends a close to the ripping drive's own motor", async () => {
    // The half of the old rule that survives, asserted on the
    // spawn recorder rather than on a result kind: whatever the
    // report says, `runTray` must not be called for sr1 while sr1
    // rips. `open_trays` above opened sr0 only, so this is the
    // press with the widest possible close set.
    const ripper = controllableRipper()
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: "3-1.1.0",
            kernelName: "sr0",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
          probedDrive({
            driveId: "3-1.1.1",
            kernelName: "sr1",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })
    tray.moved.length = 0

    await watcher.runTrayCommand({
      request: { kind: "close_trays" },
    })

    expect(
      tray.moved.some(
        (move) => move.devPath === "/dev/sr1",
      ),
    ).toBe(false)

    await watcher.stop()
  })

  it("resolves /dev/srN fresh, because it reshuffles", async () => {
    // A tray command resolved from a five-second-old probe can
    // open the wrong bay, and "the wrong bay" means one that
    // was ripping.
    const ripper = controllableRipper()
    const tray = trayRecorder()
    let kernelName = "sr0"

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName,
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    kernelName = "sr7"

    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(tray.moved).toEqual([
      { action: "open", devPath: "/dev/sr7" },
    ])

    await watcher.stop()
  })

  it("answers a single-bay command aimed at nothing", async () => {
    const ripper = controllableRipper()
    const tray = trayRecorder()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()

    const report = await watcher.runTrayCommand({
      request: { kind: "open_bay", target: { bay: 4 } },
    })

    expect(tray.moved).toHaveLength(0)
    expect(report.bays[0].result).toBe(
      "skipped_not_present",
    )

    await watcher.stop()
  })

  it("reports a failed eject rather than claiming success", async () => {
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: async () => ({
          isSuccessful: false,
          isCommandMissing: true,
          isTimedOut: false,
          exitCode: null,
          detail:
            "this rip-deck image has no `eject` binary, so no " +
            "tray could be moved.",
        }),
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    const report = await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(report.counts.opened).toBe(0)
    expect(report.counts.failed).toBe(1)
    expect(report.message).toContain("no `eject` binary")

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * The one thing the ⏏ toggle can honestly stand on.
 * ------------------------------------------------------------ */

/**
 * What rip-deck last did to a drawer, and what it did not do.
 *
 * ⚠️ Tray POSITION is unreadable — sysfs reports media, not the
 * door, and telling an open tray from a closed empty one needs a
 * `CDROM_DRIVE_STATUS` ioctl Node cannot issue. So the dashboard's
 * open/close toggle is an inference off this memory, and the two
 * assertions that matter are that it records a tray that MOVED and
 * only a tray that moved, and that it survives the restart the
 * next press comes after.
 */
describe("startWatcher tray memory", () => {
  const trayWatcher = (input: {
    probeDrives: () => Promise<ProbedDrive[]>
    runBayRip: WatcherDeps["runBayRip"]
    readLedger?: WatcherDeps["readLedger"]
    writeLedger?: WatcherDeps["writeLedger"]
  }) =>
    startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        ...input,
        runTray: async (params) => ({
          isSuccessful: true,
          isCommandMissing: false,
          isTimedOut: false,
          exitCode: 0,
          detail:
            params.action === "open" ? "opened" : "closed",
        }),
      }),
    )

  const loadedBay = async (): Promise<ProbedDrive[]> => [
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: BLURAY_SECTORS,
    }),
  ]

  it("remembers the bay it opened", async () => {
    const ripper = controllableRipper()
    const watcher = trayWatcher({
      probeDrives: loadedBay,
      runBayRip: ripper.runBayRip,
    })

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    expect(watcher.getBays()[0].lastTrayCommand).toBe(
      "open_bay",
    )

    await watcher.stop()
  })

  it("⚠️ does not move on a REFUSED command", async () => {
    // A refusal touched no drawer, so it is not news about one.
    // A toggle that flipped here would tell the owner his
    // ripping bay is open — and the press after that reads
    // `close_bay`, aimed at a drive mid-rip.
    const ripper = controllableRipper()
    const watcher = trayWatcher({
      probeDrives: loadedBay,
      runBayRip: ripper.runBayRip,
    })

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(1)

    const report = await watcher.runTrayCommand({
      request: {
        kind: "open_bay",
        target: { driveId: SLOT_9 },
      },
    })

    expect(report.counts.refused).toBe(1)
    expect(watcher.getBays()[0].lastTrayCommand).toBeNull()

    await watcher.stop()
  })

  it("does not move on a SKIPPED command either", async () => {
    // ▼ skips a bay rip-deck never opened (close-only-open):
    // nothing was sent, so there is nothing to remember. The
    // finished disc is still in the drive, and its drawer was
    // never touched, so Close leaves it `skipped_already_closed`.
    const ripper = controllableRipper()

    const watcher = trayWatcher({
      probeDrives: async () => [
        probedDrive({
          driveId: SLOT_9,
          kernelName: "sr0",
          sizeSectors: BLURAY_SECTORS,
        }),
      ],
      runBayRip: ripper.runBayRip,
    })

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    const report = await watcher.runTrayCommand({
      request: { kind: "close_trays" },
    })

    expect(report.bays[0].result).toBe(
      "skipped_already_closed",
    )
    expect(watcher.getBays()[0].lastTrayCommand).toBeNull()

    await watcher.stop()
  })

  it("keeps the memory when the disc is taken out", async () => {
    // The press this feature exists for comes AFTER the owner
    // takes the disc out of the drawer rip-deck opened — and
    // that removal re-arms the bay, which rebuilds every other
    // field from scratch. Dropping the tray memory there would
    // reset the toggle to "open" at the exact moment he reaches
    // for it to close.
    const ripper = controllableRipper()
    let sizeSectors = BLURAY_SECTORS

    const watcher = trayWatcher({
      probeDrives: async () => [
        probedDrive({
          driveId: SLOT_9,
          kernelName: "sr0",
          sizeSectors,
        }),
      ],
      runBayRip: ripper.runBayRip,
    })

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    await watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })

    // The disc is lifted out. Two empty readings re-arm the bay.
    sizeSectors = EMPTY_TRAY_SECTORS
    await watcher.tickNow()
    await watcher.tickNow()

    expect(watcher.getBays()[0].phase).toBe("idle")
    expect(watcher.getBays()[0].lastTrayCommand).toBe(
      "open_bay",
    )

    await watcher.stop()
  })

  it("survives a restart, through the ledger on disk", async () => {
    // Without this the toggle resets to "open" on every deploy,
    // which is the whole reason the memory is in the ledger and
    // not in the browser.
    const ripper = controllableRipper()
    let written = ""

    const first = trayWatcher({
      probeDrives: loadedBay,
      runBayRip: ripper.runBayRip,
      writeLedger: async ({ ledger }) => {
        // Through JSON, because that is the only form the next
        // daemon ever sees it in.
        written = JSON.stringify({
          version: ledger.version,
          records: ledger.records,
          trayCommands: ledger.trayCommands,
        })
      },
    })

    await first.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    await first.runTrayCommand({
      request: { kind: "open_trays" },
    })
    await first.stop()

    const restarted = trayWatcher({
      probeDrives: loadedBay,
      runBayRip: async () => {
        throw new Error(
          "a held disc must never start a rip",
        )
      },
      readLedger: async () => parseBayLedger(written),
    })

    await restarted.tickNow()

    const bay = restarted.getBays()[0]

    expect(bay.lastTrayCommand).toBe("open_bay")
    // And the rest of the record still holds the disc, which is
    // the behaviour this section may not regress.
    expect(bay.phase).toBe("done")

    await restarted.stop()
  })
})

/* ------------------------------------------------------------ *
 * What the poll saw, for readers that are not the state machine.
 * ------------------------------------------------------------ */

describe("startWatcher sightings", () => {
  const towerRegistry: DriveRegistry = {
    towerRootPortPath: "3-1.1",
    entries: [
      {
        bay: 2,
        // Prefixed, as `config/drives.json` writes it.
        name: "02 - LG WH14NS40",
        firmwareSerial: "EXAMPLE00001",
        trueModel: "LG WH14NS40",
        reportedModel: "BW-16D1HT",
        usbPortPath: "3-1.0",
        bridgeSerial: "",
        isUhdCapable: true,
        readOffsetSamples: null,
      },
    ],
  }

  it("says what the drive is, not what it claims", async () => {
    // The probe reports vendor ASUS / model BD-RW BDR-211M for
    // every fake drive here. Bays 2-4 really are LG drives
    // running OmniDrive firmware that reports them as ASUS, so
    // a self-reported model is the one fact on this tower that
    // is known to lie — the registry overrules it.
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => [
            probedDrive({
              driveId: "3-1.0",
              kernelName: "sr4",
              sizeSectors: 0,
            }),
          ],
          runBayRip: async () => ({
            kind: "completed",
            detail: "",
          }),
        }),
        loadRegistry: async () => towerRegistry,
      },
    )

    await watcher.tickNow()

    expect(watcher.getBaySightings()).toEqual([
      {
        driveId: "3-1.0",
        isDrivePresent: true,
        bay: 2,
        label: "02 - LG WH14NS40",
        devPath: "/dev/sr4",
        vendor: "LG",
        model: "WH14NS40",
        serial: "EXAMPLE00001",
      },
    ])

    await watcher.stop()
  })

  it("stops calling a bay present once it leaves the bus", async () => {
    // `isPresent` used to be hardcoded true in the API, so bays
    // lingered as present forever after the tower was switched
    // off — which the owner does independently of this service.
    let isPoweredOn = true

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () =>
          isPoweredOn
            ? [
                probedDrive({
                  driveId: "3-1.0",
                  kernelName: "sr4",
                  sizeSectors: 0,
                }),
              ]
            : [],
        runBayRip: async () => ({
          kind: "completed",
          detail: "",
        }),
      }),
    )

    await watcher.tickNow()
    isPoweredOn = false
    await watcher.tickNow()

    const [sighting] = watcher.getBaySightings()

    expect(sighting.isDrivePresent).toBe(false)
    // Still named — a bay that vanished is worth showing as
    // gone rather than dropping off the rack.
    expect(sighting.driveId).toBe("3-1.0")
    // But not addressed: `/dev/sr4` now belongs to whatever
    // inherits the name at the next re-enumeration.
    expect(sighting.devPath).toBeNull()

    await watcher.stop()
  })

  it("announces the tick only once every bay is decided", async () => {
    // The whole point of the signal. `onNote` fires at the TOP
    // of the tick, when the bay table still describes the
    // previous poll — which on the first tick is nothing at
    // all, and is why `/json` served three bays of nine.
    const seen: { note: number; tick: number } = {
      note: -1,
      tick: -1,
    }

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 0 }),
        handlers: {
          onNote: () => {
            seen.note = watcher.getBays().length
          },
          onTickComplete: () => {
            seen.tick = watcher.getBays().length
          },
        },
      },
      watcherDeps({
        probeDrives: async () => nineLoadedDrives(),
        runBayRip: async () => ({
          kind: "completed",
          detail: "",
        }),
      }),
    )

    await watcher.tickNow()

    expect(seen.note).toBe(0)
    expect(seen.tick).toBe(9)

    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * The drive read offset, from the file to the argv.
 * ------------------------------------------------------------ */

/**
 * The one chain this feature is.
 *
 * A drive's AccurateRip read offset is worth nothing until it
 * reaches cyanrip's `-s`, and every link between
 * `config/drives.json` and that flag is somewhere it can be
 * dropped silently. So this section walks the whole chain with
 * the REAL loader against a REAL file on disk — no stubbed
 * registry — and ends on the argv itself.
 *
 * ⚠️ **Types lining up is not the evidence.** This repo has
 * shipped five functions that were written, unit-tested and
 * called by nothing; the audit that found them is two days old.
 * A test asserting the field exists would have passed against
 * every one of them.
 *
 * The one link no test can cross is the spawn: `ripAudioCd` is
 * behind `waitForSettledMedia` and `detectDiscType`, which read
 * `/sys/block/srN` directly, so it needs the tower. That is why
 * `buildBayCyanripInvocation` is its own exported function —
 * `ripAudioCd` hands it the same `BayRipInput` this test does.
 */
describe("the drive read offset reaches cyanrip", () => {
  const OFFSET_DRIVE = "3-1.7"

  /**
   * A bay map on disk, in the shape `config/drives.json`
   * writes it — including the `$comment` keys, which are real
   * and which the loader must ignore rather than choke on.
   */
  const writeRegistryFile = async (
    readOffsetSamples: number | null,
  ): Promise<{
    path: string
    cleanup: () => Promise<void>
  }> => {
    const dir = await mkdtemp(
      join(tmpdir(), "rip-deck-offset-"),
    )
    const path = join(dir, "drives.json")

    await writeFile(
      path,
      JSON.stringify({
        $comment: [
          "Keyed on firmwareSerial, never on model.",
        ],
        towerRootPortPath: "3-1",
        drives: [
          {
            bay: 3,
            name: "03 - LG WH14NS40",
            // The serial is the key. Bays 2-4 are LG drives
            // whose OmniDrive firmware reports them as ASUS, so
            // an offset looked up from either model string
            // below would be the wrong drive's.
            firmwareSerial: "EXAMPLE00003",
            trueModel: "LG WH14NS40",
            reportedModel: "BW-16D1HT",
            usbPortPath: OFFSET_DRIVE,
            bridgeSerial: "123456789283",
            isUhdCapable: true,
            readOffsetSamples,
          },
        ],
      }),
    )

    return {
      path,
      cleanup: async () => {
        await rm(dir, { recursive: true, force: true })
      },
    }
  }

  /**
   * Dispatch one CD in that drive and hand back the bay input
   * the watcher built for it.
   */
  const dispatchedBayInput = async (
    readOffsetSamples: number | null,
  ): Promise<BayRipInput> => {
    const file = await writeRegistryFile(readOffsetSamples)
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: {
          ...noopConfig,
          registryPath: file.path,
        },
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => [
            probedDrive({
              driveId: OFFSET_DRIVE,
              kernelName: "sr7",
              sizeSectors: CD_SECTORS,
            }),
          ],
          runBayRip: ripper.runBayRip,
        }),
        // The REAL loader, reading the REAL file. A stub here
        // would prove only that the test can invent a number.
        loadRegistry: loadDriveRegistry,
      },
    )

    await watcher.tickNow()
    await watcher.stop()
    await file.cleanup()

    expect(ripper.started).toHaveLength(1)

    return ripper.started[0]
  }

  it("carries a measured offset onto the argv", async () => {
    const input = await dispatchedBayInput(-472)

    expect(input.readOffsetSamples).toBe(-472)

    const invocation = buildBayCyanripInvocation({
      cyanrip: noopConfig.cyanrip,
      incompletePath:
        "/media/Disc-Rips/.rip-deck-incomplete",
      rip: input,
    })

    // The assertion the whole feature exists for. Without `-s`
    // the rip is complete, audibly identical and sample-shifted
    // from the reference, so AccurateRip answers "not in
    // database" forever and it reads as a metadata bug.
    expect(invocation.args).toContain("-s")
    expect(
      invocation.args[invocation.args.indexOf("-s") + 1],
    ).toBe("-472")

    // And it is cyanrip's own device flag it lands beside, not
    // some other bay's.
    expect(invocation.args).toContain("/dev/sr7")
  })

  it("says nothing at all when no offset is measured", async () => {
    // The state all nine drives are in today. Absent must
    // behave exactly as before this feature existed: no flag,
    // no warning, no log line — the same way an absent
    // `RIP_DECK_MQTT_URL` is a supported state and not an error.
    const input = await dispatchedBayInput(null)

    expect(input.readOffsetSamples).toBeNull()

    expect(
      buildBayCyanripInvocation({
        cyanrip: noopConfig.cyanrip,
        incompletePath:
          "/media/Disc-Rips/.rip-deck-incomplete",
        rip: input,
      }).args,
    ).not.toContain("-s")
  })

  it("drops an implausible offset rather than passing it", async () => {
    // Fails toward omitting the flag. A rip with no offset is
    // the everyday state; a rip with a garbage one is silently
    // shifted, which is strictly worse than an unverified rip.
    const input = await dispatchedBayInput(9_999_999)

    expect(input.readOffsetSamples).toBeNull()

    expect(
      buildBayCyanripInvocation({
        cyanrip: noopConfig.cyanrip,
        incompletePath:
          "/media/Disc-Rips/.rip-deck-incomplete",
        rip: input,
      }).args,
    ).not.toContain("-s")
  })

  it("gives a drive the registry never heard of no offset", async () => {
    // An unknown drive and an unmeasured one collapse to the
    // same answer on purpose: both mean "no offset for this
    // drive", and guessing one from the model is the thing this
    // field exists to prevent.
    const file = await writeRegistryFile(-472)
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: { ...noopConfig, registryPath: file.path },
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => [
            probedDrive({
              driveId: "2-9.9.9",
              kernelName: "sr9",
              sizeSectors: CD_SECTORS,
            }),
          ],
          runBayRip: ripper.runBayRip,
        }),
        loadRegistry: loadDriveRegistry,
      },
    )

    await watcher.tickNow()
    await watcher.stop()
    await file.cleanup()

    expect(ripper.started[0].readOffsetSamples).toBeNull()
  })
})

describe("startWatcher reset_bay", () => {
  it("resets one terminal drive and clears its stale record", async () => {
    const ripper = controllableRipper()
    const resetDrive = vi.fn(async () => {})
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr7",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        resetDrive,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: "stall_timeout",
    })
    await flush()

    const result = await watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })

    expect(result?.ok).toBe(true)
    expect(resetDrive).toHaveBeenCalledWith({
      driveId: SLOT_9,
      kernelName: "sr7",
    })
    expect(watcher.getBays()[0].phase).toBe("idle")
    expect(watcher.getBays()[0].outcome).toBeNull()

    await watcher.stop()
  })

  it("refuses to reset an active rip", async () => {
    const ripper = controllableRipper()
    const resetDrive = vi.fn(async () => {})
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr7",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        resetDrive,
      }),
    )

    await watcher.tickNow()

    const result = await watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })

    expect(result?.ok).toBe(false)
    expect(resetDrive).not.toHaveBeenCalled()

    ripper.finish(SLOT_9)
    await watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * A tray child the kernel will not let die.
 * ------------------------------------------------------------ */

/**
 * The 2026-09-11 failure: a drive in SCSI error recovery held two
 * `eject` children in an uninterruptible wait, SIGKILL did
 * nothing, and the container could not stop.
 *
 * ⚠️ **What these prove and what they cannot.** They prove the
 * watcher's half: one stuck child costs one bay, never a second
 * child behind it, never a reset of a bay a rip owns, and `stop()`
 * returns. They cannot prove the kernel's half — that the reset
 * really ends the wait — because that needs a wedged drive.
 * `tray.test.ts` proves Node itself exits past an abandoned child.
 */
describe("startWatcher stuck tray child", () => {
  const SLOT_8 = "3-1.1.2.4.4.3"

  /**
   * A `runTray` whose child on one device never exits and ignores
   * SIGKILL. `letGo` is the drive leaving the bus.
   */
  const stuckTrayOn = (stuckDevPath: string) => {
    const moved: { action: string; devPath: string }[] = []
    let letGo = (): void => {}
    let exited = new Promise<void>((resolve) => {
      letGo = resolve
    })

    const runTray: WatcherDeps["runTray"] = async (
      params,
    ) => {
      moved.push({
        action: params.action,
        devPath: params.devPath,
      })

      if (params.devPath !== stuckDevPath) {
        return {
          isSuccessful: true,
          isCommandMissing: false,
          isTimedOut: false,
          exitCode: 0,
          detail:
            params.action === "open" ? "opened" : "closed",
        }
      }

      return {
        isSuccessful: false,
        isCommandMissing: false,
        isTimedOut: true,
        exitCode: null,
        detail:
          "the drive did not answer within 20000ms, so the " +
          "tray command was abandoned. The command is still " +
          "stuck inside the kernel",
        stuckChild: { exited },
      }
    }

    return {
      runTray,
      moved,
      /** The kernel lets the child go, and the next one is new. */
      letGo: () => {
        letGo()
        exited = new Promise<void>((resolve) => {
          letGo = resolve
        })
      },
    }
  }

  const twoDrives = (
    sizes: { slot9?: number; slot8?: number } = {},
  ): ProbedDrive[] => [
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: sizes.slot9 ?? EMPTY_TRAY_SECTORS,
    }),
    probedDrive({
      driveId: SLOT_8,
      kernelName: "sr1",
      sizeSectors: sizes.slot8 ?? EMPTY_TRAY_SECTORS,
    }),
  ]

  /** Real waits would cost a test seconds for no extra proof. */
  const quickStuckTray = {
    resetTimeoutMs: 200,
    exitGraceMs: 20,
    stopWaitMs: 200,
  }

  const openBay = (driveId: string) => ({
    request: {
      kind: "open_bay" as const,
      target: { driveId },
    },
  })

  it("costs one bay, resets that drive only, and still shuts down", async () => {
    const tray = stuckTrayOn("/dev/sr0")
    const resetDrive = vi.fn(async () => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
        resetDrive,
      }),
    )

    await watcher.tickNow()

    const stuck = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(stuck.counts.failed).toBe(1)
    expect(stuck.message).toContain("still stuck")
    // The exact drive, by its own USB id. Never a hub, never the
    // other bay.
    expect(resetDrive.mock.calls).toEqual([
      [{ driveId: SLOT_9, kernelName: "sr0" }],
    ])

    // A later command for ANOTHER slot is not held up by it.
    const other = await watcher.runTrayCommand(
      openBay(SLOT_8),
    )

    expect(other.counts.failed).toBe(0)
    expect(tray.moved).toContainEqual({
      action: "open",
      devPath: "/dev/sr1",
    })

    // The child never exits in this test. `stop()` returns
    // anyway, and tries the stuck drive once more on the way out.
    await watcher.stop()

    expect(resetDrive).toHaveBeenCalledTimes(2)
    expect(resetDrive).toHaveBeenLastCalledWith({
      driveId: SLOT_9,
      kernelName: "sr0",
    })
  })

  it("moves the tray again once the reset has freed the drive", async () => {
    const tray = stuckTrayOn("/dev/sr0")
    // The reset is what makes the drive leave the bus, and the
    // drive leaving the bus is what ends the child's wait.
    const resetDrive = vi.fn(async () => {
      tray.letGo()
    })

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
        resetDrive,
      }),
    )

    await watcher.tickNow()

    const first = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(first.message).toContain("which freed it")
    expect(resetDrive).toHaveBeenCalledTimes(1)

    // Nothing is stuck any more, so the next press reaches the
    // drive again instead of being answered with a reset.
    await watcher.runTrayCommand(openBay(SLOT_9))

    expect(
      tray.moved.filter(
        (move) => move.devPath === "/dev/sr0",
      ),
    ).toHaveLength(2)

    // And shutdown has nothing left to free.
    tray.letGo()
    await flush()
    await watcher.stop()

    expect(resetDrive).toHaveBeenCalledTimes(2)
  })

  it("never sends a second child behind a stuck one", async () => {
    const tray = stuckTrayOn("/dev/sr0")
    const resetDrive = vi.fn(async () => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
        resetDrive,
      }),
    )

    await watcher.tickNow()
    await watcher.runTrayCommand(openBay(SLOT_9))

    const again = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    // One child, however many presses. The second press is
    // answered with the guarded reset instead.
    expect(
      tray.moved.filter(
        (move) => move.devPath === "/dev/sr0",
      ),
    ).toHaveLength(1)
    expect(again.counts.failed).toBe(1)
    expect(again.message).toContain("earlier tray command")
    expect(resetDrive).toHaveBeenCalledTimes(2)

    await watcher.stop()
  })

  it("⚠️ keeps a drive blocked until every stuck child on it has exited", async () => {
    // Nothing serializes tray commands across requests, so two
    // requests (the web page and a physical button, say) can each
    // have a command in flight on one drive before either is
    // known to be stuck. Both children then wait in the same
    // kernel queue, and the drive is free only when both are gone.
    const finishes: ((result: TrayResult) => void)[] = []
    const children = [0, 1].map(() => {
      let letGo = (): void => {}
      const exited = new Promise<void>((resolve) => {
        letGo = resolve
      })

      return { exited, letGo: () => letGo() }
    })
    const stuckWith = (
      exited: Promise<void>,
    ): TrayResult => ({
      isSuccessful: false,
      isCommandMissing: false,
      isTimedOut: true,
      exitCode: null,
      detail:
        "the drive did not answer within 20000ms, so the " +
        "tray command was abandoned. The command is still " +
        "stuck inside the kernel",
      stuckChild: { exited },
    })
    // A reset that frees nothing, which is what leaves two stuck
    // children on one drive: the control files are not mounted.
    const resetDrive = vi.fn(async () => {
      throw new Error(
        "the USB control files are not mounted",
      )
    })

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // Each call is answered by the test, so two commands can
        // be in flight on the drive at once.
        runTray: async () =>
          await new Promise<TrayResult>((resolve) => {
            finishes.push(resolve)
          }),
        resetDrive,
      }),
    )

    await watcher.tickNow()

    // One after the other, and not in the same instant: a
    // request whose probe overlaps another's is turned away
    // before it reaches a tray. The first command is in flight
    // when the second request arrives.
    const first = watcher.runTrayCommand(openBay(SLOT_9))
    await flush()
    const second = watcher.runTrayCommand(openBay(SLOT_9))
    await flush()

    expect(finishes).toHaveLength(2)

    finishes[0](stuckWith(children[0].exited))
    finishes[1](stuckWith(children[1].exited))
    await first
    await second

    // The NEWER child exits. The older one is still stuck on the
    // drive, so the drive takes no third command.
    children[1].letGo()
    await flush()

    const whileOneIsLeft = watcher.runTrayCommand(
      openBay(SLOT_9),
    )
    await flush()

    expect(finishes).toHaveLength(2)
    expect((await whileOneIsLeft).message).toContain(
      "earlier tray command",
    )

    // Both are gone now, so the next press reaches the drive.
    children[0].letGo()
    await flush()

    const afterBoth = watcher.runTrayCommand(
      openBay(SLOT_9),
    )
    await flush()

    expect(finishes).toHaveLength(3)

    finishes[2]({
      isSuccessful: true,
      isCommandMissing: false,
      isTimedOut: false,
      exitCode: 0,
      detail: "opened",
    })

    expect((await afterBoth).counts.failed).toBe(0)

    await watcher.stop()
  })

  it("never resets a bay that a rip owns", async () => {
    // A rip can start between a tray command and its watchdog:
    // Close is pressed on a loaded bay, the disc reads, the poll
    // loop starts the rip, and only then does the tray child turn
    // out to be stuck. Resetting the drive now would destroy the
    // rip, so the reset is refused until the rip has landed.
    const ripper = controllableRipper()
    const resetDrive = vi.fn(async () => {})
    let drives = twoDrives()
    let finishTray: (stuckChild: {
      exited: Promise<void>
    }) => void = () => {}

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        runTray: async () =>
          await new Promise((resolve) => {
            finishTray = (stuckChild) =>
              resolve({
                isSuccessful: false,
                isCommandMissing: false,
                isTimedOut: true,
                exitCode: null,
                detail: "the tray command was abandoned",
                stuckChild,
              })
          }),
        resetDrive,
      }),
    )

    // Empty trays settle, so the disc that appears next is a
    // fresh insert and rips.
    await watcher.tickNow()
    await watcher.tickNow()

    const pending = watcher.runTrayCommand({
      request: {
        kind: "close_bay",
        target: { driveId: SLOT_9 },
      },
    })
    await flush()

    drives = twoDrives({ slot9: BLURAY_SECTORS })
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)

    finishTray({ exited: new Promise<void>(() => {}) })

    const report = await pending

    expect(report.message).toContain("a rip is using it")
    expect(resetDrive).not.toHaveBeenCalled()

    // `stop()` cancels the rip first and frees the drive after.
    await watcher.stop()

    expect(resetDrive.mock.calls).toEqual([
      [{ driveId: SLOT_9, kernelName: "sr0" }],
    ])
  })

  it("starts no rip on a drive whose tray command is stuck", async () => {
    const ripper = controllableRipper()
    const tray = stuckTrayOn("/dev/sr0")
    let drives = twoDrives()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
        resetDrive: async () => {},
      }),
    )

    await watcher.tickNow()
    await watcher.tickNow()
    await watcher.runTrayCommand(openBay(SLOT_9))

    // A disc is now readable on the stuck drive. It waits.
    drives = twoDrives({ slot9: BLURAY_SECTORS })
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)

    // The kernel lets the child go, and the same disc rips.
    tray.letGo()
    await flush()
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  it("keeps the bay's record when it resets a stuck drive", async () => {
    // Unlike the operator's Reset bay, which clears the record on
    // purpose. A finished disc must still be held after the drive
    // returns to the bus, never ripped a second time.
    const ripper = controllableRipper()
    const tray = stuckTrayOn("/dev/sr0")

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () =>
          twoDrives({ slot9: BLURAY_SECTORS }),
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
        resetDrive: async () => {
          tray.letGo()
        },
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: "stall_timeout",
    })
    await flush()

    await watcher.runTrayCommand(openBay(SLOT_9))

    const bay = watcher
      .getBays()
      .find((candidate) => candidate.driveId === SLOT_9)

    expect(bay?.phase).toBe("done")
    expect(bay?.outcome?.detail).toBe("stall_timeout")

    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  for (const { name, outcome, reportsRipStarted } of [
    {
      name: "failed",
      outcome: {
        kind: "failed" as const,
        detail: "stall_timeout",
      },
      reportsRipStarted: true,
    },
    {
      name: "completed",
      outcome: {
        kind: "completed" as const,
        detail: "ripped",
      },
      reportsRipStarted: true,
    },
    // Held before any rip began, so the bay has no finished rip
    // to remember the disc by.
    {
      name: "held and never ripped",
      outcome: {
        kind: "needs_attention" as const,
        detail: "could not read a name off this disc.",
      },
      reportsRipStarted: false,
    },
  ]) {
    it(`⚠️ still holds a ${name} disc after the reset takes the drive off the bus and back`, async () => {
      // The reset is a real bus cycle: the drive is gone for some
      // polls, returns empty while it spins up, and then reads the
      // same disc again. The disc must not be ripped a second
      // time, which is what a cleared bay record would do.
      const ripper = controllableRipper({
        reportsRipStarted,
      })
      const tray = stuckTrayOn("/dev/sr0")
      let drives = twoDrives({ slot9: BLURAY_SECTORS })

      const watcher = startWatcher(
        {
          config: noopConfig,
          governor: createGovernor({
            maxConcurrentRips: 9,
          }),
          stuckTray: quickStuckTray,
        },
        watcherDeps({
          probeDrives: async () => drives,
          runBayRip: ripper.runBayRip,
          runTray: tray.runTray,
          resetDrive: async () => {
            tray.letGo()
          },
        }),
      )

      await watcher.tickNow()
      ripper.finish(SLOT_9, outcome)
      await flush()

      const report = await watcher.runTrayCommand(
        openBay(SLOT_9),
      )

      expect(report.message).toContain("which freed it")

      // The drive leaves the bus.
      drives = [twoDrives()[1]]
      await watcher.tickNow()
      await watcher.tickNow()

      // It returns, and reads as empty while it spins up.
      drives = twoDrives()
      await watcher.tickNow()
      await watcher.tickNow()
      await watcher.tickNow()

      // The same disc reads again.
      drives = twoDrives({ slot9: BLURAY_SECTORS })
      await watcher.tickNow()
      await watcher.tickNow()
      await flush()

      expect(ripper.started).toHaveLength(1)

      await watcher.stop()
    })
  }

  it("⚠️ starts nothing on top of a reset that never finishes while the daemon runs", async () => {
    // A reset is two file writes, and a write the kernel will not
    // finish keeps one of the daemon's four file-system threads.
    // So a reset that has outlasted its watchdog is not repeated,
    // and while the daemon runs no other guarded reset is started
    // while it is out.
    const neverExits = new Promise<void>(() => {})
    const resetDrive = vi.fn(
      async () => await new Promise<void>(() => {}),
    )
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 40,
        },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // Every tray command on either drive becomes stuck.
        runTray: async () => ({
          isSuccessful: false,
          isCommandMissing: false,
          isTimedOut: true,
          exitCode: null,
          detail:
            "the drive did not answer within 20000ms, so the " +
            "tray command was abandoned. The command is still " +
            "stuck inside the kernel",
          stuckChild: { exited: neverExits },
        }),
        resetDrive,
      }),
    )

    try {
      await watcher.tickNow()

      const first = await watcher.runTrayCommand(
        openBay(SLOT_9),
      )

      expect(first.message).toContain(
        "did not finish in time",
      )

      // The same drive again. "Press again in a few seconds"
      // would be an answer that is never true.
      const again = await watcher.runTrayCommand(
        openBay(SLOT_9),
      )

      expect(again.message).toContain(
        "that reset has not finished",
      )
      expect(again.message).toContain(
        "Turn the drive off and on again",
      )
      expect(again.message).not.toContain("few seconds")

      // The operator's Reset bay is told the same thing.
      const operator = await watcher.runBayAction?.({
        driveId: SLOT_9,
        action: "reset_bay",
      })

      expect(operator?.ok).toBe(false)
      expect(operator?.msg).toContain(
        "that reset has not finished",
      )

      // Another drive becomes stuck. Its reset is not started
      // while the first one is still out.
      const other = await watcher.runTrayCommand(
        openBay(SLOT_8),
      )

      expect(other.message).toContain(
        "an earlier reset of another drive has not finished",
      )
      expect(resetDrive).toHaveBeenCalledTimes(1)

      // `stop()` returns. It tries the other drive once, because
      // nobody can press again after the daemon has gone, and it
      // says plainly that a container cannot stop like this.
      await watcher.stop()

      expect(resetDrive).toHaveBeenCalledTimes(2)
      expect(resetDrive).toHaveBeenLastCalledWith({
        driveId: SLOT_8,
        kernelName: "sr1",
      })
      // Once for each drive that is still stuck. The drive whose
      // reset is out is not passed over in silence.
      expect(
        errors.mock.calls
          .flat()
          .filter((line) =>
            String(line).includes(
              "the container cannot stop",
            ),
          ),
      ).toHaveLength(2)
    } finally {
      errors.mockRestore()
    }
  })

  it("⚠️ says that the container cannot stop when the one stuck drive's reset never finishes", async () => {
    // One drive only, so the line can come from nowhere else. A
    // `stop()` that returned without it would report a clean
    // shutdown of a container that cannot stop.
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 40,
        },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: stuckTrayOn("/dev/sr0").runTray,
        resetDrive: async () =>
          await new Promise<void>(() => {}),
      }),
    )

    try {
      await watcher.tickNow()

      const pressed = await watcher.runTrayCommand(
        openBay(SLOT_9),
      )

      expect(pressed.message).toContain(
        "did not finish in time",
      )
      expect(errors).not.toHaveBeenCalled()

      await watcher.stop()

      expect(
        errors.mock.calls
          .flat()
          .filter((line) =>
            String(line).includes(
              "the container cannot stop",
            ),
          ),
      ).toHaveLength(1)
    } finally {
      errors.mockRestore()
    }
  })

  it("⚠️ resets again once a reset that was overdue has ended", async () => {
    // Overdue is not for ever. When the slow reset ends at last,
    // its drive is an ordinary stuck drive again, and so is every
    // other one.
    const neverExits = new Promise<void>(() => {})
    const reset = heldReset()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 40,
        },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // Every tray command on either drive becomes stuck.
        runTray: async () => ({
          isSuccessful: false,
          isCommandMissing: false,
          isTimedOut: true,
          exitCode: null,
          detail: "the tray command was abandoned",
          stuckChild: { exited: neverExits },
        }),
        resetDrive: reset.resetDrive,
      }),
    )

    await watcher.tickNow()

    const first = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(first.message).toContain(
      "did not finish in time",
    )

    const other = await watcher.runTrayCommand(
      openBay(SLOT_8),
    )

    expect(other.message).toContain(
      "an earlier reset of another drive has not finished",
    )
    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    // The slow reset ends at last.
    reset.finish()
    await flush()

    const again = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(again.message).toContain("earlier tray command")
    expect(again.message).not.toContain("has not finished")
    expect(reset.resetDrive).toHaveBeenCalledTimes(2)
    expect(reset.resetDrive).toHaveBeenLastCalledWith({
      driveId: SLOT_9,
      kernelName: "sr0",
    })

    const otherAgain = await watcher.runTrayCommand(
      openBay(SLOT_8),
    )

    expect(otherAgain.message).not.toContain(
      "has not finished",
    )
    expect(reset.resetDrive).toHaveBeenCalledTimes(3)
    expect(reset.resetDrive).toHaveBeenLastCalledWith({
      driveId: SLOT_8,
      kernelName: "sr1",
    })

    await watcher.stop()
  })

  it("⚠️ resets the next stuck drive at shutdown while an earlier reset is still out", async () => {
    // While the daemon runs, a drive behind an overdue reset
    // waits, because the operator can press again. After `stop()`
    // nobody can, and a drive that is not reset keeps a container
    // from stopping. So `stop()` still tries it.
    const neverExits = new Promise<void>(() => {})
    let letSlot8Go = (): void => {}
    const slot8Exited = new Promise<void>((resolve) => {
      letSlot8Go = resolve
    })
    const resetDrive = vi.fn(
      async (params: { driveId: string }) => {
        // Slot 9's reset never ends. Slot 8's works: the drive
        // leaves the bus, and the kernel lets its child go.
        if (params.driveId === SLOT_9) {
          await new Promise<void>(() => {})
        }

        letSlot8Go()
      },
    )
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 40,
        },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // Every tray command on either drive becomes stuck.
        runTray: async (params) => ({
          isSuccessful: false,
          isCommandMissing: false,
          isTimedOut: true,
          exitCode: null,
          detail: "the tray command was abandoned",
          stuckChild: {
            exited:
              params.devPath === "/dev/sr0"
                ? neverExits
                : slot8Exited,
          },
        }),
        resetDrive,
      }),
    )

    try {
      await watcher.tickNow()

      const first = await watcher.runTrayCommand(
        openBay(SLOT_9),
      )

      expect(first.message).toContain(
        "did not finish in time",
      )

      // The daemon still runs, so this drive waits.
      const other = await watcher.runTrayCommand(
        openBay(SLOT_8),
      )

      expect(other.message).toContain(
        "an earlier reset of another drive has not finished",
      )
      expect(resetDrive).toHaveBeenCalledTimes(1)

      await watcher.stop()

      expect(resetDrive).toHaveBeenCalledTimes(2)
      expect(resetDrive).toHaveBeenLastCalledWith({
        driveId: SLOT_8,
        kernelName: "sr1",
      })
      // Slot 8 is free. Only slot 9 still holds the container.
      expect(
        errors.mock.calls
          .flat()
          .filter((line) =>
            String(line).includes(
              "the container cannot stop",
            ),
          ),
      ).toHaveLength(1)
    } finally {
      errors.mockRestore()
    }
  })

  it("⚠️ starts no third reset at shutdown while two are still out", async () => {
    // Each reset the kernel will not finish keeps one of the
    // daemon's four file-system threads, and the rips that land
    // during `stop()` still need one for the ledger. So `stop()`
    // goes one reset past the usual limit, and no further.
    const SLOT_7 = "3-1.1.2.4.4.4"
    const neverExits = new Promise<void>(() => {})
    const resetDrive = vi.fn(
      async () => await new Promise<void>(() => {}),
    )
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 40,
        },
      },
      watcherDeps({
        probeDrives: async () => [
          ...twoDrives(),
          probedDrive({
            driveId: SLOT_7,
            kernelName: "sr2",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
        ],
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // Every tray command on any drive becomes stuck.
        runTray: async () => ({
          isSuccessful: false,
          isCommandMissing: false,
          isTimedOut: true,
          exitCode: null,
          detail: "the tray command was abandoned",
          stuckChild: { exited: neverExits },
        }),
        resetDrive,
      }),
    )

    try {
      await watcher.tickNow()

      // Three stuck drives. Only the first is reset while the
      // daemon runs, and that reset never ends.
      await watcher.runTrayCommand(openBay(SLOT_9))
      await watcher.runTrayCommand(openBay(SLOT_8))
      await watcher.runTrayCommand(openBay(SLOT_7))

      expect(resetDrive).toHaveBeenCalledTimes(1)

      await watcher.stop()

      // One more, and not two more.
      expect(resetDrive).toHaveBeenCalledTimes(2)
      // All three still hold the container: one line for each.
      expect(
        errors.mock.calls
          .flat()
          .filter((line) =>
            String(line).includes(
              "the container cannot stop",
            ),
          ),
      ).toHaveLength(3)
    } finally {
      errors.mockRestore()
    }
  })

  it("⚠️ gives a tray command in flight at shutdown the second reset, and starts no third", async () => {
    // The limit of two is one limit for everything that resets a
    // stuck drive after `stop()` has begun. A tray command that
    // was in flight comes back stuck and resets its drive on the
    // way out. `stop()` then finds two resets out, and the drive
    // that waited gets none.
    const SLOT_7 = "3-1.1.2.4.4.4"
    const neverExits = new Promise<void>(() => {})
    const resetDrive = vi.fn(
      async () => await new Promise<void>(() => {}),
    )
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 40,
        },
      },
      watcherDeps({
        probeDrives: async () => [
          ...twoDrives(),
          probedDrive({
            driveId: SLOT_7,
            kernelName: "sr2",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
        ],
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // Slot 8's command is still running when `stop()` begins.
        // It is abandoned then, and its child survives SIGKILL.
        // A command on either other drive is stuck at once.
        runTray: async ({ devPath, signal }) => {
          if (devPath === "/dev/sr1") {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => {
                resolve()
              })
            })
          }

          return {
            isSuccessful: false,
            isCommandMissing: false,
            isTimedOut: true,
            exitCode: null,
            detail: "the tray command was abandoned",
            stuckChild: { exited: neverExits },
          }
        },
        resetDrive,
      }),
    )

    try {
      await watcher.tickNow()

      // Slot 9's reset never ends, so slot 7 waits while the
      // daemon runs.
      await watcher.runTrayCommand(openBay(SLOT_9))

      const waited = await watcher.runTrayCommand(
        openBay(SLOT_7),
      )

      expect(waited.message).toContain(
        "an earlier reset of another drive has not finished",
      )
      expect(resetDrive).toHaveBeenCalledTimes(1)

      const inFlight = watcher.runTrayCommand(
        openBay(SLOT_8),
      )

      await flush()
      // Nothing was reset for it yet: its command still runs.
      expect(resetDrive).toHaveBeenCalledTimes(1)

      await watcher.stop()
      await inFlight

      // One more reset, and the command in flight got it.
      expect(resetDrive).toHaveBeenCalledTimes(2)
      expect(resetDrive).toHaveBeenLastCalledWith({
        driveId: SLOT_8,
        kernelName: "sr1",
      })
      // All three still hold the container: one line for each.
      expect(
        errors.mock.calls
          .flat()
          .filter((line) =>
            String(line).includes(
              "the container cannot stop",
            ),
          ),
      ).toHaveLength(3)
    } finally {
      errors.mockRestore()
    }
  })

  it("refuses the operator's Reset bay once it has begun to stop", async () => {
    // The API stays open until the watcher has stopped, and
    // `stop()` does not wait for this reset. A drive taken off
    // the bus by a process that is on its way out may never be
    // put back.
    const resetDrive = vi.fn(async () => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        resetDrive,
      }),
    )

    await watcher.tickNow()
    await watcher.stop()

    const result = await watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })

    expect(result?.ok).toBe(false)
    expect(result?.msg).toContain("shutting down")
    expect(resetDrive).not.toHaveBeenCalled()
  })

  it("abandons a tray command in flight when it stops", async () => {
    const signals: (AbortSignal | undefined)[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        // The real `runTrayCommand` contract: it waits for the
        // drive until the signal says the daemon is stopping.
        runTray: async ({ signal }) => {
          signals.push(signal)

          return await new Promise((resolve) => {
            signal?.addEventListener("abort", () =>
              resolve({
                isSuccessful: false,
                isCommandMissing: false,
                isTimedOut: false,
                exitCode: null,
                detail:
                  "Rip Deck is shutting down, so the tray " +
                  "command was abandoned",
              }),
            )
          })
        },
      }),
    )

    await watcher.tickNow()

    const pending = watcher.runTrayCommand({
      request: { kind: "open_trays" },
    })
    await flush()

    await watcher.stop()

    const report = await pending

    // The first bay was abandoned and the second was never
    // touched: one `runTray` call, two failed bays.
    expect(signals).toHaveLength(1)
    expect(report.counts.failed).toBe(2)
    expect(report.message).toContain("shutting down")
  })

  it("stops even when a tray command never returns at all", async () => {
    // Belt and braces. A `runTray` that ignores its signal must
    // still not be able to hold `stop()` open.
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: { ...quickStuckTray, stopWaitMs: 30 },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: async () => await new Promise(() => {}),
      }),
    )

    await watcher.tickNow()

    void watcher.runTrayCommand(openBay(SLOT_9))
    await flush()

    await expect(watcher.stop()).resolves.toBeUndefined()
  })

  it("refuses a command that arrives after it has stopped", async () => {
    const tray = stuckTrayOn("/dev/none")

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    await watcher.stop()

    const report = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(report.counts.failed).toBe(1)
    expect(report.message).toContain("shutting down")
    expect(tray.moved).toEqual([])
  })

  /**
   * A `resetDrive` whose first call runs until the test ends it.
   *
   * Only the first. `stop()` tries a drive that is still stuck
   * once more on the way out, and that reset must not hold the
   * test.
   */
  const heldReset = () => {
    let finish = (): void => {}
    let callCount = 0
    const resetDrive = vi.fn(async () => {
      callCount += 1

      if (callCount > 1) return

      await new Promise<void>((resolve) => {
        finish = resolve
      })
    })

    return {
      resetDrive,
      finish: () => {
        finish()
      },
    }
  }

  it("⚠️ starts no rip on a drive whose reset began while its tray was closing", async () => {
    // Two requests on one bay at once, which HTTP and MQTT can
    // send. The Rip press closes the tray first and waits for
    // that. Meanwhile another press on the same bay gets stuck,
    // and its guarded reset starts. When the close returns, the
    // Rip press must ask again: a rip started now would begin on
    // a drive that is leaving the bus.
    const ripper = controllableRipper()
    const reset = heldReset()
    const moved: string[] = []
    let finishClose: (result: TrayResult) => void = () => {}

    const succeeded = (detail: string): TrayResult => ({
      isSuccessful: true,
      isCommandMissing: false,
      isTimedOut: false,
      exitCode: 0,
      detail,
    })

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 5_000,
        },
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: async (params) => {
          moved.push(params.action)

          // 1. The operator opens the held bay.
          if (moved.length === 1) return succeeded("opened")

          // 2. The Rip press closes it, and that takes a while.
          if (moved.length === 2) {
            return await new Promise<TrayResult>(
              (resolve) => {
                finishClose = resolve
              },
            )
          }

          // 3. Another press on the same bay never comes back.
          return {
            isSuccessful: false,
            isCommandMissing: false,
            isTimedOut: true,
            exitCode: null,
            detail: "the tray command was abandoned",
            stuckChild: {
              exited: new Promise<void>(() => {}),
            },
          }
        },
        resetDrive: reset.resetDrive,
      }),
    )

    // The disc rips once and fails, so the bay is held.
    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: "stall_timeout",
    })
    await flush()

    await watcher.runTrayCommand(openBay(SLOT_9))

    const ripPress = watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: null,
      },
    })
    await flush()

    const otherPress = watcher.runTrayCommand(
      openBay(SLOT_9),
    )
    await flush()

    // The guarded reset is running now.
    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    finishClose(succeeded("closed"))

    const report = await ripPress

    expect(moved).toEqual(["open", "close", "open"])
    expect(report.counts.rip_started).toBe(0)
    expect(report.bays[0].result).toBe("failed")
    expect(report.bays[0].detail).toContain("being reset")
    // Only the first rip. No second one on a drive in a reset.
    expect(ripper.started).toHaveLength(1)
    expect(watcher.getBays()[0].phase).not.toBe("starting")

    reset.finish()
    await otherPress
    await watcher.stop()
  })

  it("refuses the operator's Reset bay while the guarded reset of that drive runs", async () => {
    // Two disconnects of one drive on top of each other would
    // fail half way and report a fault that is not there.
    const tray = stuckTrayOn("/dev/sr0")
    const reset = heldReset()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 5_000,
        },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
        resetDrive: reset.resetDrive,
      }),
    )

    await watcher.tickNow()

    const pressed = watcher.runTrayCommand(openBay(SLOT_9))
    await flush()

    const result = await watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })

    expect(result?.ok).toBe(false)
    expect(result?.msg).toContain("already resetting")
    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    reset.finish()
    await pressed
    await watcher.stop()
  })

  it("sends no tray command to a drive the operator is resetting", async () => {
    // The drive is off the bus for about three seconds. A child
    // sent to it then has nothing to talk to, and the guarded
    // reset must not start on top of the operator's own.
    const tray = stuckTrayOn("/dev/none")
    const reset = heldReset()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: tray.runTray,
        resetDrive: reset.resetDrive,
      }),
    )

    await watcher.tickNow()

    const resetting = watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })
    await flush()

    const report = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(report.counts.failed).toBe(1)
    expect(report.message).toContain("being reset")
    expect(tray.moved).toEqual([])

    // The other bay is not held up by it.
    const other = await watcher.runTrayCommand(
      openBay(SLOT_8),
    )

    expect(other.counts.failed).toBe(0)

    reset.finish()

    expect((await resetting)?.ok).toBe(true)

    // The mark is gone with the reset, so the bay moves again.
    const after = await watcher.runTrayCommand(
      openBay(SLOT_9),
    )

    expect(after.counts.failed).toBe(0)

    await watcher.stop()
  })

  it("⚠️ starts no rip on a drive the operator is resetting", async () => {
    // No child is stuck here, so the reset mark alone has to hold
    // the poll loop. The drive is off the bus for about three
    // seconds, and a rip started on it then would read nothing.
    const ripper = controllableRipper()
    const reset = heldReset()
    let drives = twoDrives()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        resetDrive: reset.resetDrive,
      }),
    )

    // Empty trays settle, so the disc that appears next is a
    // fresh insert and rips.
    await watcher.tickNow()
    await watcher.tickNow()

    const resetting = watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })
    await flush()

    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    // A disc reads on that drive in the same seconds. It waits.
    drives = twoDrives({ slot9: BLURAY_SECTORS })
    await watcher.tickNow()

    expect(ripper.started).toHaveLength(0)
    expect(
      watcher
        .getBays()
        .find((bay) => bay.driveId === SLOT_9)?.phase,
    ).not.toBe("starting")

    // The reset ends, and the same disc rips on the next poll.
    reset.finish()

    expect((await resetting)?.ok).toBe(true)

    await watcher.tickNow()

    expect(ripper.started).toHaveLength(1)
    expect(ripper.started[0].driveId).toBe(SLOT_9)

    await watcher.stop()
  })

  /**
   * A rip that lands only when the test says so, the way a real
   * one does after a cancel: `makemkvcon` is given a termination
   * grace. `controllableRipper` lands in the instant it is
   * cancelled, which hides the order `stop()` works in.
   */
  const slowToLandRipper = () => {
    const started: string[] = []
    let isLanded = false
    let land = (): void => {}

    const runBayRip: WatcherDeps["runBayRip"] = async (
      input,
    ) => {
      started.push(input.driveId)
      input.onRipStarted?.()

      return await new Promise<BayOutcome>((resolve) => {
        land = () => {
          isLanded = true
          resolve({
            kind: "failed",
            detail: "cancelled_by_operator",
          })
        }
      })
    }

    return {
      runBayRip,
      started,
      land: () => {
        land()
      },
      hasLanded: () => isLanded,
    }
  }

  it("⚠️ frees a stuck drive before it waits for a rip on another bay", async () => {
    // A rip may take its whole termination grace to land. The
    // runtime's SIGKILL can arrive first, and a drive that is
    // still stuck then leaves a container that cannot stop.
    const ripper = slowToLandRipper()
    const tray = stuckTrayOn("/dev/sr0")
    const resetDrive = vi.fn(async () => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () =>
          twoDrives({ slot8: BLURAY_SECTORS }),
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
        resetDrive,
      }),
    )

    await watcher.tickNow()
    await flush()

    expect(ripper.started).toEqual([SLOT_8])

    await watcher.runTrayCommand(openBay(SLOT_9))

    expect(resetDrive).toHaveBeenCalledTimes(1)

    const stopping = watcher.stop()

    try {
      // The stuck drive is reset again while the other bay's rip
      // has been cancelled and has not landed.
      await vi.waitFor(() => {
        expect(resetDrive).toHaveBeenCalledTimes(2)
      })

      expect(ripper.hasLanded()).toBe(false)
      expect(resetDrive).toHaveBeenLastCalledWith({
        driveId: SLOT_9,
        kernelName: "sr0",
      })
    } finally {
      ripper.land()
      await stopping
    }
  })

  it("⚠️ comes back for a stuck drive once the rip that owned it has landed", async () => {
    // `stop()` frees the stuck drives before the rips land, and a
    // bay that a rip still owns is refused then. That drive must
    // not be forgotten: its stuck child is what keeps a container
    // from stopping.
    const ripper = slowToLandRipper()
    const resetDrive = vi.fn(async () => {})
    let drives = twoDrives()
    let finishTray: (stuckChild: {
      exited: Promise<void>
    }) => void = () => {}

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => drives,
        runBayRip: ripper.runBayRip,
        runTray: async () =>
          await new Promise((resolve) => {
            finishTray = (stuckChild) => {
              resolve({
                isSuccessful: false,
                isCommandMissing: false,
                isTimedOut: true,
                exitCode: null,
                detail: "the tray command was abandoned",
                stuckChild,
              })
            }
          }),
        resetDrive,
      }),
    )

    // Empty trays settle, so the disc that appears next is a
    // fresh insert and rips.
    await watcher.tickNow()
    await watcher.tickNow()

    const pending = watcher.runTrayCommand({
      request: {
        kind: "close_bay",
        target: { driveId: SLOT_9 },
      },
    })
    await flush()

    drives = twoDrives({ slot9: BLURAY_SECTORS })
    await watcher.tickNow()
    await flush()

    expect(ripper.started).toEqual([SLOT_9])

    finishTray({ exited: new Promise<void>(() => {}) })

    expect((await pending).message).toContain(
      "a rip is using it",
    )

    const stopping = watcher.stop()

    try {
      // Long enough for the first pass, which is refused: the rip
      // has been cancelled and still owns the bay.
      await new Promise((resolve) =>
        setTimeout(resolve, 50),
      )

      expect(resetDrive).not.toHaveBeenCalled()
    } finally {
      ripper.land()
      await stopping
    }

    expect(resetDrive.mock.calls).toEqual([
      [{ driveId: SLOT_9, kernelName: "sr0" }],
    ])
  })

  it("⚠️ starts no guarded reset on top of the operator's Reset bay", async () => {
    // A tray command is in flight when the operator presses Reset
    // bay, and it turns out to be stuck while that reset runs. A
    // second disconnect of the same drive would fail half way.
    const reset = heldReset()
    let letGo = (): void => {}
    const exited = new Promise<void>((resolve) => {
      letGo = resolve
    })
    let finishTray = (): void => {}

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: async () =>
          await new Promise((resolve) => {
            finishTray = () => {
              resolve({
                isSuccessful: false,
                isCommandMissing: false,
                isTimedOut: true,
                exitCode: null,
                detail: "the tray command was abandoned",
                stuckChild: { exited },
              })
            }
          }),
        resetDrive: reset.resetDrive,
      }),
    )

    await watcher.tickNow()

    const pressed = watcher.runTrayCommand(openBay(SLOT_9))
    await flush()

    const resetting = watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "reset_bay",
    })
    await flush()

    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    finishTray()

    const report = await pressed

    expect(report.message).toContain("already resetting")
    // Still only the operator's own reset.
    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    // That reset takes the drive off the bus, which ends the
    // child's wait, so `stop()` has nothing left to free.
    letGo()
    reset.finish()

    expect((await resetting)?.ok).toBe(true)

    await watcher.stop()

    expect(reset.resetDrive).toHaveBeenCalledTimes(1)
  })

  it("⚠️ runs one guarded reset at a time", async () => {
    // Two drives are stuck in the same seconds. Each reset is a
    // disconnect on the shared USB tree, and two of those at once
    // is the bus event that has reset the whole tower before.
    const order: string[] = []
    const finishes = new Map<string, () => void>()
    let letGo = (): void => {}
    const exited = new Promise<void>((resolve) => {
      letGo = resolve
    })

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 5_000,
        },
      },
      watcherDeps({
        probeDrives: async () => twoDrives(),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
        runTray: async () => ({
          isSuccessful: false,
          isCommandMissing: false,
          isTimedOut: true,
          exitCode: null,
          detail: "the tray command was abandoned",
          stuckChild: { exited },
        }),
        resetDrive: async ({ driveId }) => {
          order.push(`start ${driveId}`)

          await new Promise<void>((resolve) => {
            finishes.set(driveId, resolve)
          })

          order.push(`end ${driveId}`)
        },
      }),
    )

    await watcher.tickNow()

    const first = watcher.runTrayCommand(openBay(SLOT_9))
    await flush()
    const second = watcher.runTrayCommand(openBay(SLOT_8))
    await flush()

    // The second drive is stuck too, and its reset waits.
    expect(order).toEqual([`start ${SLOT_9}`])

    finishes.get(SLOT_9)?.()
    await first

    await vi.waitFor(() => {
      expect(order).toEqual([
        `start ${SLOT_9}`,
        `end ${SLOT_9}`,
        `start ${SLOT_8}`,
      ])
    })

    // Both children exit, so `stop()` has nothing left to free.
    letGo()
    finishes.get(SLOT_8)?.()
    await second
    await watcher.stop()

    expect(order).toEqual([
      `start ${SLOT_9}`,
      `end ${SLOT_9}`,
      `start ${SLOT_8}`,
      `end ${SLOT_8}`,
    ])
  })

  it("answers a Rip press on a stuck drive with the stuck command, and does not blame the tray", async () => {
    // The bay was opened by Rip Deck, so a Rip press would close
    // it first. With a command stuck on the drive, the press is
    // answered before that close is even tried.
    const ripper = controllableRipper()
    const moved: string[] = []
    const resetDrive = vi.fn(async () => {})

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: async (params) => {
          moved.push(params.action)

          // The open works. The close after it never comes back.
          return params.action === "open"
            ? {
                isSuccessful: true,
                isCommandMissing: false,
                isTimedOut: false,
                exitCode: 0,
                detail: "opened",
              }
            : {
                isSuccessful: false,
                isCommandMissing: false,
                isTimedOut: true,
                exitCode: null,
                detail: "the tray command was abandoned",
                stuckChild: {
                  exited: new Promise<void>(() => {}),
                },
              }
        },
        resetDrive,
      }),
    )

    // The disc rips once and fails, so the bay is held.
    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: "stall_timeout",
    })
    await flush()

    await watcher.runTrayCommand(openBay(SLOT_9))
    await watcher.runTrayCommand({
      request: {
        kind: "close_bay",
        target: { driveId: SLOT_9 },
      },
    })

    expect(moved).toEqual(["open", "close"])

    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: null,
      },
    })

    expect(report.counts.rip_started).toBe(0)
    expect(report.bays[0].result).toBe("failed")
    expect(report.bays[0].detail).toContain(
      "earlier tray command",
    )
    expect(report.bays[0].detail).not.toContain(
      "would not close",
    )
    // No third child, and no second rip.
    expect(moved).toEqual(["open", "close"])
    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  /**
   * A watcher on a clock the test moves, and one trip of slot 9
   * off the bus and back as the poll loop sees it: gone for a
   * poll, then there again. Two presence edges.
   */
  const flapTower = (
    deps: Pick<WatcherDeps, "runTray" | "resetDrive">,
  ) => {
    let drives = twoDrives()
    let nowMs = 1_000_000

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: quickStuckTray,
      },
      {
        ...watcherDeps({
          probeDrives: async () => drives,
          runBayRip: async () => {
            throw new Error("no rip may start in this test")
          },
          runTray: deps.runTray,
          resetDrive: deps.resetDrive,
        }),
        now: () => nowMs,
      },
    )

    return {
      watcher,
      wait: (milliseconds: number) => {
        nowMs += milliseconds
      },
      leaveTheBusAndReturn: async () => {
        drives = [twoDrives()[1]]
        nowMs += WATCHER_TUNING.pollIntervalMs
        await watcher.tickNow()

        drives = twoDrives()
        nowMs += WATCHER_TUNING.pollIntervalMs
        await watcher.tickNow()
      },
    }
  }

  it("counts a drive that leaves the bus twice with no reset as a USB flap", async () => {
    // The control for the two tests below: the same trips off
    // the bus, with nothing here having asked for them.
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/none").runTray,
      resetDrive: async () => {},
    })

    await tower.watcher.tickNow()
    await tower.leaveTheBusAndReturn()
    await tower.leaveTheBusAndReturn()

    expect(tower.watcher.getUsbStability()).toEqual({
      isUnstable: true,
      flappingDriveIds: [SLOT_9],
      transitionCount: 4,
    })

    await tower.watcher.stop()
  })

  it("⚠️ does not count its own resets of a stuck drive as a USB flap", async () => {
    // Each reset is a disconnect and a reconnect. Two of them
    // inside five minutes are four edges, and three raise the
    // banner that tells the operator to try a different USB
    // cable. The cable is fine: the daemon unbound the drive.
    const resetDrive = vi.fn(async () => {})
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/sr0").runTray,
      resetDrive,
    })

    await tower.watcher.tickNow()

    // The child is stuck and stays stuck, so each press resets
    // the drive again.
    await tower.watcher.runTrayCommand(openBay(SLOT_9))
    await tower.leaveTheBusAndReturn()

    await tower.watcher.runTrayCommand(openBay(SLOT_9))
    await tower.leaveTheBusAndReturn()

    expect(resetDrive).toHaveBeenCalledTimes(2)
    expect(tower.watcher.getUsbStability()).toEqual({
      isUnstable: false,
      flappingDriveIds: [],
      transitionCount: 0,
    })

    await tower.watcher.stop()
  })

  it("⚠️ does not count the operator's Reset bay as a USB flap", async () => {
    const resetDrive = vi.fn(async () => {})
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/none").runTray,
      resetDrive,
    })

    await tower.watcher.tickNow()

    for (let press = 0; press < 2; press += 1) {
      const result = await tower.watcher.runBayAction?.({
        driveId: SLOT_9,
        action: "reset_bay",
      })

      expect(result?.ok).toBe(true)

      await tower.leaveTheBusAndReturn()
    }

    expect(resetDrive).toHaveBeenCalledTimes(2)
    expect(tower.watcher.getUsbStability().isUnstable).toBe(
      false,
    )

    await tower.watcher.stop()
  })

  it("counts a drive that keeps leaving the bus after its reset has settled", async () => {
    // The reset explains the trips that follow it closely. It
    // does not explain a drive that is still dropping minutes
    // later, and that one is a real fault.
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/sr0").runTray,
      resetDrive: async () => {},
    })

    await tower.watcher.tickNow()
    await tower.watcher.runTrayCommand(openBay(SLOT_9))
    await tower.leaveTheBusAndReturn()

    expect(tower.watcher.getUsbStability().isUnstable).toBe(
      false,
    )

    tower.wait(WATCHER_TUNING.ownResetSettleMs)
    await tower.leaveTheBusAndReturn()
    await tower.leaveTheBusAndReturn()

    expect(tower.watcher.getUsbStability()).toEqual({
      isUnstable: true,
      flappingDriveIds: [SLOT_9],
      transitionCount: 4,
    })

    await tower.watcher.stop()
  })

  it("counts a drive that leaves the bus after a reset that failed", async () => {
    // A reset that could not write moved nothing on the bus, so
    // it explains nothing. Each press on a stuck drive would
    // otherwise excuse a real fault for another minute.
    const resetDrive = vi.fn(async () => {
      throw new Error(
        "the USB control files are not mounted",
      )
    })
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/sr0").runTray,
      resetDrive,
    })

    await tower.watcher.tickNow()

    await tower.watcher.runTrayCommand(openBay(SLOT_9))
    await tower.leaveTheBusAndReturn()

    await tower.watcher.runTrayCommand(openBay(SLOT_9))
    await tower.leaveTheBusAndReturn()

    expect(resetDrive).toHaveBeenCalledTimes(2)
    expect(tower.watcher.getUsbStability()).toEqual({
      isUnstable: true,
      flappingDriveIds: [SLOT_9],
      transitionCount: 4,
    })

    await tower.watcher.stop()
  })

  it("counts another drive that leaves the bus while one is being reset", async () => {
    // Only the drive that was reset is excused. A second drive
    // that drops in the same seconds is not this daemon's doing.
    const reset = heldReset()
    let drives = twoDrives()
    let nowMs = 1_000_000

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        stuckTray: {
          ...quickStuckTray,
          resetTimeoutMs: 5_000,
        },
      },
      {
        ...watcherDeps({
          probeDrives: async () => drives,
          runBayRip: async () => {
            throw new Error("no rip may start in this test")
          },
          runTray: stuckTrayOn("/dev/sr0").runTray,
          resetDrive: reset.resetDrive,
        }),
        now: () => nowMs,
      },
    )

    await watcher.tickNow()

    const pressed = watcher.runTrayCommand(openBay(SLOT_9))
    await flush()

    // Slot 8 drops and returns twice while slot 9 is in its reset.
    for (let trip = 0; trip < 2; trip += 1) {
      drives = [twoDrives()[0]]
      nowMs += WATCHER_TUNING.pollIntervalMs
      await watcher.tickNow()

      drives = twoDrives()
      nowMs += WATCHER_TUNING.pollIntervalMs
      await watcher.tickNow()
    }

    expect(watcher.getUsbStability()).toEqual({
      isUnstable: true,
      flappingDriveIds: [SLOT_8],
      transitionCount: 4,
    })

    reset.finish()
    await pressed
    await watcher.stop()
  })

  it("⚠️ does not count a drive that leaves the bus while its own reset is still running", async () => {
    // The real reset takes three seconds, and a slow one takes
    // longer. The drive is off the bus for part of that time, so
    // the poll loop can see it go and return before the reset has
    // ended. Nothing has noted the end of the reset yet.
    const reset = heldReset()
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/sr0").runTray,
      resetDrive: reset.resetDrive,
    })

    await tower.watcher.tickNow()

    const pressed = tower.watcher.runTrayCommand(
      openBay(SLOT_9),
    )
    await flush()

    // The reset is out, and it stays out for both trips.
    expect(reset.resetDrive).toHaveBeenCalledTimes(1)

    await tower.leaveTheBusAndReturn()
    await tower.leaveTheBusAndReturn()

    expect(tower.watcher.getUsbStability()).toEqual({
      isUnstable: false,
      flappingDriveIds: [],
      transitionCount: 0,
    })

    reset.finish()
    await pressed
    await tower.watcher.stop()
  })

  it("counts a drive that leaves the bus after a Reset bay that failed", async () => {
    // The same rule for the operator's reset. One that could not
    // write moved nothing on the bus, so it explains nothing.
    const resetDrive = vi.fn(async () => {
      throw new Error(
        "the USB control files are not mounted",
      )
    })
    const tower = flapTower({
      runTray: stuckTrayOn("/dev/none").runTray,
      resetDrive,
    })

    await tower.watcher.tickNow()

    for (let press = 0; press < 2; press += 1) {
      await expect(
        tower.watcher.runBayAction?.({
          driveId: SLOT_9,
          action: "reset_bay",
        }),
      ).rejects.toThrow("not mounted")

      await tower.leaveTheBusAndReturn()
    }

    expect(resetDrive).toHaveBeenCalledTimes(2)
    expect(tower.watcher.getUsbStability()).toEqual({
      isUnstable: true,
      flappingDriveIds: [SLOT_9],
      transitionCount: 4,
    })

    await tower.watcher.stop()
  })
})

/* ------------------------------------------------------------ *
 * A latched sentence about a folder that can go away.
 * ------------------------------------------------------------ */

/**
 * "Partial output KEPT at …" is frozen onto the bay the moment a
 * rip fails, and the card repeats it for as long as the disc sits
 * there. The folder is deleted or renamed in the meantime. On
 * 2026-09-11 a `stall_timeout` bay still said it after the folder
 * was gone, so the bay re-reads its own sentence against the disk.
 */
describe("startWatcher partial-output sentences", () => {
  const KEPT_PATH = `/media/Disc-Rips/.rip-deck-incomplete-${LEDGER_JOB_UUID}`
  const STORED = `stall_timeout (exit null). Partial output KEPT at ${KEPT_PATH}`
  const WITHDRAWN =
    `stall_timeout (exit null). Partial output was kept at ${KEPT_PATH}, ` +
    "but that folder is no longer there"

  const oneLoadedDrive = (): ProbedDrive[] => [
    probedDrive({
      driveId: SLOT_9,
      kernelName: "sr0",
      sizeSectors: BLURAY_SECTORS,
    }),
  ]

  it("rewords a latched sentence once its folder is removed", async () => {
    const ripper = controllableRipper()
    const written: BayLedger[] = []
    const present = new Set([KEPT_PATH])
    let nowMs = 1_000_000
    let tableChanges = 0

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        handlers: {
          onBayTableChanged: () => {
            tableChanges += 1
          },
        },
      },
      {
        ...watcherDeps({
          probeDrives: async () => oneLoadedDrive(),
          runBayRip: ripper.runBayRip,
          writeLedger: async ({ ledger }) => {
            written.push(ledger)
          },
        }),
        partialOutput: {
          doesPathExist: async (path) => present.has(path),
        },
        now: () => nowMs,
      },
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      failureReason: "stall_timeout",
      detail: STORED,
    })
    await flush()

    // The folder is there, so the sentence is true and stays.
    nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
    await watcher.tickNow()
    await flush()

    expect(watcher.getBays()[0].outcome?.detail).toBe(
      STORED,
    )

    const changesBefore = tableChanges

    // Removed: from the leftovers panel, or by hand.
    present.clear()
    nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
    await watcher.tickNow()
    await flush()

    const bay = watcher.getBays()[0]

    expect(bay.outcome?.detail).toBe(WITHDRAWN)
    // The copy a power cycle re-holds the disc from says the
    // same thing.
    expect(bay.lastFinished?.outcome.detail).toBe(WITHDRAWN)
    // Only the sentence moved. The disc is still held.
    expect(bay.phase).toBe("done")
    expect(bay.outcome?.failureReason).toBe("stall_timeout")
    // Written down, so a restart reads the corrected sentence,
    // and announced, so the dashboard re-reads the bay now.
    expect(written.at(-1)?.records[0].outcome.detail).toBe(
      WITHDRAWN,
    )
    expect(tableChanges).toBe(changesBefore + 1)

    await watcher.tickNow()
    expect(ripper.started).toHaveLength(1)

    await watcher.stop()
  })

  it("looks about once a minute, not on every poll", async () => {
    const ripper = controllableRipper()
    let lookCount = 0
    let nowMs = 1_000_000

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => oneLoadedDrive(),
          runBayRip: ripper.runBayRip,
        }),
        partialOutput: {
          doesPathExist: async () => {
            lookCount += 1
            return true
          },
        },
        now: () => nowMs,
      },
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: STORED,
    })
    await flush()

    nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
    await watcher.tickNow()
    await flush()

    const looksAfterFirst = lookCount

    expect(looksAfterFirst).toBe(1)

    // Two more polls inside the same minute.
    nowMs += WATCHER_TUNING.pollIntervalMs
    await watcher.tickNow()
    await flush()

    nowMs += WATCHER_TUNING.pollIntervalMs
    await watcher.tickNow()
    await flush()

    expect(lookCount).toBe(looksAfterFirst)

    await watcher.stop()
  })

  it("re-reads the ledger's sentences before a restart replays them", async () => {
    // A restart is the loudest replay there is: the sentence goes
    // onto a "held on startup" note and onto the adopted card.
    const notes: string[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        handlers: {
          onBayNote: (event) => {
            notes.push(event.message)
          },
        },
      },
      {
        ...watcherDeps({
          probeDrives: async () => oneLoadedDrive(),
          runBayRip: async () => {
            throw new Error("a held disc must not rip")
          },
          readLedger: async () => ({
            version: BAY_LEDGER_VERSION,
            hasPriorState: true,
            trayCommands: [],
            records: [
              {
                driveId: SLOT_9,
                phase: "done",
                sizeSectors: BLURAY_SECTORS,
                discName: "PROJECT_BLUE",
                discType: "bluray",
                destinationPath: null,
                jobUuid: LEDGER_JOB_UUID,
                outcome: {
                  kind: "failed",
                  failureReason: "stall_timeout",
                  detail: STORED,
                },
                isLoadedDismissed: false,
                updatedAtMs: 1,
              },
            ],
          }),
        }),
        // Removed while the previous daemon was running.
        partialOutput: { doesPathExist: async () => false },
      },
    )

    await watcher.tickNow()

    expect(notes).toEqual([
      `held on startup — ${WITHDRAWN}`,
    ])
    expect(watcher.getBays()[0].outcome?.detail).toBe(
      WITHDRAWN,
    )
    expect(watcher.getBays()[0].phase).toBe("done")

    await watcher.stop()
  })

  it("leaves a sentence alone when the disk will not answer", async () => {
    const ripper = controllableRipper()
    let nowMs = 1_000_000

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => oneLoadedDrive(),
          runBayRip: ripper.runBayRip,
        }),
        partialOutput: {
          doesPathExist: async () => {
            throw new Error("ESTALE")
          },
        },
        now: () => nowMs,
      },
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: STORED,
    })
    await flush()

    nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
    await watcher.tickNow()
    await flush()

    expect(watcher.getBays()[0].outcome?.detail).toBe(
      STORED,
    )

    await watcher.stop()
  })

  it("⚠️ says it is kept again when the folder is there again", async () => {
    // A destination that was not mounted when the last daemon
    // looked answers "not there" for every folder on it, and the
    // ledger then carries the withdrawn sentence. The next look
    // that finds the folder puts the claim back.
    const notes: string[] = []

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        handlers: {
          onBayNote: (event) => {
            notes.push(event.message)
          },
        },
      },
      {
        ...watcherDeps({
          probeDrives: async () => oneLoadedDrive(),
          runBayRip: async () => {
            throw new Error("a held disc must not rip")
          },
          readLedger: async () => ({
            version: BAY_LEDGER_VERSION,
            hasPriorState: true,
            trayCommands: [],
            records: [
              {
                driveId: SLOT_9,
                phase: "done",
                sizeSectors: BLURAY_SECTORS,
                discName: "PROJECT_BLUE",
                discType: "bluray",
                destinationPath: null,
                jobUuid: LEDGER_JOB_UUID,
                outcome: {
                  kind: "failed",
                  failureReason: "stall_timeout",
                  detail: WITHDRAWN,
                },
                isLoadedDismissed: false,
                updatedAtMs: 1,
              },
            ],
          }),
        }),
        partialOutput: { doesPathExist: async () => true },
      },
    )

    await watcher.tickNow()

    expect(notes).toEqual([`held on startup — ${STORED}`])
    expect(watcher.getBays()[0].outcome?.detail).toBe(
      STORED,
    )

    await watcher.stop()
  })

  it("⚠️ looks again once a look that hung has come back", async () => {
    // One hung `stat` used to be the last look this process ever
    // made: the re-read waited for it for ever, and every later
    // one was skipped as "already in flight". Each wait is
    // bounded now. And while that `stat` is still out, no second
    // one is sent behind it, because each would keep another of
    // the daemon's four file-system threads.
    const ripper = controllableRipper()
    const asked: string[] = []
    let comeBack: (isThere: boolean) => void = () => {}
    let isDiskAnswering = false
    let nowMs = 1_000_000

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      {
        ...watcherDeps({
          probeDrives: async () => oneLoadedDrive(),
          runBayRip: ripper.runBayRip,
        }),
        partialOutput: {
          doesPathExist: async (path) => {
            asked.push(path)

            return isDiskAnswering
              ? false
              : await new Promise<boolean>((resolve) => {
                  comeBack = resolve
                })
          },
          checkTimeoutMs: 20,
        },
        now: () => nowMs,
      },
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: STORED,
    })
    await flush()

    // This look does not come back, and the sentence is left
    // alone.
    nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
    await watcher.tickNow()
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(asked).toHaveLength(1)
    expect(watcher.getBays()[0].outcome?.detail).toBe(
      STORED,
    )

    // The next minutes ask nothing of a disk that still has not
    // answered the first look.
    for (let minute = 0; minute < 3; minute += 1) {
      nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
      await watcher.tickNow()
      await flush()
    }

    expect(asked).toHaveLength(1)
    expect(watcher.getBays()[0].outcome?.detail).toBe(
      STORED,
    )

    // The disk answers that first look at last. A later minute's
    // look is sent, and it finds the folder gone.
    isDiskAnswering = true
    comeBack(false)

    await vi.waitFor(
      async () => {
        nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
        await watcher.tickNow()
        await flush()

        expect(watcher.getBays()[0].outcome?.detail).toBe(
          WITHDRAWN,
        )
      },
      { timeout: 5_000, interval: 25 },
    )

    expect(asked.length).toBeGreaterThan(1)

    await watcher.stop()
  })

  for (const { when, isNextRipOver } of [
    {
      when: "while the next rip runs",
      isNextRipOver: false,
    },
    {
      when: "after the next rip has ended",
      isNextRipOver: true,
    },
  ]) {
    it(`⚠️ writes no old sentence over the bay when the look comes back ${when}`, async () => {
      // The re-read is fired and forgotten, so its answer can
      // arrive after the operator has pressed Try again. The bay
      // then belongs to a newer rip, and the answer is about a
      // sentence that is no longer on it.
      const NEWER =
        "read_errors (exit 1). Partial output KEPT at " +
        "/media/Disc-Rips/.rip-deck-incomplete-" +
        "99999999-9999-4999-8999-999999999999"
      const ripper = controllableRipper()
      const asked: string[] = []
      let comeBack: (isThere: boolean) => void = () => {}
      let nowMs = 1_000_000

      const watcher = startWatcher(
        {
          config: noopConfig,
          governor: createGovernor({
            maxConcurrentRips: 9,
          }),
        },
        {
          ...watcherDeps({
            probeDrives: async () => oneLoadedDrive(),
            runBayRip: ripper.runBayRip,
          }),
          partialOutput: {
            doesPathExist: async (path) => {
              asked.push(path)

              return await new Promise<boolean>(
                (resolve) => {
                  comeBack = resolve
                },
              )
            },
            // The look must still be wanted when it comes back.
            checkTimeoutMs: 30_000,
          },
          now: () => nowMs,
        },
      )

      await watcher.tickNow()
      ripper.finish(SLOT_9, {
        kind: "failed",
        failureReason: "stall_timeout",
        detail: STORED,
      })
      await flush()

      // The look for the first rip's folder goes out.
      nowMs += WATCHER_TUNING.partialOutputRecheckMs + 1
      await watcher.tickNow()
      await flush()

      expect(asked).toEqual([KEPT_PATH])

      // Try again, on the same disc.
      const pressed = await watcher.runTrayCommand({
        request: {
          kind: "rip_bay",
          target: { driveId: SLOT_9 },
          name: null,
        },
      })

      expect(pressed.counts.rip_started).toBe(1)

      if (isNextRipOver) {
        ripper.finish(SLOT_9, {
          kind: "failed",
          failureReason: "read_errors",
          detail: NEWER,
        })
        await flush()
      }

      const before = watcher.getBays()[0]

      // The first folder is gone, and the disk says so only now.
      comeBack(false)
      await flush()

      const bay = watcher.getBays()[0]

      expect(bay.outcome).toEqual(before.outcome)
      expect(bay.lastFinished).toEqual(before.lastFinished)
      expect(bay.phase).toBe(before.phase)
      expect(bay.outcome?.detail ?? null).toBe(
        isNextRipOver ? NEWER : null,
      )

      if (!isNextRipOver) ripper.finish(SLOT_9)

      await watcher.stop()
    })
  }
})

describe("startWatcher stall watchdog", () => {
  const hung = (action: "alert" | "abandon") => ({
    kind: "hung" as const,
    action,
    msSinceProgress: 180_000,
    msSinceEvent: 1_000,
    reason:
      "Still running but no forward progress for 180s.",
  })

  it("puts the watchdog's flag on the bay table and clears it when the rip ends", async () => {
    const ripper = controllableRipper({
      reportsRipStarted: true,
    })
    const onBayTableChanged = vi.fn()
    const onBayNote = vi.fn()
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 1 }),
        handlers: { onBayTableChanged, onBayNote },
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr7",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    await flush()

    const { onLiveness } = ripper.started[0]
    expect(onLiveness).toBeDefined()
    expect(watcher.getBays()[0].phase).toBe("ripping")
    expect(watcher.getBays()[0].stall ?? null).toBeNull()

    onLiveness?.(hung("alert"))

    expect(watcher.getBays()[0].stall).toEqual({
      kind: "hung",
      isAbandoning: false,
      reason:
        "Still running but no forward progress for 180s.",
    })
    expect(onBayTableChanged).toHaveBeenCalledTimes(1)
    expect(onBayNote).toHaveBeenCalledWith({
      driveId: SLOT_9,
      bay: ripper.started[0].bay,
      name: ripper.started[0].name,
      message:
        "stall watchdog: Still running but no forward progress for 180s.",
    })

    // The same reading again is not news for the dashboard.
    onLiveness?.(hung("alert"))
    expect(onBayTableChanged).toHaveBeenCalledTimes(1)

    // Reading normally again clears the flag.
    onLiveness?.({
      kind: "working",
      action: "continue",
      msSinceProgress: 0,
      msSinceEvent: 0,
      reason: "Reading normally.",
    })
    expect(watcher.getBays()[0].stall).toBeNull()

    onLiveness?.(hung("abandon"))
    expect(watcher.getBays()[0].stall?.isAbandoning).toBe(
      true,
    )

    // The ripper is stopping now. Output during the termination
    // grace reads as `hung/alert` again, and must not make Keep
    // trying look possible.
    onLiveness?.(hung("alert"))
    expect(watcher.getBays()[0].stall?.isAbandoning).toBe(
      true,
    )
    onLiveness?.({
      kind: "working",
      action: "continue",
      msSinceProgress: 0,
      msSinceEvent: 0,
      reason: "Reading normally.",
    })
    expect(watcher.getBays()[0].stall?.isAbandoning).toBe(
      true,
    )

    const press = await watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "keep_trying",
    })
    expect(press?.ok).toBe(false)
    expect(watcher.getBays()[0].isKeepTryingRequested).toBe(
      false,
    )
    ripper.finish(SLOT_9, {
      kind: "failed",
      detail: "stall_timeout",
    })
    await flush()

    expect(watcher.getBays()[0].phase).toBe("done")
    expect(watcher.getBays()[0].stall).toBeNull()

    // A reading that lands after the outcome describes a rip
    // that is over, so it must not bring the flag back.
    onLiveness?.(hung("alert"))
    expect(watcher.getBays()[0].stall).toBeNull()

    await watcher.stop()
  })

  it("records Keep trying on a stalled rip", async () => {
    const ripper = controllableRipper({
      reportsRipStarted: true,
    })
    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr7",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    await flush()
    ripper.started[0].onLiveness?.(hung("alert"))

    const result = await watcher.runBayAction?.({
      driveId: SLOT_9,
      action: "keep_trying",
    })

    expect(result?.ok).toBe(true)
    expect(watcher.getBays()[0].isKeepTryingRequested).toBe(
      true,
    )
    // The ripper's watchdog reads the press through this.
    expect(
      ripper.started[0].isKeepTryingRequested?.(),
    ).toBe(true)

    ripper.finish(SLOT_9)
    await watcher.stop()
  })
})

/**
 * `rip_bay` — the operator ripping a held bay from the dashboard.
 *
 * The dead end this closes: a held card told the owner to run
 * `rip-deck rip --bay N --name "…"` and offered ⏏ as its only
 * control — and ⏏ does not un-hold on this rig, because the drives
 * keep reporting the disc after the tray opens. *"I don't have a
 * way to do anything actionable other than eject. Horrible user
 * experience."*
 * ([decision](docs/decisions/2026-07-30-a-held-bay-is-ripped-from-the-dashboard.md))
 *
 * ⚠️ **The first test in this block is the refusal.** This command
 * starts a rip on a drive from outside the poll loop, so the
 * question that matters is not "does it work" but "what can it
 * reach". It must reach nothing a rip already owns.
 */
describe("startWatcher rip_bay", () => {
  const trayRecorder = (isClosingSuccessful = true) => {
    const moved: { action: string; devPath: string }[] = []

    return {
      moved,
      runTray: async (params: {
        action: "open" | "close"
        devPath: string
      }) => {
        moved.push({
          action: params.action,
          devPath: params.devPath,
        })

        return {
          isSuccessful:
            params.action === "close"
              ? isClosingSuccessful
              : true,
          isCommandMissing: false,
          isTimedOut: false,
          exitCode: isClosingSuccessful ? 0 : 1,
          detail:
            params.action === "open"
              ? "opened"
              : isClosingSuccessful
                ? "closed"
                : "CDROMCLOSETRAY: Input/output error",
        }
      },
    }
  }

  /**
   * One bay, ripped once, latched `needs_attention`. The state
   * every test below starts from and the state the owner was
   * looking at.
   */
  const heldTower = async (
    input: {
      maxConcurrentRips?: number
      isClosingSuccessful?: boolean
    } = {},
  ) => {
    const ripper = controllableRipper()
    const tray = trayRecorder(
      input.isClosingSuccessful ?? true,
    )

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({
          maxConcurrentRips: input.maxConcurrentRips ?? 9,
        }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
        runTray: tray.runTray,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9, {
      kind: "needs_attention",
      detail: "could not read a name off this disc.",
    })
    await flush()

    return { watcher, ripper, tray }
  }

  it("⚠️ never starts a second rip on a ripping bay", async () => {
    // The one assertion this command surface is judged on, and the
    // reason `rip_bay` lives on the tray surface at all: it goes
    // through `decideTrayBayAction`'s first branch like every other
    // command, so it is unreachable for a bay a rip owns.
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    await flush()

    // Targeted by drive id: this tower has no registry in these
    // tests, so no bay has a bay number.
    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: "Whatever The Operator Typed",
      },
    })

    expect(report.counts.refused).toBe(1)
    expect(report.counts.rip_started).toBe(0)
    expect(report.bays[0].result).toBe("refused_ripping")
    // One rip, the one the poll loop started. Not two.
    expect(ripper.started).toHaveLength(1)

    ripper.finish(SLOT_9)
    await watcher.stop()
  })

  it("rips a held bay under the name the operator typed", async () => {
    const { watcher, ripper } = await heldTower()

    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: "Amber Harvest - UHD",
      },
    })

    expect(report.is_accepted).toBe(true)
    expect(report.counts.rip_started).toBe(1)
    expect(report.bays[0].result).toBe("rip_started")

    // The name reaches the ripper, which is what makes identify
    // skippable — running it again on a disc it could not name
    // returns the same nothing and holds the bay a second time.
    expect(ripper.started).toHaveLength(2)
    expect(ripper.started[1].explicitName).toBe(
      "Amber Harvest - UHD",
    )

    // And the hold is gone: `applyBayDecision`'s `start` clears the
    // outcome, so the card stops saying "held" the moment the
    // dashboard refetches.
    const bay = watcher
      .getBays()
      .find((b) => b.driveId === SLOT_9)

    expect(bay?.phase).toBe("starting")
    expect(bay?.outcome).toBe(null)

    ripper.finish(SLOT_9)
    await watcher.stop()
  })

  it("re-identifies when no name is given (Try again)", async () => {
    // The other half of the card. A disc held by a transient
    // identify race — which is what latched bay 9 — just needs the
    // read attempted again on a settled disc.
    const { watcher, ripper } = await heldTower()

    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: null,
      },
    })

    expect(report.counts.rip_started).toBe(1)
    expect(ripper.started[1].explicitName).toBe(null)
    expect(report.bays[0].detail).toContain(
      "the disc's own name",
    )

    ripper.finish(SLOT_9)
    await watcher.stop()
  })

  it("closes a tray rip-deck opened before reading the disc", async () => {
    // On this rig an OPEN tray still reports its disc, so nothing
    // upstream can tell — and a held bay has usually been opened by
    // someone trying to un-hold it. Reading an open tray fails in a
    // way that looks like a bad disc.
    const { watcher, ripper, tray } = await heldTower()

    await watcher.runTrayCommand({
      request: {
        kind: "open_bay",
        target: { driveId: SLOT_9 },
      },
    })

    await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: "Amber Harvest - UHD",
      },
    })

    expect(tray.moved).toEqual([
      { action: "open", devPath: "/dev/sr0" },
      { action: "close", devPath: "/dev/sr0" },
    ])
    expect(ripper.started).toHaveLength(2)

    ripper.finish(SLOT_9)
    await watcher.stop()
  })

  it("does not start a rip it cannot close the tray for", async () => {
    const { watcher, ripper, tray } = await heldTower({
      isClosingSuccessful: false,
    })

    await watcher.runTrayCommand({
      request: {
        kind: "open_bay",
        target: { driveId: SLOT_9 },
      },
    })

    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: "Amber Harvest - UHD",
      },
    })

    expect(report.bays[0].result).toBe("failed")
    expect(report.counts.rip_started).toBe(0)
    // No second rip, and no lease taken for one.
    expect(ripper.started).toHaveLength(1)
    expect(tray.moved).toHaveLength(2)

    await watcher.stop()
  })

  it("refuses loudly rather than queueing when every bay is busy", async () => {
    // A button that silently means "in a while" is the other kind
    // of dead end. The governor still has the last word — an
    // operator cannot push a rip past the cap just because he
    // pressed a button rather than inserting a disc.
    //
    // Cap of one, two bays: bay 9 rips (and holds the only lease),
    // bay 8 is held and is the one the operator presses Rip on.
    const ripper = controllableRipper()
    const SLOT_8 = "3-1.1.2.4.4.3"

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 1 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_8,
            kernelName: "sr1",
            sizeSectors: BLURAY_SECTORS,
          }),
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: BLURAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    // Tick once: one of the two takes the single lease. Hold it
    // there and latch the other one.
    await watcher.tickNow()
    await flush()

    const [rippingId] = ripper.started.map(
      (start) => start.driveId,
    )
    const heldId = rippingId === SLOT_9 ? SLOT_8 : SLOT_9

    await watcher.tickNow()
    await flush()

    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: heldId },
        name: "Amber Harvest - UHD",
      },
    })

    expect(report.counts.rip_started).toBe(0)
    expect(report.bays[0].result).toBe("failed")
    expect(report.bays[0].detail).toContain(
      "every rip bay is busy",
    )
    // Still exactly the one rip the governor allowed, and the held
    // bay was not left claimed by a rip that never started.
    expect(ripper.started).toHaveLength(1)
    expect(
      watcher.getBays().find((b) => b.driveId === heldId)
        ?.phase,
    ).not.toBe("starting")

    ripper.finish(rippingId)
    await watcher.stop()
  })

  it("says there is nothing to rip in an empty bay", async () => {
    const ripper = controllableRipper()

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors: EMPTY_TRAY_SECTORS,
          }),
        ],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()

    const report = await watcher.runTrayCommand({
      request: {
        kind: "rip_bay",
        target: { driveId: SLOT_9 },
        name: null,
      },
    })

    expect(report.bays[0].result).toBe("skipped_no_disc")
    expect(report.message).toContain("no disc in this bay")
    expect(ripper.started).toHaveLength(0)

    await watcher.stop()
  })
})

/**
 * `power_off` — cutting mains to the tower from the dashboard.
 *
 * ⚠️ **Every test in this block is about the refusal.** This is
 * the single most destructive thing the command surface can
 * reach: trapping a loaded disc costs a walk downstairs, cutting
 * power mid-rip costs 90 GB and an hour, and those two are not
 * traded off against each other. The owner chose warn-then-power-
 * off for a loaded-but-idle tower, and a running rip is not that
 * case ([decision](docs/decisions/2026-07-30-the-dashboard-can-switch-the-tower-off.md)).
 */
describe("startWatcher power_off", () => {
  const poweredTower = (input: {
    runBayRip: WatcherDeps["runBayRip"]
    sizeSectors?: number
  }) => {
    let powerOffs = 0

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        publishTowerPowerOff: () => {
          powerOffs += 1
        },
      },
      watcherDeps({
        probeDrives: async () => [
          probedDrive({
            driveId: SLOT_9,
            kernelName: "sr0",
            sizeSectors:
              input.sizeSectors ?? BLURAY_SECTORS,
          }),
        ],
        runBayRip: input.runBayRip,
      }),
    )

    return { watcher, powerOffs: () => powerOffs }
  }

  it("⚠️ REFUSES while a bay is ripping, and cuts nothing", () => {
    // `reportsRipStarted` is the whole point of this test, not a
    // detail: without it the fake never calls `onRipStarted`, the
    // bay stays `starting`, and this asserted the refusal for a
    // phase in which NOTHING IS RIPPING — which is the bug the
    // block below covers, passing here for the wrong reason.
    const ripper = controllableRipper({
      reportsRipStarted: true,
    })
    const tower = poweredTower({
      runBayRip: ripper.runBayRip,
    })

    return (async () => {
      await tower.watcher.tickNow()
      await flush()

      const report = await tower.watcher.runTrayCommand({
        request: { kind: "power_off" },
      })

      expect(tower.powerOffs()).toBe(0)
      expect(report.counts.refused).toBe(1)
      expect(report.message).toContain(
        "NOT powering the tower off",
      )
      expect(report.spoken_message).toBe(
        "Not turning the optical ripper tower off. A rip is " +
          "still running, and cutting power now would lose it.",
      )

      ripper.finish(SLOT_9)
      await tower.watcher.stop()
    })()
  })

  it("cuts power for a bay that is only STARTING", () => {
    // ⚠️ Regression, live 2026-08-26. `starting` is settle → type
    // → identify: the ripper child is spawned only after
    // `applyRipStarted` has moved the bay to `ripping`, so a
    // `starting` bay has written nothing and a power cut loses
    // nothing.
    //
    // It had no upper bound either. A wedged USB bus left five
    // bays `starting` for 75 minutes — `identifyDisc` was waiting
    // on a `makemkvcon` that SIGKILL could not reach — and one
    // refused bay refuses the whole press. So the Tower off
    // button, the only control here that clears a wedged bus, was
    // held shut by the wedge, and the owner had to pull the plug.
    const ripper = controllableRipper()
    const tower = poweredTower({
      runBayRip: ripper.runBayRip,
    })

    return (async () => {
      await tower.watcher.tickNow()
      await flush()

      const report = await tower.watcher.runTrayCommand({
        request: { kind: "power_off" },
      })

      expect(tower.powerOffs()).toBe(1)
      expect(report.counts.refused).toBe(0)
      expect(report.message).toContain(
        "Turning the optical ripper tower off",
      )

      ripper.finish(SLOT_9)
      await tower.watcher.stop()
    })()
  })

  it("fails closed when the bus will not answer", () => {
    // A bus we could not read is NOT a bus with nothing running
    // on it. The one input that could refuse this press is
    // missing, so the press is refused rather than guessed.
    let powerOffs = 0

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
        publishTowerPowerOff: () => {
          powerOffs += 1
        },
      },
      watcherDeps({
        probeDrives: () =>
          new Promise<ProbedDrive[]>(() => {
            // Never resolves — the watchdog in `probe()` wins.
          }),
        runBayRip: async () => {
          throw new Error("no rip may start in this test")
        },
      }),
    )

    return (async () => {
      const report = await watcher.runTrayCommand({
        request: { kind: "power_off" },
      })

      expect(powerOffs).toBe(0)
      expect(report.counts.failed).toBe(1)
      expect(report.message).toContain(
        "was NOT powered off",
      )

      await watcher.stop()
    })()
  })

  it("warns about the discs it is about to trap, then goes", async () => {
    // The owner's own call when asked: he knows what is in his
    // tower, and a control that argues with him about a
    // reversible, self-inflicted inconvenience is the held-card
    // defect again. A RUNNING RIP is the case that is refused
    // instead, and it is refused above.
    const ripper = controllableRipper()
    const tower = poweredTower({
      runBayRip: ripper.runBayRip,
    })

    await tower.watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    const report = await tower.watcher.runTrayCommand({
      request: { kind: "power_off" },
    })

    expect(tower.powerOffs()).toBe(1)
    expect(report.is_accepted).toBe(true)
    expect(report.message).toContain(
      "Turning the optical ripper tower off",
    )
    expect(report.message).toContain(
      "1 disc is still loaded",
    )
    expect(report.message).toContain(
      "will not open its tray",
    )

    await tower.watcher.stop()
  })

  it("says nothing about discs when there are none", async () => {
    const tower = poweredTower({
      sizeSectors: EMPTY_TRAY_SECTORS,
      runBayRip: async () => {
        throw new Error("no rip may start in this test")
      },
    })

    await tower.watcher.tickNow()

    const report = await tower.watcher.runTrayCommand({
      request: { kind: "power_off" },
    })

    expect(tower.powerOffs()).toBe(1)
    expect(report.message).toBe(
      "Turning the optical ripper tower off.",
    )
    expect(report.spoken_message).toBe(
      "Turning the optical ripper tower off.",
    )

    await tower.watcher.stop()
  })

  it("remembers what is loaded after the drives go away", async () => {
    // ⚠️ The reminder's whole reason for existing. Once the tower
    // is off there is nothing to probe — but `tickNow` KEEPS a bay
    // whose drive left the bus, and the sighting keeps its bay
    // and label, so the answer outlives the power.
    const ripper = controllableRipper()
    let isTowerOn = true

    const watcher = startWatcher(
      {
        config: noopConfig,
        governor: createGovernor({ maxConcurrentRips: 9 }),
      },
      watcherDeps({
        probeDrives: async () =>
          isTowerOn
            ? [
                probedDrive({
                  driveId: SLOT_9,
                  kernelName: "sr0",
                  sizeSectors: BLURAY_SECTORS,
                }),
              ]
            : [],
        runBayRip: ripper.runBayRip,
      }),
    )

    await watcher.tickNow()
    ripper.finish(SLOT_9)
    await flush()

    expect(watcher.getLoadedDiscs().count).toBe(1)
    expect(watcher.getLoadedDiscs().isTowerOn).toBe(true)

    // The switch flips. Every drive leaves the bus.
    isTowerOn = false
    await watcher.tickNow()

    const loaded = watcher.getLoadedDiscs()

    expect(loaded.count).toBe(1)
    expect(loaded.isTowerOn).toBe(false)
    expect(loaded.message).toContain("The tower is off")

    await watcher.stop()
  })
})
