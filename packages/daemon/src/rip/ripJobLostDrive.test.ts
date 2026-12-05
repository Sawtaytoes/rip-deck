import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
} from "@rip-deck/contracts"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { handleHistoryList } from "../api/historyEndpoint.ts"
import {
  createDisconnectWindow,
  DISCONNECT_WINDOW_MS,
} from "../health/disconnectWindow.ts"
import { HUB_DISCONNECT_KEY_VERDICT_MESSAGE } from "../health/engine.ts"
import { computedVerdictPath } from "../health/sampleStore.ts"
import { BAY_LEDGER_VERSION } from "./bayLedger.ts"
import type { EventLog } from "./eventLog.ts"
import { createGovernor } from "./governor.ts"
import {
  appendRipHistoryBatch,
  RIP_HISTORY_VERSION,
  ripHistoryPath,
} from "./ripHistory.ts"
import {
  runRipJob,
  TERMINATION_GRACE_MS,
} from "./ripJob.ts"
import {
  createWatcherConfig,
  defaultWatcherDeps,
  describeRipOutcome,
  startWatcher,
  VOLUME_KEY_UNKNOWN_SENTENCE,
} from "./watcher.ts"

/**
 * A rip whose drive leaves the USB bus, through the supervisor.
 *
 * The stand-in for makemkvcon names its drive, then logs MakeMKV's
 * own lost-drive line, with a made-up file and offset. The
 * timers and the monotonic clock are fake, so the 30-second wait
 * for the drive's event to close takes no real time.
 */
const LOST_DRIVE_LINE =
  "MSG:2003,16777216,3,\"Error 'Posix error - No such device' " +
  "occurred while reading '/BDMV/STREAM/00005.m2ts' at offset " +
  "'50331648'\",\"Error '%1' occurred while reading '%2' at " +
  'offset \'%3\'","Posix error - No such device",' +
  '"/BDMV/STREAM/00005.m2ts","50331648"'

const DRIVE_LINE =
  'DRV:0,2,999,12,"BD-RE","LABEL","/dev/null"'

const testState = { rootPath: "", originalHome: "" }

beforeEach(async () => {
  testState.rootPath = await mkdtemp(
    join(tmpdir(), "rip-deck-lost-drive-"),
  )
  testState.originalHome = process.env.HOME ?? ""
  process.env.HOME = join(testState.rootPath, "home")
  await mkdir(join(testState.rootPath, "rips"))
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  })
})

afterEach(async () => {
  vi.useRealTimers()
  process.env.HOME = testState.originalHome
  await rm(testState.rootPath, { recursive: true })
})

/**
 * Let real I/O run for a while, with the fake clock standing
 * still. Used only to give a wrong result the chance to show: a
 * slow machine can make it miss one, never fail a right one.
 */
const drainIo = async () => {
  for (let turn = 0; turn < 500; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** A promise, and the function that resolves it. */
const deferred = () => {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((onResolve) => {
    resolve = onResolve
  })

  return { promise, resolve }
}

const startLostDriveRip = (signals: {
  signal: AbortSignal
  shutdownSignal?: AbortSignal
  onLostDrive: () => void
  /** Holds the seal open until it resolves. */
  closeLog?: () => Promise<void>
  /** The child's script, when not the lost-drive one. */
  script?: string
  readPhysicalHubChain?: () => Promise<string[]>
  /** The settle wait has armed its timer. */
  onSettling?: () => void
  /** Other drives already in the window when the rip starts. */
  peers?: Parameters<
    ReturnType<typeof createDisconnectWindow>["record"]
  >[0][]
}) => {
  // The rip records its drive on its lost-drive line, then again
  // as the settle wait starts, which arms its timer in that same
  // turn.
  const window = createDisconnectWindow()

  for (const peer of signals.peers ?? [])
    window.record(peer)

  let recordCount = 0
  // When the wait ended and the job was placed, on the fake clock.
  const placedAtMonoMs: number[] = []
  const placed = deferred()
  const written = deferred()
  const closing = deferred()
  const disconnectWindow = {
    ...window,
    placementOf: (
      disconnect: Parameters<typeof window.placementOf>[0],
    ) => {
      placedAtMonoMs.push(performance.now())
      placed.resolve()

      return window.placementOf(disconnect)
    },
    record: (
      disconnect: Parameters<typeof window.record>[0],
    ) => {
      window.record(disconnect)
      recordCount += 1

      if (recordCount === 2) signals.onSettling?.()
    },
  }
  const lines: string[] = []
  // When the result line was written, on the fake clock.
  const writtenAtMonoMs: number[] = []
  const eventLog: EventLog = {
    write: (line) => {
      lines.push(line)

      if (line.startsWith("[rip-deck] result=")) {
        writtenAtMonoMs.push(performance.now())
        written.resolve()
      }
    },
    close: async () => {
      closing.resolve()
      await signals.closeLog?.()
    },
  }
  const rip = runRipJob(
    {
      driveId: "6-3.1.2.1",
      devPath: "/dev/null",
      discIndex: 0,
      jobUuid: "00000000-0000-4000-8000-000000000001",
      discBytes: 1,
      destinationRoot: join(testState.rootPath, "rips"),
      folderName: "[BACKUP] TEST",
      stateDir: join(testState.rootPath, "state"),
      makemkv: {
        command: "sh",
        prefixArgs: [
          "-c",
          signals.script ??
            `printf '%s\\n%s\\n' '${DRIVE_LINE}' '${LOST_DRIVE_LINE.replaceAll("'", "'\\''")}'`,
        ],
        wrapperArgs: null,
      },
      isolation: null,
      eventLog,
      signal: signals.signal,
      ...(signals.shutdownSignal === undefined
        ? {}
        : { shutdownSignal: signals.shutdownSignal }),
      disconnectWindow,
      readPhysicalHubChain:
        signals.readPhysicalHubChain ?? (async () => []),
    },
    {
      onEvent: (event) => {
        if (event.type === "MSG" && event.code === 2003) {
          signals.onLostDrive()
        }
      },
    },
  )
  const resultLine = () =>
    lines.find((line) =>
      line.startsWith("[rip-deck] result="),
    )

  return {
    rip,
    window,
    lines,
    resultLine,
    placedAtMonoMs,
    writtenAtMonoMs,
    placed: placed.promise,
    written: written.promise,
    closing: closing.promise,
  }
}

describe("a rip whose drive left the USB bus, cancelled during its wait", () => {
  it("returns at once, and is judged when its event closes", async () => {
    const cancel = new AbortController()
    const settling = deferred()
    const {
      rip,
      resultLine,
      placedAtMonoMs,
      writtenAtMonoMs,
      placed,
      written,
    } = startLostDriveRip({
      signal: cancel.signal,
      onLostDrive: () => {},
      onSettling: settling.resolve,
    })

    // Cancelled once the wait has armed its timer and listeners.
    await settling.promise

    const settledFromMonoMs = performance.now()

    cancel.abort()

    const result = await rip

    expect(result.hasDriveDisappeared).toBe(true)

    // Not placed, so not judged: its event is still open.
    await vi.advanceTimersByTimeAsync(
      DISCONNECT_WINDOW_MS - 1,
    )

    expect(placedAtMonoMs).toEqual([])
    expect(writtenAtMonoMs).toEqual([])

    await vi.advanceTimersByTimeAsync(2)
    await placed

    // Placed only once the clock was past the event's cutoff.
    expect(placedAtMonoMs).toHaveLength(1)
    expect(
      (placedAtMonoMs[0] ?? 0) - settledFromMonoMs,
    ).toBeGreaterThan(DISCONNECT_WINDOW_MS)

    await written

    // Written only once the clock was past the cutoff, too.
    expect(writtenAtMonoMs).toHaveLength(1)
    expect(
      (writtenAtMonoMs[0] ?? 0) - settledFromMonoMs,
    ).toBeGreaterThan(DISCONNECT_WINDOW_MS)
    expect(resultLine()).toMatch(/reason=drive_disappeared/)
  })
})

describe("a rip whose drive left the USB bus, when the daemon stops", () => {
  it("is judged at once, and leaves no wait running", async () => {
    const cancel = new AbortController()
    const shutdown = new AbortController()
    const { rip, resultLine } = startLostDriveRip({
      signal: cancel.signal,
      shutdownSignal: shutdown.signal,
      // The daemon's stop: the shutdown first, then every rip.
      onLostDrive: () => {
        shutdown.abort()
        cancel.abort()
      },
    })

    const result = await rip

    expect(result.hasDriveDisappeared).toBe(true)
    // Judged before the rip returned, with no time passing.
    expect(resultLine()).toMatch(/reason=cancelled/)

    // Only the kill escalation of the cancel is left, and it is
    // unref'd. Past it, nothing is waiting.
    await vi.advanceTimersByTimeAsync(TERMINATION_GRACE_MS)

    expect(TERMINATION_GRACE_MS).toBeLessThan(
      DISCONNECT_WINDOW_MS,
    )
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("a rip whose drive left the USB bus, and that exited 0", () => {
  it("does not walk the output for a verdict the lost drive already decided", async () => {
    const settling = deferred()
    const { rip } = startLostDriveRip({
      signal: new AbortController().signal,
      onLostDrive: () => {},
      onSettling: settling.resolve,
    })

    await settling.promise
    await vi.advanceTimersByTimeAsync(
      DISCONNECT_WINDOW_MS + 1,
    )

    const result = await rip

    expect(result.failureReason).toBe("drive_disappeared")
    // The walk would have said that nothing was written.
    expect(result.verificationFailure).toBeNull()
  })
})

describe("a rip cancelled earlier, when the daemon stops", () => {
  it("is waited for by the watcher's stop until its seal has finished", async () => {
    const cancel = new AbortController()
    const shutdown = new AbortController()
    const settling = deferred()
    const heldLog = deferred()
    const { rip, resultLine, placedAtMonoMs, closing } =
      startLostDriveRip({
        signal: cancel.signal,
        shutdownSignal: shutdown.signal,
        onLostDrive: () => {},
        onSettling: settling.resolve,
        closeLog: () => heldLog.promise,
      })

    try {
      await settling.promise
      cancel.abort()
      await rip

      // The cancel returned first, and its seal waits for the event.
      expect(placedAtMonoMs).toEqual([])

      const watcher = startWatcher(
        {
          config: createWatcherConfig({
            RIP_DECK_STATE_DIR: join(
              testState.rootPath,
              "state",
            ),
          }),
          governor: createGovernor({
            maxConcurrentRips: 1,
          }),
        },
        {
          ...defaultWatcherDeps,
          probeDrives: async () => [],
          loadRegistry: async () => ({
            towerRootPortPath: "",
            entries: [],
          }),
          readLedger: async () => ({
            version: BAY_LEDGER_VERSION,
            records: [],
            trayCommands: [],
            hasPriorState: true,
          }),
          writeLedger: async () => {},
          appendHistory: async () => {},
        },
      )
      let isStopped = false

      // The daemon's stop: its shutdown signal, then the watcher.
      shutdown.abort()

      const stopping = watcher.stop().then(() => {
        isStopped = true
      })

      // The shutdown ended the wait, with no time passing, and the
      // seal is closing its log. It writes its result before that,
      // so the line is there now; awaiting the close, not the line,
      // cannot hang while the log is held.
      await closing

      expect(resultLine()).toMatch(
        /reason=drive_disappeared/,
      )

      // The stop waits for that seal.
      await drainIo()

      expect(isStopped).toBe(false)

      heldLog.resolve()
      await stopping

      expect(isStopped).toBe(true)
    } finally {
      heldLog.resolve()
    }
  })
})

describe("a rip cancelled while it is still starting", () => {
  it("never starts makemkvcon", async () => {
    const cancel = new AbortController()
    const markerPath = join(testState.rootPath, "spawned")
    let finishRead: (chain: string[]) => void = () => {}
    let onRead: () => void = () => {}
    const isReading = new Promise<void>((resolve) => {
      onRead = resolve
    })
    const { rip } = startLostDriveRip({
      signal: cancel.signal,
      onLostDrive: () => {},
      script: `touch '${markerPath}'`,
      readPhysicalHubChain: () => {
        onRead()

        return new Promise<string[]>((resolve) => {
          finishRead = resolve
        })
      },
    })

    // The daemon stops while the topology read is pending.
    await isReading
    cancel.abort()
    finishRead([])

    const result = await rip

    expect(result.termination).toBe("cancelled_by_operator")
    expect(result.exitCode).toBeNull()
    await expect(stat(markerPath)).rejects.toThrow(/ENOENT/)
  })
})

/** A stand-in for makemkvcon that prints these lines and exits 0. */
const printing = (lines: string[]) =>
  `printf '%s\\n' ${lines
    .map((line) => `'${line.replaceAll("'", "'\\''")}'`)
    .join(" ")}`

const VOLUME_KEY_UNKNOWN_LINE =
  'MSG:3303,0,0,"The volume key is unknown for this disc - ' +
  'video can\'t be decrypted","The volume key is unknown ' +
  "for this disc - video can't be decrypted\""

const BACKUP_FAILED_LINE =
  'MSG:5069,128,0,"Backup failed","Backup failed"'

const KEY_EXPIRED_LINE =
  'MSG:5021,0,0,"The MakeMKV trial period has expired.",' +
  '"%1","expired"'

describe("a disc MakeMKV could not decrypt, through the supervisor", () => {
  it.each([
    "while its log is held",
    "after a cancel",
  ] as const)(
    "keeps MakeMKV's key first when a peer reports it expired %s",
    async (when) => {
      // The peer's expired key arrives after this job was placed:
      // while the seal still writes, or before a cancel returns
      // unsealed. The live event knows it; so must the outcome.
      const cancel = new AbortController()
      const settling = deferred()
      const release = deferred()
      const peer = {
        driveId: "6-3.1.2.2",
        usbPortPath: "6-3.1.2.2",
        atMs: Date.now(),
        atMonoMs: performance.now(),
        jobId: "job-peer",
      }
      const { rip, window, closing } = startLostDriveRip({
        signal: cancel.signal,
        onLostDrive: () => {},
        onSettling: settling.resolve,
        closeLog: () => release.promise,
        readPhysicalHubChain: async () => [
          "6-3",
          "6-3.1",
          "6-3.1.2",
        ],
        peers: [peer],
        script: printing([
          DRIVE_LINE,
          VOLUME_KEY_UNKNOWN_LINE,
          LOST_DRIVE_LINE,
        ]),
      })

      await settling.promise

      if (when === "after a cancel") {
        window.record({ ...peer, hasKeyExpired: true })
        cancel.abort()
      } else {
        await vi.advanceTimersByTimeAsync(
          DISCONNECT_WINDOW_MS + 1,
        )
        await closing
        window.record({ ...peer, hasKeyExpired: true })
      }

      release.resolve()

      const result = await rip

      expect(result.failureReason).toBe(
        "volume_key_unknown",
      )
      expect(result.hasPeerKeyExpired).toBe(true)
      expect(
        describeRipOutcome({
          result,
          destinationPath: join(testState.rootPath, "rips"),
        }).detail,
      ).toContain(KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION)

      // Let a detached seal finish before the test ends.
      await vi.advanceTimersByTimeAsync(
        DISCONNECT_WINDOW_MS + 1,
      )
    },
  )

  it("puts MakeMKV's key first in the saved outcome when a peer's key expires after a cancel returned", async () => {
    // The operator cancels during the wait, and the rip returns
    // with its outcome. Then a peer reports an expired key before
    // the detached seal places the job. With no live event left,
    // History reads the saved verdict and outcome, gate shut.
    const cancel = new AbortController()
    const settling = deferred()
    const peer = {
      driveId: "6-3.1.2.2",
      usbPortPath: "6-3.1.2.2",
      atMs: Date.now(),
      atMonoMs: performance.now(),
      jobId: "job-peer",
    }
    const { rip, window, placed, written } =
      startLostDriveRip({
        signal: cancel.signal,
        onLostDrive: () => {},
        onSettling: settling.resolve,
        readPhysicalHubChain: async () => [
          "6-3",
          "6-3.1",
          "6-3.1.2",
        ],
        peers: [peer],
        script: printing([
          DRIVE_LINE,
          VOLUME_KEY_UNKNOWN_LINE,
          LOST_DRIVE_LINE,
        ]),
      })

    await settling.promise
    cancel.abort()

    const result = await rip
    const outcome = describeRipOutcome({
      result,
      destinationPath: join(testState.rootPath, "rips"),
    })

    // Written before the peer's report, so without the key.
    expect(result.hasPeerKeyExpired).toBe(false)
    expect(outcome.detail).toContain(
      KEY_DATABASE_RESET_INSTRUCTION,
    )

    window.record({ ...peer, hasKeyExpired: true })
    await vi.advanceTimersByTimeAsync(
      DISCONNECT_WINDOW_MS + 1,
    )
    await placed
    await written
    await drainIo()

    const stateDir = join(testState.rootPath, "state")
    const jobUuid = "00000000-0000-4000-8000-000000000001"
    const saved = JSON.parse(
      await readFile(
        computedVerdictPath(stateDir, jobUuid),
        "utf8",
      ),
    ) as { verdict: { kind: string; message: string } }

    // The seal knows the peer's key expired.
    expect(saved.verdict.kind).toBe("hub_fault")
    expect(saved.verdict.message).toBe(
      HUB_DISCONNECT_KEY_VERDICT_MESSAGE,
    )

    await appendRipHistoryBatch({
      path: ripHistoryPath(stateDir),
      records: [
        {
          v: RIP_HISTORY_VERSION,
          jobUuid,
          driveId: "6-3.1.2.1",
          bay: 1,
          bayName: "Bay 1",
          discName: "TEST",
          discType: "uhd",
          destinationPath: null,
          sizeSectors: null,
          startedAtMs: Date.now() - 60_000,
          finishedAtMs: Date.now(),
          outcome,
          source: "live",
        },
      ],
    })

    const listed = await handleHistoryList({
      stateDir,
      params: new URLSearchParams(),
      readLogExists: async () => false,
    })

    if (!("rips" in listed.payload)) {
      throw new Error(listed.payload.msg)
    }

    const detail =
      listed.payload.rips[0]?.outcome_detail ?? ""

    expect(detail).toContain(
      KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
    )
    expect(detail).not.toContain(
      KEY_DATABASE_RESET_INSTRUCTION,
    )
  })

  it("keeps MakeMKV's key first in its outcome when a peer's key expired", async () => {
    // Another drive of the event reported an expired key. The
    // outcome says so for this bay too, so it survives a restart.
    const settling = deferred()
    const { rip } = startLostDriveRip({
      signal: new AbortController().signal,
      onLostDrive: () => {},
      onSettling: settling.resolve,
      // Both drives under one made-up hub.
      readPhysicalHubChain: async () => [
        "6-3",
        "6-3.1",
        "6-3.1.2",
      ],
      peers: [
        {
          driveId: "6-3.1.2.2",
          usbPortPath: "6-3.1.2.2",
          atMs: Date.now(),
          atMonoMs: performance.now(),
          jobId: "job-peer",
          hasKeyExpired: true,
        },
      ],
      script: printing([
        DRIVE_LINE,
        VOLUME_KEY_UNKNOWN_LINE,
        LOST_DRIVE_LINE,
      ]),
    })

    await settling.promise
    await vi.advanceTimersByTimeAsync(
      DISCONNECT_WINDOW_MS + 1,
    )

    const result = await rip
    const outcome = describeRipOutcome({
      result,
      destinationPath: join(testState.rootPath, "rips"),
    })

    expect(result.failureReason).toBe("volume_key_unknown")
    expect(result.hasPeerKeyExpired).toBe(true)
    expect(outcome.detail).toContain(
      `${KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION} when the ` +
        "drive is back",
    )
  })

  it("fails as volume_key_unknown without walking a missing destination", async () => {
    const { rip } = startLostDriveRip({
      signal: new AbortController().signal,
      onLostDrive: () => {},
      script: printing([
        DRIVE_LINE,
        VOLUME_KEY_UNKNOWN_LINE,
        BACKUP_FAILED_LINE,
      ]),
    })

    const result = await rip
    const outcome = describeRipOutcome({
      result,
      destinationPath: join(testState.rootPath, "rips"),
    })

    expect(result.exitCode).toBe(0)
    expect(result.failureReason).toBe("volume_key_unknown")
    // The walk would have said that nothing was written.
    expect(result.verificationFailure).toBeNull()
    expect(outcome.detail).toContain(
      VOLUME_KEY_UNKNOWN_SENTENCE,
    )
    expect(outcome.detail).not.toContain(
      "nothing was written",
    )
  })

  it("keeps another drive's missing key off this bay's outcome", async () => {
    // MakeMKV opened another drive; its disc's MSG:3303 arrives
    // in the same write as the row that proves it.
    const { rip, lines } = startLostDriveRip({
      signal: new AbortController().signal,
      onLostDrive: () => {},
      script: printing([
        DRIVE_LINE.replace("/dev/null", "/dev/sr9"),
        VOLUME_KEY_UNKNOWN_LINE,
        BACKUP_FAILED_LINE,
      ]),
    })

    const result = await rip
    const outcome = describeRipOutcome({
      result,
      destinationPath: join(testState.rootPath, "rips"),
    })

    expect(result.failureReason).toBe("wrong_drive")
    expect(result.wrongDriveDevPath).toBe("/dev/sr9")
    expect(result.hasVolumeKeyUnknown).toBe(false)
    expect(outcome.detail).not.toContain(
      KEY_DATABASE_RESET_INSTRUCTION,
    )
    // The raw log keeps what MakeMKV said.
    expect(lines).toContain(VOLUME_KEY_UNKNOWN_LINE)
  })

  it("tells the operator to refresh MakeMKV's key, then update the key database, when both keys failed", async () => {
    const { rip } = startLostDriveRip({
      signal: new AbortController().signal,
      onLostDrive: () => {},
      script: printing([
        DRIVE_LINE,
        KEY_EXPIRED_LINE,
        VOLUME_KEY_UNKNOWN_LINE,
        BACKUP_FAILED_LINE,
      ]),
    })

    const result = await rip
    const outcome = describeRipOutcome({
      result,
      destinationPath: join(testState.rootPath, "rips"),
    })

    expect(result.failureReason).toBe("key_expired")
    expect(result.hasVolumeKeyUnknown).toBe(true)
    // With the gate shut, this is all the card says.
    expect(outcome.detail).toContain(
      KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
    )
    expect(outcome.detail).not.toContain(
      "nothing was written",
    )
  })
})
