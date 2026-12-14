import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"
import { runRipJob, STDERR_TAIL_CHARS } from "./ripJob.ts"

/**
 * makemkvcon's stderr, through the supervisor.
 *
 * The stand-in for makemkvcon writes far more stderr than a
 * result keeps, then its final error, and exits 1. Its output is
 * well over 200 pipe reads, which was the old bound, so a result
 * that kept the head would lose the final error.
 */
const FINAL_ERROR =
  "FATAL: the final error that says why it stopped"

const testState = { rootPath: "", originalHome: "" }

beforeEach(async () => {
  testState.rootPath = await mkdtemp(
    join(tmpdir(), "rip-deck-stderr-"),
  )
  testState.originalHome = process.env.HOME ?? ""
  process.env.HOME = join(testState.rootPath, "home")
  await mkdir(join(testState.rootPath, "rips"))
})

afterEach(async () => {
  process.env.HOME = testState.originalHome
  await rm(testState.rootPath, { recursive: true })
})

describe("a rip whose makemkvcon writes a lot of stderr", () => {
  it("keeps the final error and stays bounded", async () => {
    const result = await runRipJob({
      driveId: "6-3.2.3.1",
      devPath: "/dev/null",
      discIndex: 0,
      jobUuid: "00000000-0000-4000-8000-000000000002",
      discBytes: 1,
      destinationRoot: join(testState.rootPath, "rips"),
      folderName: "[BACKUP] TEST",
      stateDir: join(testState.rootPath, "state"),
      makemkv: {
        command: "sh",
        prefixArgs: [
          "-c",
          // About 16 MB of noise: at most 64 KiB per pipe read,
          // so at least 250 reads.
          "yes 'chatty makemkvcon noise' | head -c 16000000 >&2; " +
            `echo '${FINAL_ERROR}' >&2; exit 1`,
        ],
        wrapperArgs: null,
      },
      isolation: null,
      readPhysicalHubChain: async () => [],
    })

    expect(result.exitCode).toBe(1)
    expect(
      result.stderr.trimEnd().endsWith(FINAL_ERROR),
    ).toBe(true)
    expect(result.stderr.length).toBeLessThanOrEqual(
      STDERR_TAIL_CHARS,
    )
  }, 30_000)
})
