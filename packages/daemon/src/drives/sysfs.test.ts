import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"
import {
  portPathFromPortName,
  readPhysicalHubChain,
} from "./sysfs.ts"

/**
 * A made-up `/sys/bus/usb/devices`: one USB 3 hub seen as `1-5.2`
 * (High Speed) and `2-5.2` (SuperSpeed), on root port 5 of buses 1
 * and 2, plus an unrelated root port `1-4` with no companion.
 */
let root: string

const port = async (...segments: string[]) => {
  const path = join(root, ...segments)

  await mkdir(path, { recursive: true })

  return path
}

const link = (from: string, to: string) =>
  symlink(to, join(from, "peer"))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rip-deck-sysfs-"))

  const usb1Port5 = await port(
    "usb1",
    "1-0:1.0",
    "usb1-port5",
  )
  const usb2Port5 = await port(
    "usb2",
    "2-0:1.0",
    "usb2-port5",
  )
  const highSpeedPort = await port(
    "1-5",
    "1-5:1.0",
    "1-5-port2",
  )
  const superSpeedPort = await port(
    "2-5",
    "2-5:1.0",
    "2-5-port2",
  )

  await port("usb1", "1-0:1.0", "usb1-port4")
  await link(usb1Port5, usb2Port5)
  await link(usb2Port5, usb1Port5)
  await link(highSpeedPort, superSpeedPort)
  await link(superSpeedPort, highSpeedPort)
})

afterEach(async () => {
  await rm(root, { recursive: true })
})

describe("the physical hubs above a drive", () => {
  it("names a hub by both of its speeds when the links agree", async () => {
    const expected = ["1-5/2-5", "1-5.2/2-5.2"]

    expect(
      await readPhysicalHubChain("1-5.2.1", root),
    ).toEqual(expected)
    expect(
      await readPhysicalHubChain("2-5.2.4", root),
    ).toEqual(expected)
  })

  it("keeps a port path with no companion as it is", async () => {
    expect(
      await readPhysicalHubChain("1-4.1", root),
    ).toEqual(["1-4"])
  })

  it("does not join on a link that does not point back", async () => {
    const lonely = await port("1-4", "1-4:1.0", "1-4-port1")

    // Port 1 of `1-4` claims the SuperSpeed side of `2-5.2`, but
    // that port's own link names `1-5.2`.
    await link(
      lonely,
      join(root, "2-5", "2-5:1.0", "2-5-port2"),
    )

    expect(
      await readPhysicalHubChain("1-4.1.2", root),
    ).toEqual(["1-4", "1-4.1"])
  })

  it("reads sysfs port names", () => {
    expect(portPathFromPortName("usb2-port5")).toBe("2-5")
    expect(portPathFromPortName("1-5.2-port4")).toBe(
      "1-5.2.4",
    )
    expect(portPathFromPortName("not-a-port")).toBe(null)
  })
})
