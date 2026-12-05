import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  makemkvMessageCode,
  makemkvTitlesSavedMessageCodes,
  parseMakemkvLine,
} from "@mux-magic/tools"
import { describe, expect, it } from "vitest"

/**
 * A synthetic replay derived from the robot-mode stream of one
 * real Blu-ray backup: one feature film, exit 0, zero read
 * errors.
 *
 * This corpus exists because ARM structurally cannot produce
 * one — it parses stdout in-process and re-logs only formatted
 * text, so `MSG:`/`PRGV:` lines never reach disk. Every claim in
 * these tests is therefore something that could not be checked
 * before the ripper ran for real.
 *
 * Its middle is not trimmed away like the DVD replay's: the
 * tests below make claims about the whole stream, and tens of
 * thousands of lines of highly repetitive text cost almost
 * nothing once packed.
 *
 * ⚠️ The `PRGV:` counters, the drive list, and the copied-file
 * indices, their count, and their placement are REWRITTEN with synthetic
 * values, and the LibreDrive id and the folder's job id are
 * placeholders, and some progress and copy-event lines are
 * dropped, so neither the line count nor the copy-event count is
 * the captured one. The phases, the message codes, and their
 * order are as captured. The synthetic counters keep the original's
 * boundaries: each operation starts at zero, and the copy stops
 * below the maximum before "Backup done". The tests below pin
 * both.
 */

const capture = readFileSync(
  join(
    import.meta.dirname,
    "__fixtures__/real-bluray-backup.robot.log",
  ),
  "utf8",
)

const events = capture
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map(parseMakemkvLine)

describe("a real Blu-ray backup, replayed", () => {
  it("parses every line without a single malformed one", () => {
    // The strongest parser assertion available: tens of
    // thousands of synthetic replay lines in the captured
    // message formats, no invented shapes.
    const malformed = events.filter(
      (event) => event.type === "MALFORMED",
    )

    expect(malformed).toHaveLength(0)
    expect(events.length).toBeGreaterThan(50_000)
  })

  it("never reported a read error", () => {
    // D1's premise. If this corpus ever grows a READ_ERROR the
    // fixture has been replaced, not the parser fixed.
    const readErrors = events.filter(
      (event) =>
        event.type === "MSG" &&
        event.code === makemkvMessageCode.READ_ERROR,
    )

    expect(readErrors).toHaveLength(0)
  })

  it("emits no title count, which is why backup needs its own success test", () => {
    // An earlier defect, pinned. `backup` emits none of the
    // titles-saved messages (5004, 5005, or 5036), so requiring
    // `titlesSaved > 0` failed this perfect rip. If a future
    // refactor reinstates that requirement, this fails.
    const copyComplete = events.filter(
      (event) =>
        event.type === "MSG" &&
        makemkvTitlesSavedMessageCodes.includes(event.code),
    )

    expect(copyComplete).toHaveLength(0)
  })

  it("signals completion with 5070 / 5081 instead", () => {
    const codes = events
      .filter((event) => event.type === "MSG")
      .map((event) => event.code)

    expect(codes).toContain(makemkvMessageCode.BACKUP_DONE)
    expect(codes).toContain(
      makemkvMessageCode.BACKUP_DONE_FINAL,
    )
  })

  it("restarts PRGV from zero on each new PRGT", () => {
    // An earlier defect. Three operations — "Scanning CD-ROM
    // devices", "Opening Blu-ray disc", "Copying all files" —
    // each drive the SAME counter 0 -> max, which is why
    // anything derived from PRGV must reset on a PRGT change.
    const operations = events.filter(
      (event) => event.type === "PRGT",
    )

    expect(operations.length).toBeGreaterThanOrEqual(3)

    // The copy is not the first operation, so a tracker that
    // never resets folds the preamble into the copy's numbers.
    expect(operations[0]).toMatchObject({
      name: "Scanning CD-ROM devices",
    })

    // Each operation's own first PRGV is a zero start. The
    // search stops at the next PRGT, so it cannot borrow the
    // next operation's zero.
    const operationStarts = events.flatMap(
      (event, index) =>
        event.type === "PRGT" ? [index] : [],
    )
    operationStarts.forEach((start, position) => {
      const end =
        operationStarts[position + 1] ?? events.length
      const firstProgress = events
        .slice(start + 1, end)
        .find((event) => event.type === "PRGV")

      expect(firstProgress).toMatchObject({
        type: "PRGV",
        current: 0,
        total: 0,
      })
    })
  })

  it("stops the copy below the maximum before Backup done", () => {
    // MakeMKV does not promise a final PRGV at max. A tracker
    // that waits for 100% before it trusts "Backup done" would
    // wait forever on this rip.
    const copyStart = events.findIndex(
      (event) =>
        event.type === "PRGT" &&
        event.name === "Copying all files",
    )
    const doneIndex = events.findIndex(
      (event) =>
        event.type === "MSG" &&
        event.code === makemkvMessageCode.BACKUP_DONE,
    )

    expect(copyStart).toBeGreaterThan(0)
    expect(doneIndex).toBeGreaterThan(copyStart)
    // No other operation starts between the copy and the end.
    expect(
      events
        .slice(copyStart + 1, doneIndex)
        .some((event) => event.type === "PRGT"),
    ).toBe(false)

    const lastProgress = events
      .slice(copyStart + 1, doneIndex)
      .findLast((event) => event.type === "PRGV")

    expect(lastProgress?.type).toBe("PRGV")
    if (lastProgress?.type !== "PRGV") return
    // Well into the copy, but short of the maximum.
    expect(lastProgress.total).toBeGreaterThan(0)
    expect(lastProgress.current).toBeGreaterThan(0)
    expect(lastProgress.total).toBeLessThan(
      lastProgress.max,
    )
    expect(lastProgress.current).toBeLessThan(
      lastProgress.max,
    )
  })

  it("confirms MakeMKV verified the M2TS hashes itself", () => {
    // MSG:5085 — MakeMKV loaded the disc's content hash table
    // and checked file integrity. Worth knowing that this rip is
    // hash-verified and not merely byte-counted, and worth
    // knowing the signal exists: its failure counterpart
    // ("Backup created but hash check failed for N files") is a
    // stronger corruption signal than anything we compute.
    const hashTable = events.filter(
      (event) =>
        event.type === "MSG" && event.code === 5085,
    )

    expect(hashTable).toHaveLength(1)
  })
})
