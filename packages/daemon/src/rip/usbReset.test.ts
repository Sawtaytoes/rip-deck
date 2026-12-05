import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

import {
  resetUsbDrive,
  USB_BIND_PATH,
  USB_UNBIND_PATH,
  type UsbResetDeps,
} from "./usbReset.ts"

const SLOT_6_DEVICE_PATH =
  "/sys/devices/pci/usb3/3-2/3-2.3/3-2.3.4/3-2.3.4.1/3-2.3.4.1:1.0/host25/target25:0:0/25:0:0:0/block/sr3"

describe("resetUsbDrive", () => {
  it("unbinds and rebinds only the exact drive id", async () => {
    const write = vi.fn(async () => {})
    const wait = vi.fn<UsbResetDeps["wait"]>(async () => {})

    await resetUsbDrive(
      { driveId: "3-2.3.4.1", kernelName: "sr3" },
      {
        resolvePath: async () => SLOT_6_DEVICE_PATH,
        write,
        wait,
      },
    )

    expect(write.mock.calls).toEqual([
      [USB_UNBIND_PATH, "3-2.3.4.1"],
      [USB_BIND_PATH, "3-2.3.4.1"],
    ])
    expect(wait).toHaveBeenCalledTimes(2)
  })

  it("refuses a drive id that does not own the kernel device", async () => {
    const write = vi.fn(async () => {})

    await expect(
      resetUsbDrive(
        { driveId: "3-2.3.4.1", kernelName: "sr3" },
        {
          resolvePath: async () =>
            "/sys/devices/pci/usb3/3-2.3.4.2:1.0/host25/block/sr3",
          write,
          wait: async () => {},
        },
      ),
    ).rejects.toThrow("does not match")
    expect(write).not.toHaveBeenCalled()
  })

  it("holds the process open between the unbind and the bind, and not after", async () => {
    const steps: string[] = []

    await resetUsbDrive(
      { driveId: "3-2.3.4.1", kernelName: "sr3" },
      {
        resolvePath: async () => SLOT_6_DEVICE_PATH,
        write: async (path) => {
          steps.push(`write ${path}`)
        },
        wait: async ({ isHoldingProcessOpen }) => {
          steps.push(
            isHoldingProcessOpen
              ? "wait, holding the process open"
              : "wait",
          )
        },
      },
    )

    expect(steps).toEqual([
      `write ${USB_UNBIND_PATH}`,
      "wait, holding the process open",
      `write ${USB_BIND_PATH}`,
      "wait",
    ])
  })
})

/**
 * The injected waits above cannot show what a real timer does to
 * a real process, and that is the fault this guards against: the
 * watcher stops waiting for a slow reset, the daemon finishes
 * shutting down, and the process ends between the unbind and the
 * bind. The drive is then off the bus until someone replugs it.
 *
 * So this runs the REAL waits in a real Node process that has
 * nothing else to do, and asserts that the bind is written
 * before that process ends. With the first wait unreferenced the
 * process ends after the unbind, and only one line is written.
 */
describe("the real USB reset waits", () => {
  it("writes the bind even when nothing else holds the process open", async () => {
    const fixturePath = fileURLToPath(
      new URL(
        "./testFixtures/usbResetThenNothing.ts",
        import.meta.url,
      ),
    )
    const workDir = await mkdtemp(
      join(tmpdir(), "rip-deck-usb-reset-"),
    )
    const writeLogPath = join(workDir, "writes.log")

    const fixture = spawn(
      process.execPath,
      ["--import", "tsx", fixturePath, writeLogPath],
      {
        cwd: dirname(fixturePath),
        stdio: ["ignore", "ignore", "pipe"],
      },
    )

    let stderr = ""
    fixture.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })

    const [exitCode] = (await once(fixture, "close")) as [
      number | null,
    ]

    try {
      // What the fixture said, when it failed. A warning line
      // from Node on a clean exit is not a fault of the reset.
      expect(exitCode === 0 ? "" : stderr).toBe("")
      expect(exitCode).toBe(0)
      expect(await readFile(writeLogPath, "utf8")).toBe(
        `${USB_UNBIND_PATH}\n${USB_BIND_PATH}\n`,
      )
    } finally {
      await rm(workDir, { recursive: true })
    }
  }, 30_000)
})
