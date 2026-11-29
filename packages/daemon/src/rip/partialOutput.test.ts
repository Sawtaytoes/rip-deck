import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { incompleteDirName } from "./destination.ts"
import {
  checkPartialOutput,
  findPartialOutputClaim,
  findPartialOutputMention,
  keptPartialOutputSentence,
  PARTIAL_OUTPUT_TUNING,
  partialOutputClause,
  restorePartialOutputClaim,
  verifyPartialOutputClaim,
  withdrawPartialOutputClaim,
} from "./partialOutput.ts"
import type { RipJobResult } from "./ripJob.ts"
import { describeRipOutcome } from "./watcher.ts"

/**
 * The partial-output sentence, and whether it is true.
 *
 * The failure these exist for: on 2026-09-11 a `stall_timeout`
 * report said "Partial output KEPT at …" about a folder that was
 * no longer there. The folder had been created and was removed
 * afterwards, and the sentence was frozen at the moment the rip
 * ended. So the assertions that matter are the three states of
 * one folder — never created, still there, removed since — and
 * that the report is true in each.
 */

const JOB_UUID = "e7874a8b-cbf6-473d-a1c5-a6a8466b6d0f"

const tmpDirs: string[] = []

const makeRoot = async (): Promise<string> => {
  const root = await mkdtemp(
    join(tmpdir(), "rip-deck-partial-"),
  )
  tmpDirs.push(root)

  return root
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

/** A MakeMKV rip the stall watchdog abandoned. */
const stalledRip = (
  incompletePath: string | null,
): RipJobResult =>
  ({
    isSuccessful: false,
    failureReason: "stall_timeout",
    exitCode: null,
    warnings: [],
    readErrorCount: 0,
    kernelIoErrorCount: 0,
    hasCollision: false,
    verificationFailure: null,
    destinationPath: null,
    incompletePath,
  }) as unknown as RipJobResult

describe("looking for a partial-output folder", () => {
  it("tells present from absent on a real disk", async () => {
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))

    expect(await checkPartialOutput(kept)).toBe("absent")

    await mkdir(kept)

    expect(await checkPartialOutput(kept)).toBe("present")
  })

  it("reads a disk that will not answer as unknown, not absent", async () => {
    // EACCES, EIO and a stale mount say nothing about whether the
    // folder exists. Calling that "absent" would withdraw a true
    // claim.
    expect(
      await checkPartialOutput("/any/path", {
        doesPathExist: async () => {
          throw new Error("EIO")
        },
      }),
    ).toBe("unknown")
  })

  it("⚠️ gives up on a look that never comes back", async () => {
    // A destination that has stopped answering holds `stat` for
    // as long as it likes. The History page and the daemon's
    // startup both wait for this look, so it has to end.
    expect(
      await checkPartialOutput("/any/path", {
        doesPathExist: async () =>
          await new Promise<boolean>(() => {}),
        checkTimeoutMs: 20,
      }),
    ).toBe("unknown")
  })

  it("reads a look that throws before it starts as unknown", async () => {
    expect(
      await checkPartialOutput("/any/path", {
        doesPathExist: () => {
          throw new Error("not even a promise")
        },
      }),
    ).toBe("unknown")
  })

  it("⚠️ sends no second look while one has not come back", async () => {
    // A `stat` cannot be cancelled. Each one that hangs keeps one
    // of Node's four file-system threads, and the drive probe,
    // the ledger write, and a USB reset share those four. So a
    // look that has not come back is the last one sent until it
    // does.
    const asked: string[] = []
    let comeBack: (isThere: boolean) => void = () => {}
    let isDiskAnswering = false

    const deps = {
      doesPathExist: async (path: string) => {
        asked.push(path)

        return isDiskAnswering
          ? true
          : await new Promise<boolean>((resolve) => {
              comeBack = resolve
            })
      },
      checkTimeoutMs: 20,
    }

    expect(await checkPartialOutput("/first", deps)).toBe(
      "unknown",
    )
    // Answered at once, and nothing was sent to the disk.
    expect(await checkPartialOutput("/second", deps)).toBe(
      "unknown",
    )
    expect(await checkPartialOutput("/third", deps)).toBe(
      "unknown",
    )
    expect(asked).toEqual(["/first"])

    // The disk answers the first look at last. The next look is
    // sent, and it is believed.
    isDiskAnswering = true
    comeBack(false)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(await checkPartialOutput("/fourth", deps)).toBe(
      "present",
    )
    expect(asked).toEqual(["/first", "/fourth"])
  })

  it("sends the looks of one page one at a time", async () => {
    let outNow = 0
    let mostOutAtOnce = 0

    const deps = {
      doesPathExist: async () => {
        outNow += 1
        mostOutAtOnce = Math.max(mostOutAtOnce, outNow)
        await new Promise((resolve) =>
          setTimeout(resolve, 1),
        )
        outNow -= 1

        return true
      },
    }

    expect(
      await Promise.all(
        ["/a", "/b", "/c", "/d", "/e", "/f"].map((path) =>
          checkPartialOutput(path, deps),
        ),
      ),
    ).toEqual([
      "present",
      "present",
      "present",
      "present",
      "present",
      "present",
    ])
    expect(mostOutAtOnce).toBe(1)
  })

  it("⚠️ answers a whole page within one limit when the first look hangs", async () => {
    // Six rows asked together, and the disk never answers the
    // first. Only that one look is ever sent: the five behind it
    // run out of time while they wait their turn.
    const asked: string[] = []
    const deps = {
      doesPathExist: async (path: string) => {
        asked.push(path)

        return await new Promise<boolean>(() => {})
      },
      checkTimeoutMs: 40,
    }

    // One limit, not six. A second timer, three limits long and
    // set before the looks, answers "waited" if they take longer.
    // No clock is read: a machine that stalls delays both timers,
    // and the shorter one still runs first.
    let giveUp: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<"waited">((resolve) => {
      giveUp = setTimeout(() => {
        resolve("waited")
      }, 3 * 40)
    })

    const answers = await Promise.race([
      Promise.all(
        ["/a", "/b", "/c", "/d", "/e", "/f"].map((path) =>
          checkPartialOutput(path, deps),
        ),
      ),
      waited,
    ])

    clearTimeout(giveUp)

    expect(answers).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ])
    expect(asked).toEqual(["/a"])
  })

  it("⚠️ looks again after a page ran out of time behind one slow look", async () => {
    // Three rows asked together, and the disk is slow to answer
    // the first. All three run out of time: one while its `stat`
    // was out, and two while they waited their turn. Only the
    // first is a look that has not come back. When it does come
    // back, the two behind it are not sent, because nobody waits
    // for them any more, and the next look goes out as usual.
    const asked: string[] = []
    let comeBack: (isThere: boolean) => void = () => {}
    let isDiskSlow = true

    const deps = {
      doesPathExist: async (path: string) => {
        asked.push(path)

        return isDiskSlow
          ? await new Promise<boolean>((resolve) => {
              comeBack = resolve
            })
          : true
      },
      checkTimeoutMs: 20,
    }

    expect(
      await Promise.all(
        ["/a", "/b", "/c"].map((path) =>
          checkPartialOutput(path, deps),
        ),
      ),
    ).toEqual(["unknown", "unknown", "unknown"])
    expect(asked).toEqual(["/a"])

    // The disk answers the first look at last.
    isDiskSlow = false
    comeBack(true)
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The two that were given up on are never sent.
    expect(asked).toEqual(["/a"])

    // The disk is healthy again, and so is the gate.
    expect(await checkPartialOutput("/d", deps)).toBe(
      "present",
    )
    expect(await checkPartialOutput("/e", deps)).toBe(
      "present",
    )
    expect(asked).toEqual(["/a", "/d", "/e"])
  })

  it("answers at once, with no wait, while a look has not come back", async () => {
    // A look that waited out its own limit behind a dead disk
    // would hold the History page for that limit every time.
    let comeBack: (isThere: boolean) => void = () => {}

    const deps = {
      doesPathExist: async () =>
        await new Promise<boolean>((resolve) => {
          comeBack = resolve
        }),
      checkTimeoutMs: 20,
    }

    expect(await checkPartialOutput("/first", deps)).toBe(
      "unknown",
    )

    // A limit that the next look must not wait for.
    deps.checkTimeoutMs = 60_000

    let giveUp: ReturnType<typeof setTimeout> | undefined
    const answer = await Promise.race([
      checkPartialOutput("/second", deps),
      new Promise<"waited">((resolve) => {
        giveUp = setTimeout(() => {
          resolve("waited")
        }, 2_000)
      }),
    ])

    clearTimeout(giveUp)

    expect(answer).toBe("unknown")

    comeBack(false)
  })

  it("bounds a real look to a few seconds", () => {
    // The History page waits for one look per row that makes a
    // claim, so this bound is how long a dead destination can
    // hold that page.
    expect(
      PARTIAL_OUTPUT_TUNING.checkTimeoutMs,
    ).toBeLessThanOrEqual(5_000)
  })
})

describe("the clause a failed rip writes", () => {
  it("claims partial output only when the folder is there", async () => {
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))

    await mkdir(kept)

    expect(await partialOutputClause(kept)).toBe(
      `. Partial output KEPT at ${kept}`,
    )
  })

  it("says nothing was left when the folder is gone", async () => {
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))

    const clause = await partialOutputClause(kept)

    expect(clause).toBe(". No partial output was left")
    expect(clause).not.toContain("KEPT")
  })

  it("claims nothing when it could not look", async () => {
    const clause = await partialOutputClause(
      "/media/Disc-Rips/.rip-deck-incomplete-abc",
      {
        doesPathExist: async () => {
          throw new Error("EACCES")
        },
      },
    )

    expect(clause).toContain("could not check")
    expect(clause).not.toContain("KEPT")
  })
})

describe("finding the claim in a stored sentence", () => {
  const path = `/media/Disc-Rips/${incompleteDirName(JOB_UUID)}`

  it("finds it in every producer's wording", () => {
    // The MakeMKV path, the audio-CD stall, the audio-CD exit
    // (which once split the phrase across a line) and the
    // data-disc path. All four are in history files already.
    const sentences = [
      `stall_timeout (exit null). Partial output KEPT at ${path}`,
      "cyanrip stopped making progress and was abandoned: no " +
        `output for 300 s. Partial output KEPT at ${path}`,
      `cyanrip exited 1: read error. Partial output\nKEPT at ${path}`,
      `image is short by 4096 bytes. Partial output KEPT at ${path}`,
    ]

    for (const sentence of sentences) {
      expect(findPartialOutputClaim(sentence)).toBe(path)
    }
  })

  it("keeps a destination root with a space in it whole", () => {
    const spaced = `/media/Disc Rips/${incompleteDirName(JOB_UUID)}`

    expect(
      findPartialOutputClaim(
        `stall_timeout (exit null). ${keptPartialOutputSentence(spaced)}`,
      ),
    ).toBe(spaced)
  })

  it("finds nothing in a sentence that makes no claim", () => {
    expect(
      findPartialOutputClaim("stall_timeout (exit null)"),
    ).toBeNull()
    expect(
      findPartialOutputClaim(
        "/media/Disc-Rips/The Mummy - Blu-ray",
      ),
    ).toBeNull()
  })

  it("rewords a withdrawn claim once and only once", () => {
    const stored = `stall_timeout (exit null). Partial output KEPT at ${path}`
    const withdrawn = withdrawPartialOutputClaim(stored)

    expect(withdrawn).toBe(
      `stall_timeout (exit null). Partial output was kept at ${path}, ` +
        "but that folder is no longer there",
    )
    // No claim is left in it, so a second pass changes nothing.
    expect(findPartialOutputClaim(withdrawn)).toBeNull()
    expect(withdrawPartialOutputClaim(withdrawn)).toBe(
      withdrawn,
    )
  })

  it("still finds the folder in a withdrawn sentence", () => {
    // A withdrawn sentence is re-read too, so it has to name its
    // folder as exactly as the claim did.
    const stored = `stall_timeout (exit null). Partial output KEPT at ${path}`

    expect(findPartialOutputMention(stored)).toEqual({
      path,
      isWithdrawn: false,
    })
    expect(
      findPartialOutputMention(
        withdrawPartialOutputClaim(stored),
      ),
    ).toEqual({ path, isWithdrawn: true })
    expect(
      findPartialOutputMention("stall_timeout (exit null)"),
    ).toBeNull()
  })

  it("puts a withdrawn claim back word for word", () => {
    const stored =
      "stall_timeout (exit null). Partial output KEPT at " +
      `/media/Disc Rips/${incompleteDirName(JOB_UUID)}`

    expect(
      restorePartialOutputClaim(
        withdrawPartialOutputClaim(stored),
      ),
    ).toBe(stored)
    // A sentence that was never withdrawn is left as it is.
    expect(restorePartialOutputClaim(stored)).toBe(stored)
  })
})

describe("a stall_timeout report is true in every case", () => {
  it("makes no claim when the folder was never created", () => {
    // MakeMKV creates this folder itself, so a rip that stalled
    // before the backup began leaves none. `runRipJob` reports
    // that as a null path.
    const outcome = describeRipOutcome({
      result: stalledRip(null),
      destinationPath: "/media/Disc-Rips",
    })

    expect(outcome.failureReason).toBe("stall_timeout")
    expect(outcome.detail).toBe("stall_timeout (exit null)")
  })

  it("keeps the claim while the folder is there", async () => {
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))

    await mkdir(kept)

    const outcome = describeRipOutcome({
      result: stalledRip(kept),
      destinationPath: root,
    })

    expect(outcome.detail).toBe(
      `stall_timeout (exit null). Partial output KEPT at ${kept}`,
    )
    // Replayed later with the folder untouched: still true, so
    // still said.
    expect(
      await verifyPartialOutputClaim(outcome.detail),
    ).toBe(outcome.detail)
  })

  it("stops claiming it once the folder has been removed", async () => {
    // The 2026-09-11 case exactly: created, found when the rip
    // failed, removed afterwards.
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))

    await mkdir(kept)

    const outcome = describeRipOutcome({
      result: stalledRip(kept),
      destinationPath: root,
    })

    await rm(kept, { recursive: true })

    const replayed = await verifyPartialOutputClaim(
      outcome.detail,
    )

    expect(replayed).not.toContain("KEPT at")
    expect(replayed).toBe(
      `stall_timeout (exit null). Partial output was kept at ${kept}, ` +
        "but that folder is no longer there",
    )
  })

  it("leaves the claim alone when the disk will not answer", async () => {
    const stored =
      "stall_timeout (exit null). Partial output KEPT at " +
      `/media/Disc-Rips/${incompleteDirName(JOB_UUID)}`

    expect(
      await verifyPartialOutputClaim(stored, {
        doesPathExist: async () => {
          throw new Error("ESTALE")
        },
      }),
    ).toBe(stored)
  })

  it("⚠️ says it is kept again when the folder is there again", async () => {
    // A destination that was not mounted for a while answers
    // "not there" for every folder on it. The sentence that was
    // withdrawn then must not stay withdrawn once the folder can
    // be seen again, or the correction becomes the false report.
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))
    const stored = `stall_timeout (exit null). Partial output KEPT at ${kept}`

    const whileUnmounted =
      await verifyPartialOutputClaim(stored)

    expect(whileUnmounted).toContain("is no longer there")

    await mkdir(kept)

    expect(
      await verifyPartialOutputClaim(whileUnmounted),
    ).toBe(stored)
  })

  it("leaves a withdrawn sentence alone while the folder stays gone", async () => {
    const root = await makeRoot()
    const kept = join(root, incompleteDirName(JOB_UUID))
    const withdrawn = withdrawPartialOutputClaim(
      `stall_timeout (exit null). Partial output KEPT at ${kept}`,
    )

    expect(await verifyPartialOutputClaim(withdrawn)).toBe(
      withdrawn,
    )
    // And when the disk will not say, it is not put back either.
    expect(
      await verifyPartialOutputClaim(withdrawn, {
        doesPathExist: async () => {
          throw new Error("ESTALE")
        },
      }),
    ).toBe(withdrawn)
  })
})
