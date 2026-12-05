import {
  describeVolumeKeyUnknown,
  HEALTH_THRESHOLDS,
  isAnnounceable,
} from "@rip-deck/contracts"
import { describe, expect, it } from "vitest"
import {
  createBaseline,
  type DriveBaseline,
} from "./baseline.ts"
import {
  type DriveObservation,
  evaluateDrive,
  evaluateHealth,
  HUB_DISCONNECT_VERDICT_MESSAGE,
} from "./engine.ts"

const MB = 1024 * 1024
const HEALTHY = 17 * MB

const baselineFor = (
  driveId: string,
  bytesPerSec: number | null = HEALTHY,
): Map<string, DriveBaseline> =>
  new Map([
    [
      driveId,
      {
        ...createBaseline(driveId),
        bytesPerSec,
        sampleCount: 5,
      },
    ],
  ])

const observation = (
  overrides: Partial<DriveObservation> = {},
): DriveObservation => ({
  driveId: "drive-a",
  hubChain: ["6-3", "6-3.2", "6-3.2.3"],
  recentThroughput: [HEALTHY, HEALTHY, HEALTHY],
  avgMsPerRead: 10,
  ioErrorDelta: 0,
  errorLbas: [],
  msSinceProgress: 0,
  enumerationEvents: 0,
  hasKeyExpired: false,
  hasVolumeKeyUnknown: false,
  hasDriveDisappeared: false,
  hasSecondDriveAgreement: false,
  hasCrossDiscHistory: false,
  ...overrides,
})

describe("evaluateDrive — ok is the default", () => {
  it("returns ok for a healthy drive", () => {
    const verdict = evaluateDrive(
      observation(),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("ok")
    expect(verdict.action).toBe("none")
  })

  it("does not announce an ok verdict", () => {
    const verdict = evaluateDrive(
      observation(),
      baselineFor("drive-a"),
    )

    expect(isAnnounceable(verdict)).toBe(false)
  })

  it("stays ok when slow but within tolerance", () => {
    // Half speed is not a collapse. Being relaxed here is what
    // keeps the alerts trustworthy.
    const verdict = evaluateDrive(
      observation({
        recentThroughput: [HEALTHY * 0.5, HEALTHY * 0.5],
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("ok")
  })
})

describe("evaluateDrive — dirt vs scratch", () => {
  it("calls a contiguous error band a scratch", () => {
    const verdict = evaluateDrive(
      observation({
        errorLbas: [
          500_000, 510_000, 520_000, 530_000, 540_000,
        ],
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("disc_scratched")
    expect(verdict.action).toBe("replace_disc")
    expect(verdict.message).toContain("Scratched")
  })

  it("calls errors spread across the disc dirt", () => {
    const verdict = evaluateDrive(
      observation({
        errorLbas: [
          10_000, 4_000_000, 9_000_000, 15_000_000,
          22_000_000,
        ],
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("disc_dirty")
    expect(verdict.action).toBe("clean_disc")
  })

  it("reports one stray error without inventing a surface pattern", () => {
    const verdict = evaluateDrive(
      observation({ errorLbas: [123_456] }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("disc_read_error")
    expect(verdict.message).toContain("another drive")
    expect(verdict.evidence[0]).toContain("1 read error")
  })

  it("never calls a slow run with a read error clean", () => {
    const verdict = evaluateDrive(
      observation({
        errorLbas: [403_584],
        recentThroughput: [0],
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("disc_read_error")
    expect(verdict.message).not.toContain("cleanly")
  })
})

describe("evaluateDrive — confidence gating", () => {
  it("keeps a single-drive disc verdict unannounceable", () => {
    const verdict = evaluateDrive(
      observation({
        errorLbas: [500_000, 510_000, 520_000, 530_000],
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.confidence).toBe("suspected")
    expect(isAnnounceable(verdict)).toBe(false)
  })

  it("announces once a second drive agrees", () => {
    const verdict = evaluateDrive(
      observation({
        errorLbas: [500_000, 510_000, 520_000, 530_000],
        hasSecondDriveAgreement: true,
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.confidence).toBe("confirmed")
    expect(isAnnounceable(verdict)).toBe(true)
  })
})

describe("evaluateDrive — the kernel-invisible retry", () => {
  it("detects a stall with no reported errors at all", () => {
    // A long stall at 0 bytes. MakeMKV's retry counter
    // never moves because the sr layer retries first, so
    // wall-clock is the only signal.
    const verdict = evaluateDrive(
      observation({
        recentThroughput: [0, 0, 0],
        msSinceProgress:
          HEALTH_THRESHOLDS.stallTimeoutMs + 1_000,
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("disc_dirty")
    expect(verdict.evidence.join(" ")).toContain(
      "No forward progress",
    )
  })

  it("reports slow-but-clean as exactly that", () => {
    // Collapsed throughput, normal read latency, no errors.
    // Telling the owner this is fine is as useful as an alarm.
    const verdict = evaluateDrive(
      observation({
        recentThroughput: [HEALTHY * 0.1],
        avgMsPerRead: 12,
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("disc_marginal_slow")
    expect(verdict.action).toBe("none")
    expect(verdict.isKeepTryingSensible).toBe(true)
  })
})

describe("evaluateDrive — blaming the hardware", () => {
  it("flags a flapping drive", () => {
    const verdict = evaluateDrive(
      observation({
        enumerationEvents: HEALTH_THRESHOLDS.flapMinEvents,
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("enumeration_flap")
    expect(verdict.action).toBe("check_drive")
  })

  it("blames the drive only with cross-disc history", () => {
    const verdict = evaluateDrive(
      observation({ hasCrossDiscHistory: true }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("drive_failing")
    expect(verdict.subject).toBe("drive")
  })
})

describe("evaluateDrive — a drive that left the USB bus", () => {
  // A bay whose drive left during a hub reset. Its "offsets"
  // are reads MakeMKV tried after the kernel removed the drive
  // (values made up), and they form a band, so without the fact
  // the engine calls the disc scratched.
  const lostBay = observation({
    driveId: "6-3.2.3.2",
    hubChain: ["6-3", "6-3.2", "6-3.2.3"],
    recentThroughput: [],
    avgMsPerRead: null,
    errorLbas: [1_000, 1_000, 1_200, 1_200, 1_100],
    msSinceProgress: 1_000,
  })

  it("scored the lost-drive bay as scratched without the fact", () => {
    // The regression this rule exists for, kept visible.
    expect(evaluateDrive(lostBay, new Map()).kind).toBe(
      "disc_scratched",
    )
  })

  it("never gives a disc verdict once the drive left", () => {
    const verdict = evaluateDrive(
      { ...lostBay, hasDriveDisappeared: true },
      new Map(),
    )

    expect(verdict.kind).toBe("drive_disappeared")
    expect(verdict.subject).toBe("drive")
    expect(verdict.action).not.toBe("replace_disc")
    expect(verdict.action).not.toBe("clean_disc")
    expect(verdict.message).toContain("left the USB bus")
    expect(verdict.message).toContain("not at fault")
    expect(verdict.message).toContain("Reset bay")
    expect(verdict.isKeepTryingSensible).toBe(false)
  })

  it("outranks a scattered pattern and a stall too", () => {
    const verdict = evaluateDrive(
      observation({
        hasDriveDisappeared: true,
        errorLbas: [
          10_000, 4_000_000, 9_000_000, 15_000_000,
        ],
        msSinceProgress: 600_000,
        recentThroughput: [0],
      }),
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("drive_disappeared")
  })
})

describe("evaluateDrive — a disc MakeMKV could not decrypt", () => {
  // A 4K disc whose key MakeMKV did not have (MSG:3303): a slow
  // start, then a stall, and five kernel I/O errors from its
  // attempts to read the encrypted data. Values made up.
  const undecryptable = observation({
    recentThroughput: [HEALTHY / 8, 0, 0],
    avgMsPerRead: 400,
    ioErrorDelta: 5,
    msSinceProgress: 600_000,
  })

  it("gave a disc verdict without the fact", () => {
    // The regression this rule exists for, kept visible.
    expect(
      evaluateDrive(undecryptable, baselineFor("drive-a"))
        .subject,
    ).toBe("disc")
  })

  it("names the missing key, not the disc", () => {
    const verdict = evaluateDrive(
      { ...undecryptable, hasVolumeKeyUnknown: true },
      baselineFor("drive-a"),
    )

    expect(verdict.kind).toBe("volume_key_unknown")
    expect(verdict.subject).toBe("system")
    expect(verdict.action).toBe("update_key_database")
    expect(verdict.isKeepTryingSensible).toBe(false)
    expect(verdict.message).toContain("decryption key")
    expect(verdict.message).toContain("not at fault")
    expect(verdict.message).toContain(
      "Update the key database, then press Reset bay",
    )
    expect(verdict.message).not.toMatch(/keydb|vuk|aacs/i)
  })

  it("is not MakeMKV's own key", () => {
    expect(
      evaluateDrive(
        { ...undecryptable, hasVolumeKeyUnknown: true },
        new Map(),
      ).action,
    ).not.toBe("refresh_key")
  })

  it("outranks a scattered pattern and a lost drive", () => {
    const verdict = evaluateDrive(
      observation({
        hasVolumeKeyUnknown: true,
        hasDriveDisappeared: true,
        errorLbas: [
          10_000, 4_000_000, 9_000_000, 15_000_000,
        ],
      }),
      new Map(),
    )

    expect(verdict.kind).toBe("volume_key_unknown")
  })
})

describe("evaluateHealth — correlation across drives", () => {
  const towerRootPortPath = "6-3.2.3"

  const towerDrive = (
    driveId: string,
    portPath: string,
    overrides: Partial<DriveObservation> = {},
  ): DriveObservation =>
    observation({
      driveId,
      hubChain: portPath
        .split(".")
        .slice(0, -1)
        .map((_, index, parts) =>
          parts.slice(0, index + 1).join("."),
        ),
      ...overrides,
    })

  it("blames the hub, not nine discs, when a bank drops", () => {
    // A failure that happens on real hardware. Without
    // this rule the owner is told to clean every disc he owns.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          recentThroughput: [0],
        }),
        towerDrive("d2", "6-3.2.3.2", {
          recentThroughput: [0],
        }),
        towerDrive("d3", "6-3.2.3.3", {
          recentThroughput: [0],
        }),
      ],
    })

    expect(result.hubFault).not.toBeNull()

    for (const driveId of ["d1", "d2", "d3"]) {
      expect(
        result.verdictsByDriveId.get(driveId)?.kind,
      ).toBe("hub_fault")
    }
  })

  it("points at the shared upstream link when the fault is tower-wide", () => {
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          recentThroughput: [0],
        }),
        towerDrive("d2", "6-3.2.3.2", {
          recentThroughput: [0],
        }),
      ],
    })

    const evidence =
      result.verdictsByDriveId
        .get("d1")
        ?.evidence.join(" ") ?? ""

    expect(evidence).toContain("Check its power first")
  })

  it("does not blame a hub for a single sick drive", () => {
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: baselineFor("d1"),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          recentThroughput: [0],
          errorLbas: [
            10_000, 4_000_000, 9_000_000, 15_000_000,
          ],
        }),
        towerDrive("d2", "6-3.2.3.2"),
      ],
    })

    expect(result.hubFault).toBeNull()
    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "disc_dirty",
    )
    expect(result.verdictsByDriveId.get("d2")?.kind).toBe(
      "ok",
    )
  })

  it("blames the shared hub when many drives leave the bus together", () => {
    // Generic port paths. Some of the drives sit behind an
    // internal chip two tiers down; the hub that dropped is the
    // one above all of them.
    const portPaths = [
      "6-3.2.3.1",
      "6-3.2.3.2",
      "6-3.2.3.3",
      "6-3.2.3.4",
      "6-3.2.3.7.1",
      "6-3.2.3.7.2",
      "6-3.2.3.7.4",
      "6-3.2.3.7.3.1",
      "6-3.2.3.7.3.2",
    ]

    const result = evaluateHealth({
      towerRootPortPath: "6-3.2.3",
      baselines: new Map(),
      observations: portPaths.map((portPath) =>
        towerDrive(portPath, portPath, {
          hasDriveDisappeared: true,
          errorLbas: [1_000, 1_000, 1_200, 1_200, 1_100],
        }),
      ),
    })

    expect(result.hubFault).toEqual({
      hubPath: "6-3.2.3",
      driveCount: 9,
    })

    for (const portPath of portPaths) {
      const verdict = result.verdictsByDriveId.get(portPath)

      expect(verdict?.kind).toBe("hub_fault")
      expect(verdict?.message).toBe(
        HUB_DISCONNECT_VERDICT_MESSAGE,
      )
    }
  })

  it("sends each drive of a shared event to its own card, one with no key too", () => {
    // Both drives left together; d1's disc also had no
    // decryption key, so Reset bay alone fails again there. A
    // saved verdict can show after a restart, with no live alert,
    // so neither says to press Reset bay on every bay.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
          hasVolumeKeyUnknown: true,
        }),
        towerDrive("d2", "6-3.2.3.2", {
          hasDriveDisappeared: true,
        }),
      ],
    })

    for (const driveId of ["d1", "d2"]) {
      const verdict = result.verdictsByDriveId.get(driveId)

      expect(verdict).toMatchObject({
        kind: "hub_fault",
        message: HUB_DISCONNECT_VERDICT_MESSAGE,
      })
      expect(verdict?.message).not.toContain("Reset bay")
    }
  })

  it("says a lone lost drive in the verdict of a disc with no key", () => {
    // No other drive left, so no hub alert names the lost drive.
    // The verdict's one instruction waits for the drive.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
          hasVolumeKeyUnknown: true,
        }),
      ],
    })

    expect(
      result.verdictsByDriveId.get("d1"),
    ).toMatchObject({
      kind: "volume_key_unknown",
      message: `${describeVolumeKeyUnknown({
        isDriveLost: true,
        isKeyExpired: false,
      })}.`,
    })
  })

  it("names the shared hub when an unrelated drive on another root left too", () => {
    // Two drives drop under one hub, and a third drops on another
    // root port in the same window. The pair is still a hub
    // fault; the third drive shares no hub with them.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
        }),
        towerDrive("d2", "6-3.2.3.2", {
          hasDriveDisappeared: true,
        }),
        towerDrive("d3", "9-2.1", {
          hasDriveDisappeared: true,
        }),
      ],
    })

    expect(result.hubFault).toEqual({
      hubPath: "6-3.2.3",
      driveCount: 2,
    })
    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "hub_fault",
    )
    expect(result.verdictsByDriveId.get("d2")?.kind).toBe(
      "hub_fault",
    )
    expect(result.verdictsByDriveId.get("d3")?.kind).toBe(
      "drive_disappeared",
    )
  })

  it("never counts one drive twice toward a hub", () => {
    // Two observations of the SAME drive are one drive that
    // left, not two drives agreeing on a hub.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
        }),
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
        }),
      ],
    })

    expect(result.hubFault).toBeNull()
    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "drive_disappeared",
    )
  })

  it("never counts one stalled drive twice toward a hub", () => {
    // The collapse rule must count drives too: two stalled
    // observations of one drive are not a hub fault.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
          recentThroughput: [0],
          msSinceProgress: 600_000,
        }),
        towerDrive("d1", "6-3.2.3.1", {
          recentThroughput: [0],
          msSinceProgress: 600_000,
        }),
      ],
    })

    expect(result.hubFault).toBeNull()
    expect(
      result.verdictsByDriveId.get("d1")?.kind,
    ).not.toBe("hub_fault")
  })

  it.each([
    ["the read error first", false],
    ["the lost drive first", true],
  ])(
    "keeps a lost drive's verdict in either order (%s)",
    (_, isLostFirst) => {
      // One drive, two observations: a genuine read error, and
      // the drive leaving. Once it left, nothing it reported is
      // disc evidence, whichever observation came first.
      const readError = towerDrive("d1", "6-3.2.3.1", {
        errorLbas: [40_000],
      })
      const lost = towerDrive("d1", "6-3.2.3.1", {
        hasDriveDisappeared: true,
      })

      const result = evaluateHealth({
        towerRootPortPath,
        baselines: new Map(),
        observations: isLostFirst
          ? [lost, readError]
          : [readError, lost],
      })

      expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
        "drive_disappeared",
      )
    },
  )

  it("names the drive, not a hub, when only one drive left", () => {
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: baselineFor("d1"),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasDriveDisappeared: true,
        }),
        towerDrive("d2", "6-3.2.3.2"),
      ],
    })

    expect(result.hubFault).toBeNull()
    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "drive_disappeared",
    )
    expect(result.verdictsByDriveId.get("d2")?.kind).toBe(
      "ok",
    )
  })

  it("does not blame a hub for several discs with no key", () => {
    // Three new discs with no key in one bank all stall. That is
    // the discs' missing keys, not the hub they share.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: ["1", "2", "3"].map((bay) =>
        towerDrive(`d${bay}`, `6-3.2.3.${bay}`, {
          hasVolumeKeyUnknown: true,
          recentThroughput: [0],
          msSinceProgress: 600_000,
        }),
      ),
    })

    expect(result.hubFault).toBeNull()

    for (const driveId of ["d1", "d2", "d3"]) {
      expect(
        result.verdictsByDriveId.get(driveId)?.kind,
      ).toBe("volume_key_unknown")
    }
  })

  it.each([
    ["a read error", { errorLbas: [40_000] }],
    ["a lost drive alone", { hasDriveDisappeared: true }],
  ])(
    "keeps a disc with no key over %s, in either order",
    (_, other) => {
      const keyUnknown = towerDrive("d1", "6-3.2.3.1", {
        hasVolumeKeyUnknown: true,
      })
      const otherObservation = towerDrive(
        "d1",
        "6-3.2.3.1",
        other,
      )

      for (const observations of [
        [otherObservation, keyUnknown],
        [keyUnknown, otherObservation],
      ]) {
        const result = evaluateHealth({
          towerRootPortPath,
          baselines: new Map(),
          observations,
        })

        expect(
          result.verdictsByDriveId.get("d1")?.kind,
        ).toBe("volume_key_unknown")
      }
    },
  )

  it("does not count another observation of a disc with no key toward a hub", () => {
    // The drive's stalled copy is reported twice, once with the
    // missing key. With one other stalled drive it must not make
    // two collapsed drives under one hub.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          recentThroughput: [0],
          msSinceProgress: 600_000,
        }),
        towerDrive("d1", "6-3.2.3.1", {
          hasVolumeKeyUnknown: true,
        }),
        towerDrive("d2", "6-3.2.3.2", {
          recentThroughput: [0],
          msSinceProgress: 600_000,
        }),
      ],
    })

    expect(result.hubFault).toBeNull()
    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "volume_key_unknown",
    )
  })

  it("lets a flap outrank a disc with no key", () => {
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasVolumeKeyUnknown: true,
        }),
        towerDrive("d1", "6-3.2.3.1", {
          enumerationEvents: 99,
        }),
      ],
    })

    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "enumeration_flap",
    )
  })

  it("lets key expiry outrank a disc with no key", () => {
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasKeyExpired: true,
        }),
        towerDrive("d2", "6-3.2.3.2", {
          hasVolumeKeyUnknown: true,
        }),
      ],
    })

    expect(result.verdictsByDriveId.get("d2")?.kind).toBe(
      "key_expired",
    )
  })

  it("lets key expiry outrank every other signal", () => {
    // Mass rip failure from an expired key must never be
    // reported as a shelf full of bad discs.
    const result = evaluateHealth({
      towerRootPortPath,
      baselines: new Map(),
      observations: [
        towerDrive("d1", "6-3.2.3.1", {
          hasKeyExpired: true,
          recentThroughput: [0],
        }),
        towerDrive("d2", "6-3.2.3.2", {
          recentThroughput: [0],
        }),
      ],
    })

    expect(result.verdictsByDriveId.get("d1")?.kind).toBe(
      "key_expired",
    )
    expect(result.verdictsByDriveId.get("d2")?.kind).toBe(
      "key_expired",
    )
    expect(result.verdictsByDriveId.get("d1")?.action).toBe(
      "refresh_key",
    )
  })
})
