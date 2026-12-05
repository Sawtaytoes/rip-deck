import { describe, expect, it } from "vitest"
import {
  isAttachedDrive,
  parseDriveName,
} from "./driveName.ts"

/**
 * Inputs follow the shape of MakeMKV's DRV names; the models,
 * firmware revisions, and serials are made up.
 */

describe("parseDriveName", () => {
  it("parses a name with padded internal spaces", () => {
    expect(
      parseDriveName(
        "BD-RE EXAMPLE BD-RW   BD-X300 1.00 EXAMPLE00007",
      ),
    ).toEqual({
      driveType: "BD-RE",
      vendor: "EXAMPLE",
      model: "BD-RW BD-X300",
      firmwareRevision: "1.00",
      firmwareSerial: "EXAMPLE00007",
    })
  })

  it("parses a one-word model name", () => {
    expect(
      parseDriveName(
        "BD-RE EXAMPLE BD-U100 2.00 EXAMPLE00001",
      ),
    ).toEqual({
      driveType: "BD-RE",
      vendor: "EXAMPLE",
      model: "BD-U100",
      firmwareRevision: "2.00",
      firmwareSerial: "EXAMPLE00001",
    })
  })

  it("extracts a serial even when the model lies", () => {
    // A cross-flashed drive can report another vendor's
    // model. The model string is unusable for
    // identity; the serial is intact and is what we key on.
    const parsed = parseDriveName(
      "BD-RE EXAMPLE BD-U100 2.00 EXAMPLE00002",
    )

    expect(parsed?.firmwareSerial).toBe("EXAMPLE00002")
  })

  it("returns null for MakeMKV's empty padding bays", () => {
    expect(parseDriveName("")).toBeNull()
  })

  it("refuses a name whose layout it does not recognise", () => {
    // Better to resolve nothing than to assign a wrong serial.
    expect(
      parseDriveName("SOME RANDOM DRIVE NAME"),
    ).toBeNull()
  })
})

describe("isAttachedDrive", () => {
  it("accepts a real drive", () => {
    expect(
      isAttachedDrive({
        devicePath: "/dev/sr2",
        driveName:
          "BD-RE EXAMPLE BD-U100 2.00 EXAMPLE00001",
      }),
    ).toBe(true)
  })

  it("rejects the padding bays MakeMKV always emits", () => {
    // MakeMKV pads its drive list to 16 entries after the
    // attached drives.
    expect(
      isAttachedDrive({ devicePath: "", driveName: "" }),
    ).toBe(false)
  })
})
