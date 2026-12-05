import { mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import {
  createDisconnectWindow,
  DISCONNECT_WINDOW_MS,
} from "../health/disconnectWindow.ts"
import { BAY_LEDGER_VERSION } from "./bayLedger.ts"
import type { EventLog } from "./eventLog.ts"
import { createGovernor } from "./governor.ts"
import {
  runRipJob,
  TERMINATION_GRACE_MS,
} from "./ripJob.ts"
import {
  createWatcherConfig,
  defaultWatcherDeps,
  startWatcher,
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
}) => {
  // The rip records its drive on its lost-drive line, then again
  // as the settle wait starts, which arms its timer in that same
  // turn.
  const window = createDisconnectWindow()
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
  const eventLog: EventLog = {
    write: (line) => {
      lines.push(line)

      if (line.startsWith("[rip-deck] result="))
        written.resolve()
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
    resultLine,
    placedAtMonoMs,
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

    await vi.advanceTimersByTimeAsync(2)
    await placed

    // Placed only once the clock was past the event's cutoff.
    expect(placedAtMonoMs).toHaveLength(1)
    expect(
      (placedAtMonoMs[0] ?? 0) - settledFromMonoMs,
    ).toBeGreaterThan(DISCONNECT_WINDOW_MS)

    await written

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
    const {
      rip,
      resultLine,
      placedAtMonoMs,
      written,
      closing,
    } = startLostDriveRip({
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
      // seal wrote its result and is closing its log.
      await written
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
