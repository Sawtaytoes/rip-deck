import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseMakemkvLine } from "@mux-magic/tools"
import { describe, expect, it } from "vitest"
import {
  createRipObservations,
  observeOutcomeEvent,
  summariseRip,
} from "./outcome.ts"

/**
 * The rip that made this change necessary, replayed.
 *
 * A CSS-protected DVD that rode to `MSG:5070` / `MSG:5081`
 * "Backup done" and left a full ISO on the dataset. Rip Deck recorded
 * `fail`, reason `read_errors`, on the strength of ONE
 * `MSG:2003` — the scrambled-sector probe near the start of the disc that
 * MakeMKV raises on every protected DVD before `mmgplsrv`
 * supplies the key.
 *
 * ## Why this capture is TRIMMED and the Blu-ray one is not
 *
 * The Blu-ray fixture beside it is a synthetic replay derived
 * from a capture, tens of thousands of lines long, because the
 * claims made about it are about the whole
 * stream — "no line is malformed", "no read error anywhere". The
 * claim here is about the SHAPE at the two ends: what arrives
 * before the backup starts, and what arrives after it finishes.
 * The `PRGV:` lines in between prove nothing this file needs.
 *
 * This is a synthetic replay derived from the capture. The event
 * order is kept: the scan, the drive list, the probe error before
 * the backup starts, the copy phases, and "Backup done". The
 * progress values, the number of progress lines, the job uuid in
 * `MSG:5072`, the drive's firmware serial, and the probe's read
 * offset are made up. Nothing here reads the uuid or the serial,
 * and the offset only has to be a number.
 */

const capture = readFileSync(
  join(
    import.meta.dirname,
    "../makemkv/__fixtures__/real-dvd-backup-css-probe.robot.log",
  ),
  "utf8",
)

const observations = capture
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map(parseMakemkvLine)
  .reduce(
    (folded, event) =>
      observeOutcomeEvent({ observations: folded, event }),
    createRipObservations(),
  )

describe("the DVD backup that was badged failed", () => {
  it("saw exactly one MSG:2003, and counted it as zero read errors", () => {
    expect(observations.cssProbeErrorCount).toBe(1)
    expect(observations.readErrorCount).toBe(0)
  })

  it("saw the backup start and finish", () => {
    expect(observations.hasBackupStarted).toBe(true)
    expect(observations.hasBackupCompleted).toBe(true)
    expect(observations.hasFailureMessage).toBe(false)
  })

  it("is a clean success with nothing to warn about", () => {
    // The assertion this whole change exists for. Before it,
    // this same capture produced
    // `failureReason: "read_errors"`.
    const summary = summariseRip({
      observations,
      exitCode: 0,
      termination: "exited",
      mode: "backup",
      hasVerifiedStructure: true,
    })

    expect(summary.isSuccessful).toBe(true)
    expect(summary.failureReason).toBeNull()
    expect(summary.warnings).toEqual([])
  })
})
