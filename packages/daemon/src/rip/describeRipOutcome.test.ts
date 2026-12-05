import {
  EMPTY_PROGRESS,
  KEY_FIRST_RESET_INSTRUCTION,
  RESET_BAY_INSTRUCTION,
} from "@rip-deck/contracts"
import { describe, expect, it } from "vitest"
import { createRipObservations } from "./outcome.ts"
import type { RipJobResult } from "./ripJob.ts"
import {
  DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE,
  describeRipOutcome,
  KEY_EXPIRED_SENTENCE,
} from "./watcher.ts"

/**
 * The sentence the owner reads at the rack.
 *
 * It was composed inline inside `runBayRip`, which nothing can
 * reach — that function sits behind `waitForSettledMedia`,
 * `detectDiscType` and a `makemkvcon` spawn. So the one string
 * that says what happened to a disc had no assertion on it at
 * all, and on 2026-08-27 it said `empty_output` about a rip
 * that had produced a complete 8 GB ISO.
 */

const result = (
  overrides: Partial<RipJobResult> = {},
): RipJobResult => ({
  isSuccessful: true,
  failureReason: null,
  titlesSaved: null,
  readErrorCount: 0,
  hasDriveDisappeared: false,
  hasKeyExpired: false,
  warnings: [],
  termination: "exited",
  exitCode: 0,
  observations: createRipObservations(),
  kernelIoErrorCount: 0,
  progress: EMPTY_PROGRESS,
  destinationPath: "/media/Disc-Rips/Ivanhoe.iso",
  incompletePath: null,
  hasCollision: false,
  wrongDriveDevPath: null,
  verificationFailure: null,
  stderr: "",
  ...overrides,
})

const describe_ = (overrides: Partial<RipJobResult> = {}) =>
  describeRipOutcome({
    result: result(overrides),
    destinationPath: "/media/Disc-Rips/Ivanhoe.iso",
  })

describe("the three states of a finished rip", () => {
  it("a clean rip is completed and says where it landed", () => {
    const outcome = describe_()

    expect(outcome.kind).toBe("completed")
    expect(outcome.detail).toBe(
      "/media/Disc-Rips/Ivanhoe.iso",
    )
    expect(outcome.warnings).toEqual([])
  })

  it("a rip with warnings is its OWN kind, still a success", () => {
    // Not `failed` (there is a backup) and not plain
    // `completed` (it may be damaged). The third state.
    const outcome = describe_({
      warnings: [
        {
          kind: "read_errors",
          message: "4 read errors at 3.20 GB.",
        },
      ],
    })

    expect(outcome.kind).toBe("completed_with_warnings")
    expect(outcome.detail).toContain(
      "/media/Disc-Rips/Ivanhoe.iso",
    )
    expect(outcome.detail).toContain("4 read errors")
    expect(outcome.warnings).toEqual([
      "4 read errors at 3.20 GB.",
    ])
  })

  it("keeps a copy-stage kernel I/O error as a warning", () => {
    const outcome = describe_({ kernelIoErrorCount: 2 })

    expect(outcome.kind).toBe("completed_with_warnings")
    expect(outcome.readErrorCount).toBe(2)
    expect(outcome.warnings).toEqual([
      "The kernel recorded 2 I/O errors while disc data was being copied.",
    ])
  })

  it("keeps MakeMKV read errors when the kernel copy count is zero", () => {
    const outcome = describe_({
      readErrorCount: 4,
      warnings: [
        {
          kind: "read_errors",
          message: "4 read errors at 3.20 GB.",
        },
      ],
    })

    expect(outcome.kind).toBe("completed_with_warnings")
    expect(outcome.readErrorCount).toBe(4)
  })

  it("a failure still names the reason and the exit code", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "empty_output",
      destinationPath: null,
    })

    expect(outcome.kind).toBe("failed")
    expect(outcome.failureReason).toBe("empty_output")
    expect(outcome.detail).toContain("empty_output")
    expect(outcome.detail).toContain("makemkvcon exited 0")
  })
})

describe("what the structural check actually saw", () => {
  // ⚠️ The reason `verifyBackupStructure` writes was computed
  // and thrown away. `empty_output` is the same word for three
  // different situations wanting three different actions, and
  // on 2026-08-27 the bare reason cost a full investigation
  // before anybody could say which had happened.
  it("prints the verification failure beside the reason", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "empty_output",
      destinationPath: null,
      verificationFailure:
        "the output is a file with no ISO9660 signature in " +
        "it, so whatever ran did not produce a disc image",
    })

    expect(outcome.detail).toContain("no ISO9660 signature")
  })

  it("says nothing when the check never ran", () => {
    // A rip we killed ourselves never reached the dataset
    // check, and "nothing was written" would be a claim about
    // a directory nobody looked at.
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "cancelled_by_operator",
      termination: "cancelled_by_operator",
      exitCode: 143,
      destinationPath: null,
    })

    expect(outcome.detail).toContain("exit 143")
    expect(outcome.detail).not.toContain("—")
  })

  it("keeps the read errors on a failure too", () => {
    // They are the explanation for having nothing, so they
    // travel with the failure rather than being dropped for
    // not being a warning-shaped outcome.
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "read_errors",
      destinationPath: null,
      warnings: [
        {
          kind: "read_errors",
          message: "41 read errors at 1.10 GB and 40 more.",
        },
      ],
    })

    expect(outcome.kind).toBe("failed")
    expect(outcome.warnings).toEqual([
      "41 read errors at 1.10 GB and 40 more.",
    ])
  })

  it("still points at partial output that was kept", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "read_errors",
      destinationPath: null,
      incompletePath:
        "/media/Disc-Rips/.rip-deck-incomplete-x",
    })

    expect(outcome.detail).toContain(
      "Partial output KEPT at /media/Disc-Rips/.rip-deck-incomplete-x",
    )
  })
})

describe("a rip whose drive left the USB bus", () => {
  it("explains itself and blames no disc", () => {
    // The kernel logs I/O errors while it removes the drive.
    // They are not the disc refusing a sector.
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "drive_disappeared",
      hasDriveDisappeared: true,
      readErrorCount: 0,
      kernelIoErrorCount: 3,
      incompletePath: null,
    })

    expect(outcome.kind).toBe("failed")
    expect(outcome.failureReason).toBe("drive_disappeared")
    expect(outcome.readErrorCount).toBe(0)
    expect(outcome.detail).toContain("left the USB bus")
    expect(outcome.detail).toContain(
      "The disc is not at fault",
    )
    expect(outcome.detail).toContain("Reset bay")
    expect(outcome.detail).not.toContain("silent-success")
  })

  it("keeps a genuine read error that came before the drive left", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "drive_disappeared",
      hasDriveDisappeared: true,
      readErrorCount: 5,
      kernelIoErrorCount: 45,
    })

    // MakeMKV's own count, not the kernel's teardown count.
    expect(outcome.readErrorCount).toBe(5)
  })

  it("says it even when the stall watchdog won the reason", () => {
    // The watchdog stopped a rip whose drive had already gone.
    // Its reason stands, and the card still explains the lost
    // drive and leaves the teardown errors off the count.
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "stall_timeout",
      hasDriveDisappeared: true,
      termination: "stall_timeout",
      exitCode: 143,
      readErrorCount: 0,
      kernelIoErrorCount: 1,
    })

    expect(outcome.failureReason).toBe("stall_timeout")
    expect(outcome.readErrorCount).toBe(0)
    expect(outcome.detail).toMatch(
      /^stall_timeout \(exit 143\)\. /,
    )
    expect(outcome.detail).toContain("left the USB bus")
  })

  it("says the drive left, and the key first, when the key expired", () => {
    // The key is the reason, and the drive loss is still a fact:
    // the card says both, with one way back, the key first, and
    // where the partial copy was kept.
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "key_expired",
      hasKeyExpired: true,
      hasDriveDisappeared: true,
      readErrorCount: 0,
      incompletePath: "/made-up/incomplete",
    })

    expect(outcome.detail).toContain(
      DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE,
    )
    expect(outcome.detail).not.toContain(
      RESET_BAY_INSTRUCTION,
    )
    expect(outcome.detail.split("Reset bay")).toHaveLength(
      2,
    )
    expect(outcome.detail).toContain("/made-up/incomplete")
  })

  it("names the key first when the watchdog won over both", () => {
    // The stall watchdog owns the reason. The key had expired
    // and the drive had gone too. The card says the drive left,
    // and its one way back names the key first.
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "stall_timeout",
      termination: "stall_timeout",
      exitCode: 143,
      hasDriveDisappeared: true,
      hasKeyExpired: true,
      readErrorCount: 0,
      kernelIoErrorCount: 2,
    })

    expect(outcome.failureReason).toBe("stall_timeout")
    expect(outcome.detail).toContain("left the USB bus")
    expect(outcome.detail).toContain(
      KEY_FIRST_RESET_INSTRUCTION,
    )
    expect(outcome.detail.split("Reset bay")).toHaveLength(
      2,
    )
    expect(outcome.readErrorCount).toBe(0)
  })

  it("names the key when a prompt won over it", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "interactive_prompt",
      hasKeyExpired: true,
    })

    expect(outcome.detail).toContain(KEY_EXPIRED_SENTENCE)
  })

  it("does not repeat the key when the key is the reason", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "key_expired",
      hasKeyExpired: true,
    })

    expect(outcome.detail).not.toContain(
      KEY_EXPIRED_SENTENCE,
    )
  })

  it("still takes the kernel count for an ordinary failure", () => {
    const outcome = describe_({
      isSuccessful: false,
      failureReason: "read_errors",
      readErrorCount: 1,
      kernelIoErrorCount: 4,
    })

    expect(outcome.readErrorCount).toBe(4)
  })
})
