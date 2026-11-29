import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  buildTrayArgs,
  defaultTrayDeps,
  resolveEjectCommand,
  runTrayCommand,
  TRAY_TUNING,
  type TrayDeps,
  type TrayProcessResult,
} from "./tray.ts"

/**
 * Moving a tray.
 *
 * The assertions that matter here are the failure ones. A tray
 * command that reports success it did not have is worse than one
 * that fails: the operator walks to the tower expecting an open
 * drawer, and the deployed image — which has no `eject` binary
 * until it is rebuilt — is exactly the case that would produce
 * that.
 */

const fakeDeps = (input: {
  result?: TrayProcessResult
  isNeverSettling?: boolean
  onKill?: () => void
  onRelease?: () => void
  onSpawn?: (params: {
    command: string
    args: string[]
  }) => void
}): TrayDeps => ({
  startProcess: (params) => {
    input.onSpawn?.(params)

    return {
      kill: () => input.onKill?.(),
      release: () => input.onRelease?.(),
      settled:
        input.isNeverSettling === true
          ? new Promise<TrayProcessResult>(() => {})
          : Promise.resolve(
              input.result ?? {
                exitCode: 0,
                stderr: "",
                spawnErrorCode: null,
              },
            ),
    }
  },
})

/**
 * A child in an uninterruptible kernel wait, as a fake.
 *
 * `kill` is delivered and does NOTHING, which is what SIGKILL does
 * to a process the kernel holds in D state. `letGo` is the drive
 * leaving the bus: the only event that ends such a wait.
 */
const unkillableDeps = () => {
  let killCount = 0
  let releaseCount = 0
  let letGo = (): void => {}

  const settled = new Promise<TrayProcessResult>(
    (resolve) => {
      letGo = () =>
        resolve({
          exitCode: null,
          stderr: "",
          spawnErrorCode: null,
        })
    },
  )

  const deps: TrayDeps = {
    startProcess: () => ({
      kill: () => {
        killCount += 1
      },
      release: () => {
        releaseCount += 1
      },
      settled,
    }),
  }

  return {
    deps,
    letGo: () => letGo(),
    getKillCount: () => killCount,
    getReleaseCount: () => releaseCount,
  }
}

describe("resolveEjectCommand", () => {
  it("defaults to the bare binary", () => {
    expect(resolveEjectCommand(undefined)).toEqual({
      command: "eject",
      prefixArgs: [],
    })
  })

  it("keeps a wrapper's args in front", () => {
    // The same seam `RIP_DECK_MAKEMKVCON` has, and for the same
    // reason: pointing this at another container must not need
    // a rebuild.
    expect(
      resolveEjectCommand("docker exec rip-deck eject"),
    ).toEqual({
      command: "docker",
      prefixArgs: ["exec", "rip-deck", "eject"],
    })
  })
})

describe("buildTrayArgs", () => {
  it("opens with --cdrom and closes with --trayclose", () => {
    expect(
      buildTrayArgs({
        action: "open",
        devPath: "/dev/sr3",
      }),
    ).toEqual(["--cdrom", "/dev/sr3"])

    expect(
      buildTrayArgs({
        action: "close",
        devPath: "/dev/sr3",
      }),
    ).toEqual(["--trayclose", "/dev/sr3"])
  })

  it("never passes -n, -T or -m", () => {
    // `-n` is --noop (moves nothing), `-T` is toggle (would
    // close a tray we were asked to open). Both are one
    // keystroke from the flags we do want.
    const args = [
      ...buildTrayArgs({
        action: "open",
        devPath: "/dev/sr0",
      }),
      ...buildTrayArgs({
        action: "close",
        devPath: "/dev/sr0",
      }),
    ]

    expect(args).not.toContain("-n")
    expect(args).not.toContain("-T")
    expect(args).not.toContain("-m")
  })
})

describe("runTrayCommand", () => {
  it("spawns the wrapper prefix before the tray args", async () => {
    const spawned: { command: string; args: string[] }[] =
      []

    await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(
          "docker exec rip-deck eject",
        ),
      },
      fakeDeps({
        onSpawn: (params) => {
          spawned.push(params)
        },
      }),
    )

    expect(spawned).toEqual([
      {
        command: "docker",
        args: [
          "exec",
          "rip-deck",
          "eject",
          "--cdrom",
          "/dev/sr3",
        ],
      },
    ])
  })

  it("names a missing eject binary as a DEPLOYMENT fault", async () => {
    // The whole point of `isCommandMissing`. No `node:24-*-slim`
    // base carries `eject`; the Dockerfile installs it, and the
    // deployed image has had it since 0.7.x. This is what any
    // image built WITHOUT that line does — and "eject: not
    // found" would send someone to the tower to look at a drive
    // that is fine.
    const result = await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
      },
      fakeDeps({
        result: {
          exitCode: null,
          stderr: "spawn eject ENOENT",
          spawnErrorCode: "ENOENT",
        },
      }),
    )

    expect(result.isSuccessful).toBe(false)
    expect(result.isCommandMissing).toBe(true)
    expect(result.detail).toContain("rebuilding")
  })

  it("reports a non-zero exit with eject's own words", async () => {
    const result = await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
      },
      fakeDeps({
        result: {
          exitCode: 1,
          stderr: "eject: /dev/sr3: unable to eject\n",
          spawnErrorCode: null,
        },
      }),
    )

    expect(result.isSuccessful).toBe(false)
    expect(result.isCommandMissing).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.detail).toContain("unable to eject")
  })

  it("gives up on a drive that never answers, and kills it", async () => {
    // A drive wedged in SCSI error recovery blocks for up to
    // 600 s. The operator gets an answer in twenty milliseconds
    // instead, which is the difference between a reported
    // failure and a button that appears to do nothing.
    let isKilled = false

    const result = await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
        timeoutMs: 20,
      },
      fakeDeps({
        isNeverSettling: true,
        onKill: () => {
          isKilled = true
        },
      }),
    )

    expect(result.isTimedOut).toBe(true)
    expect(result.isSuccessful).toBe(false)
    expect(isKilled).toBe(true)
  })

  it("returns when the child never exits and ignores SIGKILL", async () => {
    // The 2026-09-11 failure. A drive in SCSI error recovery held
    // `eject` in an uninterruptible wait; SIGKILL was sent and did
    // nothing. The command must still answer, must let go of the
    // child, and must SAY that a child was left behind — the
    // watcher frees the drive from that report.
    const child = unkillableDeps()

    const result = await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
        timeoutMs: 20,
        killGraceMs: 20,
      },
      child.deps,
    )

    expect(result.isSuccessful).toBe(false)
    expect(result.isTimedOut).toBe(true)
    expect(child.getKillCount()).toBe(1)
    expect(child.getReleaseCount()).toBe(1)
    expect(result.stuckChild).toBeDefined()
    expect(result.detail).toContain(
      "stuck inside the kernel",
    )
  })

  it("reports the stuck child's exit when the kernel lets go", async () => {
    const child = unkillableDeps()

    const result = await runTrayCommand(
      {
        action: "close",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
        timeoutMs: 20,
        killGraceMs: 20,
      },
      child.deps,
    )

    let hasExited = false
    void result.stuckChild?.exited.then(() => {
      hasExited = true
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(hasExited).toBe(false)

    child.letGo()
    await result.stuckChild?.exited

    expect(hasExited).toBe(true)
  })

  it("does not call a child stuck when the kill lands in the grace", async () => {
    // A slow drive is not a wedged one. The child here dies as
    // soon as it is killed, so nothing is released and nothing is
    // reported for the watcher to reset.
    let resolveSettled: (
      result: TrayProcessResult,
    ) => void = () => {}
    let releaseCount = 0

    const result = await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
        timeoutMs: 20,
        killGraceMs: 2_000,
      },
      {
        startProcess: () => ({
          kill: () =>
            resolveSettled({
              exitCode: null,
              stderr: "",
              spawnErrorCode: null,
            }),
          release: () => {
            releaseCount += 1
          },
          settled: new Promise<TrayProcessResult>(
            (resolve) => {
              resolveSettled = resolve
            },
          ),
        }),
      },
    )

    expect(result.isTimedOut).toBe(true)
    expect(result.stuckChild).toBeUndefined()
    expect(releaseCount).toBe(0)
    expect(result.detail).not.toContain("stuck")
  })

  it("abandons a command in flight when the daemon stops", async () => {
    // Shutdown must not wait out a 20-second watchdog: a container
    // runtime sends SIGKILL after ten.
    const child = unkillableDeps()
    const shutdown = new AbortController()

    const pending = runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
        timeoutMs: 60_000,
        killGraceMs: 20,
        signal: shutdown.signal,
      },
      child.deps,
    )

    shutdown.abort()

    const result = await pending

    expect(result.isSuccessful).toBe(false)
    // Not a timeout: the drive was never given its 20 seconds.
    expect(result.isTimedOut).toBe(false)
    expect(result.detail).toContain("shutting down")
    expect(child.getKillCount()).toBe(1)
    expect(result.stuckChild).toBeDefined()
  })

  it("spawns nothing once the daemon is already stopping", async () => {
    const shutdown = new AbortController()
    shutdown.abort()

    let spawnCount = 0

    const result = await runTrayCommand(
      {
        action: "open",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
        signal: shutdown.signal,
      },
      fakeDeps({
        onSpawn: () => {
          spawnCount += 1
        },
      }),
    )

    expect(spawnCount).toBe(0)
    expect(result.isSuccessful).toBe(false)
    expect(result.stuckChild).toBeUndefined()
  })

  it("reports success only on exit 0", async () => {
    const result = await runTrayCommand(
      {
        action: "close",
        devPath: "/dev/sr3",
        eject: resolveEjectCommand(undefined),
      },
      fakeDeps({}),
    )

    expect(result).toEqual({
      isSuccessful: true,
      isCommandMissing: false,
      isTimedOut: false,
      exitCode: 0,
      detail: "closed",
    })
  })
})

/**
 * The one assertion a fake cannot make.
 *
 * A child process and its stderr pipe are referenced handles, so
 * Node stays alive for as long as either is open. That is the
 * user-space half of the 2026-09-11 failure: the daemon printed
 * "Stopped." and never exited. So this runs the REAL
 * `defaultTrayDeps` in a real Node process, against a real child
 * that outlives the kill, and asserts the process exits by
 * itself while that child is still running.
 */
describe("the real tray process", () => {
  it("lets Node exit while an abandoned child is still alive", async () => {
    const fixturePath = fileURLToPath(
      new URL(
        "./testFixtures/abandonedTrayChild.ts",
        import.meta.url,
      ),
    )
    const workDir = await mkdtemp(
      join(tmpdir(), "rip-deck-tray-"),
    )
    const pidFilePath = join(workDir, "child.pid")

    const fixture = spawn(
      process.execPath,
      ["--import", "tsx", fixturePath, pidFilePath],
      {
        cwd: dirname(fixturePath),
        stdio: ["ignore", "pipe", "pipe"],
      },
    )

    let stdout = ""
    let stderr = ""
    fixture.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    fixture.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })

    // The fixture's child sleeps for a minute. If the fixture
    // waited for it, this would run into the test's own timeout.
    const [exitCode] = (await once(fixture, "close")) as [
      number | null,
    ]

    // What the fixture said, when it failed. A warning line from
    // Node on a clean exit is not a fault of the tray command.
    expect(exitCode === 0 ? "" : stderr).toBe("")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).toEqual({
      isStuck: true,
      isTimedOut: true,
    })

    const childPid = Number(
      await readFile(pidFilePath, "utf8"),
    )

    try {
      // Signal 0 delivers nothing and throws when the process is
      // gone, so not throwing is the proof that the child
      // outlived the process that abandoned it.
      expect(() => process.kill(childPid, 0)).not.toThrow()
    } finally {
      // The test's own cleanup. Unlike the fixture's `kill`,
      // this one is real.
      process.kill(childPid, "SIGKILL")
      await rm(workDir, { recursive: true })
    }
  }, 30_000)

  it("still hears a released child exit", async () => {
    // A stuck child is released so that it cannot hold the daemon
    // open. The watcher then waits for that same child's exit to
    // learn that the drive is free, and it keeps the bay blocked
    // until then. So releasing a child must not make its exit go
    // unheard: a bay would stay blocked until the next restart.
    const child = defaultTrayDeps.startProcess({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60_000)"],
    })

    child.release()
    // Real, unlike the fixture's: this is the drive leaving the
    // bus and the kernel letting the child go.
    child.kill()

    expect(await child.settled).toEqual({
      exitCode: null,
      stderr: "",
      spawnErrorCode: null,
    })
  }, 30_000)
})

describe("TRAY_TUNING", () => {
  it("bounds a tray command well under a rip's patience", () => {
    // Not a claim about trays (they take about a second) — a
    // bound on a drive that has stopped answering.
    expect(
      TRAY_TUNING.commandTimeoutMs,
    ).toBeLessThanOrEqual(30_000)
  })

  it("gives a killed child seconds, not a second watchdog", () => {
    // A container runtime waits ten seconds between SIGTERM and
    // SIGKILL. The grace, the reset of a stuck drive and the rest
    // of shutdown all have to fit inside that.
    expect(TRAY_TUNING.killGraceMs).toBeLessThanOrEqual(
      3_000,
    )
  })
})
