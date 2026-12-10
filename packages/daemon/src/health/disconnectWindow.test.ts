import { describe, expect, it } from "vitest"
import {
  createDisconnectWindow,
  DISCONNECT_WINDOW_MS,
  type DriveDisconnect,
  NO_LOST_DRIVE,
  settleDisconnect,
  trackLostDrive,
} from "./disconnectWindow.ts"

// Every USB port path in this file is made up.
const disconnect = (
  usbPortPath: string,
  atMs: number,
): DriveDisconnect => ({
  driveId: usbPortPath,
  usbPortPath,
  atMs,
  // The monotonic clock matches the wall clock unless a test
  // says otherwise.
  atMonoMs: atMs,
  jobId: `job-${usbPortPath}-${String(atMs)}`,
})

const peerIds = (
  window: ReturnType<typeof createDisconnectWindow>,
  entry: DriveDisconnect,
) =>
  window
    .peersOf(entry)
    .map((peer) => peer.driveId)
    .sort()

describe("the window of recent lost drives", () => {
  it("joins drives under one root that left close together", () => {
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)
    const second = disconnect("6-3.2.3.2", 1_000_400)

    window.record(first)
    window.record(second)

    expect(peerIds(window, first)).toEqual(["6-3.2.3.2"])
    expect(window.listEvents()).toEqual([
      {
        id: "disconnect:job-6-3.2.3.1-1000000",
        rootPath: "6-3",
        hubPath: "6-3.2.3",
        atMs: 1_000_000,
        hasKeyExpired: false,
        drives: [first, second],
      },
    ])
  })

  it("keeps drives that left far apart as separate", () => {
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)
    const later = disconnect(
      "6-3.2.3.2",
      1_000_000 + DISCONNECT_WINDOW_MS + 1,
    )

    window.record(first)
    window.record(later)

    expect(peerIds(window, first)).toEqual([])
    expect(window.listEvents()).toEqual([])
  })

  it("never joins drives on different root ports", () => {
    // Two drives under one hub, and an unrelated drive on another
    // root port at the same moment. The pair is still one event
    // under its own hub.
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)
    const second = disconnect("6-3.2.3.2", 1_000_100)
    const unrelated = disconnect("9-2.1", 1_000_050)

    window.record(first)
    window.record(second)
    window.record(unrelated)

    expect(peerIds(window, first)).toEqual(["6-3.2.3.2"])
    expect(peerIds(window, unrelated)).toEqual([])
    expect(
      window.listEvents().map((event) => event.hubPath),
    ).toEqual(["6-3.2.3"])
  })

  it("keeps two events under one hub apart, with their own ids", () => {
    const window = createDisconnectWindow()

    for (const entry of [
      disconnect("6-3.2.3.1", 1_000_000),
      disconnect("6-3.2.3.2", 1_000_100),
      disconnect("6-3.2.3.1", 2_000_000),
      disconnect("6-3.2.3.3", 2_000_100),
    ]) {
      window.record(entry)
    }

    expect(
      window.listEvents().map((event) => event.id),
    ).toEqual([
      "disconnect:job-6-3.2.3.1-1000000",
      "disconnect:job-6-3.2.3.1-2000000",
    ])
  })

  it("keeps an event's id when a late sibling moves its hub up", () => {
    // A third drive behind a neighbouring chip joins the event.
    // The deepest shared hub moves up a tier; the id must not,
    // or the dashboard would see a new alert.
    const window = createDisconnectWindow()

    window.record(disconnect("6-3.2.3.6.1", 1_000_000))
    window.record(disconnect("6-3.2.3.6.2", 1_000_100))

    const [before] = window.listEvents()

    window.record(disconnect("6-3.2.3.1", 1_003_000))

    const [after] = window.listEvents()

    expect(before?.hubPath).toBe("6-3.2.3.6")
    expect(after?.hubPath).toBe("6-3.2.3")
    expect(after?.id).toBe(before?.id)
    expect(after?.drives).toHaveLength(3)
  })

  it("never counts one drive twice", () => {
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)

    window.record(first)
    window.record(disconnect("6-3.2.3.1", 1_000_100))

    expect(peerIds(window, first)).toEqual([])
    expect(window.listEvents()).toEqual([])
  })

  it("keeps an unresolved event through age and count eviction", () => {
    const window = createDisconnectWindow({ maxEntries: 3 })
    const shown = new Set(["job-a", "job-b"])

    window.setShownJobIdsReader(() => shown)
    window.record({
      ...disconnect("6-3.2.3.1", 1_000_000),
      jobId: "job-a",
    })
    window.record({
      ...disconnect("6-3.2.3.2", 1_000_100),
      jobId: "job-b",
    })

    const [before] = window.listEvents()

    for (const index of [1, 2, 3, 4, 5]) {
      window.record(
        disconnect(
          `3-${String(index)}.1`,
          1_000_000 + 25 * 60 * 60 * 1000 + index,
        ),
      )
    }

    expect(window.listEvents()).toEqual([before])
  })

  it("lets a resolved event go, by age and by count", () => {
    // Nothing is shown any more: the bays were reset.
    const window = createDisconnectWindow({ maxEntries: 3 })

    window.record(disconnect("6-3.2.3.1", 1_000_000))
    window.record(disconnect("6-3.2.3.2", 1_000_100))
    window.record(
      disconnect("9-2.1", 1_000_000 + 25 * 60 * 60 * 1000),
    )

    expect(window.listEvents()).toEqual([])

    const byCount = createDisconnectWindow({
      maxEntries: 3,
    })

    byCount.record(disconnect("6-3.2.3.1", 1_000_000))
    byCount.record(disconnect("6-3.2.3.2", 1_000_100))
    byCount.record(disconnect("7-4.3", 2_000_000))
    byCount.record(disconnect("7-5.3", 3_000_000))
    byCount.record(disconnect("3-3.1", 4_000_000))

    expect(byCount.listEvents()).toEqual([])
  })

  it("merges a job's final facts and keeps an expired key sticky", () => {
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)

    window.record(first)
    window.record(disconnect("6-3.2.3.2", 1_000_100))
    window.record({ ...first, hasKeyExpired: true })
    // A later summary that no longer flags the key cannot clear it.
    window.record({ ...first, hasKeyExpired: false })

    const [event] = window.listEvents()

    expect(event?.drives).toHaveLength(2)
    expect(event?.hasKeyExpired).toBe(true)
    expect(
      event?.drives.find(
        (drive) => drive.driveId === "6-3.2.3.1",
      )?.hasKeyExpired,
    ).toBe(true)
  })

  it("joins the two speeds of one USB 3 hub", () => {
    // One physical hub appears as `1-5.2` on the High Speed bus
    // and `2-5.2` on the SuperSpeed bus. Their `peer` links name
    // both, so both drives carry the same physical chain.
    const window = createDisconnectWindow()
    const physicalHubChain = ["1-5/2-5", "1-5.2/2-5.2"]
    const highSpeed = {
      ...disconnect("1-5.2.1", 1_000_000),
      physicalHubChain,
    }
    const superSpeed = {
      ...disconnect("2-5.2.4", 1_000_200),
      physicalHubChain,
    }

    window.record(highSpeed)
    window.record(superSpeed)

    expect(peerIds(window, highSpeed)).toEqual(["2-5.2.4"])
    expect(window.peersOf(highSpeed)).toEqual([
      {
        driveId: "2-5.2.4",
        usbPortPath: "2-5.2.4",
        atMs: 1_000_200,
        physicalHubChain,
      },
    ])
    expect(window.listEvents()).toMatchObject([
      {
        id: "disconnect:job-1-5.2.1-1000000",
        rootPath: "1-5/2-5",
        hubPath: "1-5.2/2-5.2",
      },
    ])
  })

  it("meets siblings whose companion read failed on either speed", () => {
    // One drive read its hub's `peer` links; siblings on both
    // speeds could not. Normalizing chains across the window
    // still groups all three under the physical hub.
    const window = createDisconnectWindow()
    const rawHighSpeed = disconnect("1-5.2.1", 1_000_000)
    const rawSuperSpeed = disconnect("2-5.2.4", 1_000_100)
    const paired = {
      ...disconnect("2-5.2.2", 1_000_200),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    }

    window.record(paired)
    window.record(rawSuperSpeed)
    window.record(rawHighSpeed)

    expect(peerIds(window, paired)).toEqual([
      "1-5.2.1",
      "2-5.2.4",
    ])
    expect(window.listEvents()).toMatchObject([
      {
        id: "disconnect:job-1-5.2.1-1000000",
        rootPath: "1-5/2-5",
        hubPath: "1-5.2/2-5.2",
        drives: [rawHighSpeed, rawSuperSpeed, paired],
      },
    ])
  })

  it("never puts a bay's next job into its last job's event", () => {
    // Bays A and B drop together, and A's key had expired. The
    // key is refreshed, A is reset, and A's new job drops alone
    // ten seconds later while B still shows its failure.
    const shown = new Set(["job-a1", "job-b1"])
    const window = createDisconnectWindow()

    window.setShownJobIdsReader(() => shown)
    window.record({
      ...disconnect("6-3.2.3.1", 1_000_000),
      jobId: "job-a1",
      hasKeyExpired: true,
    })
    window.record({
      ...disconnect("6-3.2.3.2", 1_000_100),
      jobId: "job-b1",
    })

    shown.delete("job-a1")
    shown.add("job-a2")

    const again = {
      ...disconnect("6-3.2.3.1", 1_010_000),
      jobId: "job-a2",
    }

    window.record(again)

    expect(peerIds(window, again)).toEqual([])
    expect(window.listEvents()).toMatchObject([
      {
        id: "disconnect:job-a1",
        rootPath: "6-3",
        hasKeyExpired: true,
        drives: [{ jobId: "job-a1" }, { jobId: "job-b1" }],
      },
    ])
  })

  it("gives the same events regardless of recording order", () => {
    // Three bays at 0, 29, and 35 seconds: the 30-second window
    // starts at the first drop, even when recorded in reverse.
    const first = disconnect("6-3.2.3.1", 1_000_000)
    const second = disconnect("6-3.2.3.2", 1_029_000)
    const third = disconnect("6-3.2.3.3", 1_035_000)
    const window = createDisconnectWindow()

    window.record(third)
    window.record(second)
    window.record(first)

    expect(window.listEvents()).toEqual([
      {
        id: "disconnect:job-6-3.2.3.1-1000000",
        rootPath: "6-3",
        hubPath: "6-3.2.3",
        atMs: 1_000_000,
        hasKeyExpired: false,
        drives: [first, second],
      },
    ])
  })

  it("groups by the monotonic clock, not the wall clock", () => {
    // Wall clock steps back an hour between two drops 200 ms apart:
    // still one event. A later rip at the same wall clock time but
    // a minute later monotonically stays its own event.
    const window = createDisconnectWindow()
    const first = {
      ...disconnect("6-3.2.3.1", 5_000_000),
      jobId: "job-1",
    }
    const second = {
      ...disconnect(
        "6-3.2.3.2",
        5_000_000 - 60 * 60 * 1000,
      ),
      atMonoMs: 5_000_200,
      jobId: "job-2",
    }
    const later = {
      ...disconnect("6-3.2.3.1", 5_000_000),
      atMonoMs: 5_060_000,
      jobId: "job-3",
    }
    const laterSibling = {
      ...disconnect("6-3.2.3.2", 5_000_100),
      atMonoMs: 5_060_100,
      jobId: "job-4",
    }

    for (const entry of [
      first,
      second,
      later,
      laterSibling,
    ]) {
      window.record(entry)
    }

    expect(peerIds(window, first)).toEqual(["6-3.2.3.2"])
    expect(
      window.listEvents().map((event) => event.id),
    ).toEqual(["disconnect:job-1", "disconnect:job-3"])
  })

  it("keeps a rip that started after the event out of it", () => {
    // A (expired key) and B drop together. A is reset, and a new
    // rip starts on C. Both drop five seconds after the event
    // began, while B still shows its failure. Neither was running
    // when the hub reset, so they are a new event, without the key.
    const shown = new Set(["job-b1"])
    const window = createDisconnectWindow()

    window.setShownJobIdsReader(() => shown)
    window.record({
      ...disconnect("6-3.2.3.1", 1_000_000),
      jobId: "job-a1",
      jobStartedAtMonoMs: 0,
      hasKeyExpired: true,
    })
    window.record({
      ...disconnect("6-3.2.3.2", 1_000_000),
      jobId: "job-b1",
      jobStartedAtMonoMs: 0,
    })

    shown.add("job-a2")
    shown.add("job-c1")

    const c = {
      ...disconnect("6-3.2.3.3", 1_005_000),
      jobId: "job-c1",
      jobStartedAtMonoMs: 1_003_000,
    }

    window.record({
      ...disconnect("6-3.2.3.1", 1_005_000),
      jobId: "job-a2",
      jobStartedAtMonoMs: 1_002_000,
    })
    window.record(c)

    expect(peerIds(window, c)).toEqual(["6-3.2.3.1"])
    expect(window.listEvents()).toMatchObject([
      {
        id: "disconnect:job-a1",
        rootPath: "6-3",
        hasKeyExpired: true,
        drives: [{ jobId: "job-a1" }, { jobId: "job-b1" }],
      },
      {
        id: "disconnect:job-a2",
        rootPath: "6-3",
        hasKeyExpired: false,
        drives: [{ jobId: "job-a2" }, { jobId: "job-c1" }],
      },
    ])
  })

  it("never lets chained drops stretch an event past the window", () => {
    // Drops at 0 s, 29 s, and 58 s: the third is within 30 s of
    // the second, but past 30 s from the event's first drop.
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)
    const second = disconnect("6-3.2.3.2", 1_029_000)
    const third = disconnect("6-3.2.3.3", 1_058_000)

    window.record(first)
    window.record(second)
    window.record(third)

    expect(peerIds(window, third)).toEqual([])
    expect(window.listEvents()).toMatchObject([
      { drives: [first, second] },
    ])
  })
})

describe("waiting for the siblings of a lost drive", () => {
  it("returns the drives that left while it waited", async () => {
    const window = createDisconnectWindow()
    const mine = disconnect("6-3.2.3.1", 1_000_000)
    let monoMs = 0

    window.record(mine)

    const settled = settleDisconnect({
      window,
      disconnect: mine,
      lostAtMonoMs: 0,
      settleMs: 20,
      monoNow: () => monoMs,
    })

    // A sibling notices during the wait.
    window.record(disconnect("6-3.2.3.2", 1_000_300))
    monoMs = 21

    expect(
      (await settled).peers.map((peer) => peer.driveId),
    ).toEqual(["6-3.2.3.2"])
  })

  it("does not wait once the deadline has passed", async () => {
    const window = createDisconnectWindow()
    const mine = disconnect("6-3.2.3.1", 1_000_000)

    window.record(mine)

    const startedAt = performance.now()

    await settleDisconnect({
      window,
      disconnect: mine,
      lostAtMonoMs: 0,
      settleMs: 60_000,
      monoNow: () => 60_001,
    })

    expect(performance.now() - startedAt).toBeLessThan(
      1_000,
    )
  })

  it("records a lost drive the rip never saw a line for", async () => {
    // A termination of `drive_disappeared` with no lost-drive
    // line: the drive is recorded when the rip ends.
    const window = createDisconnectWindow()
    const mine = disconnect("6-3.2.3.1", 1_000_000)

    window.record(disconnect("6-3.2.3.2", 1_000_100))

    const { peers } = await settleDisconnect({
      window,
      disconnect: mine,
      lostAtMonoMs: null,
      settleMs: 0,
    })

    expect(peers.map((peer) => peer.driveId)).toEqual([
      "6-3.2.3.2",
    ])
    expect(window.listEvents()).toHaveLength(1)
  })
})

describe("a rip's own lost drive, line by line", () => {
  it("records the drive at once, and an expired key the moment it is reported", () => {
    const window = createDisconnectWindow()
    const toDisconnect = (
      atMs: number,
      atMonoMs: number,
    ): DriveDisconnect => ({
      ...disconnect("6-3.2.3.1", atMs),
      atMonoMs,
      jobId: "job-a",
    })
    const line = (input: {
      tracker: typeof NO_LOST_DRIVE
      isDriveGone: boolean
      hasKeyExpired: boolean
      atMs: number
    }) =>
      trackLostDrive({
        ...input,
        window,
        toDisconnect,
        monoMs: input.atMs,
      })

    window.record(disconnect("6-3.2.3.2", 1_000_000))

    // A line before the drive left records nothing.
    let tracker = line({
      tracker: NO_LOST_DRIVE,
      isDriveGone: false,
      hasKeyExpired: false,
      atMs: 999_000,
    })

    expect(window.listEvents()).toEqual([])

    tracker = line({
      tracker,
      isDriveGone: true,
      hasKeyExpired: false,
      atMs: 1_000_100,
    })

    expect(window.listEvents()[0]?.hasKeyExpired).toBe(
      false,
    )

    // The key fails on a later line, while the rip still runs.
    tracker = line({
      tracker,
      isDriveGone: true,
      hasKeyExpired: true,
      atMs: 1_000_900,
    })

    const [event] = window.listEvents()

    expect(event?.hasKeyExpired).toBe(true)
    expect(event?.drives).toHaveLength(2)
    expect(tracker).toEqual({
      lostAtMs: 1_000_100,
      lostAtMonoMs: 1_000_100,
      isKeyExpiryRecorded: true,
      isKeyUnknownRecorded: false,
    })

    // The disc's key is missing too, reported later still. The
    // drive's entry says so at once, and the expired key stays.
    tracker = trackLostDrive({
      tracker,
      window,
      toDisconnect,
      isDriveGone: true,
      hasKeyExpired: true,
      hasVolumeKeyUnknown: true,
      atMs: 1_001_000,
      monoMs: 1_001_000,
    })

    const [later] = window.listEvents()

    expect(later?.hasKeyExpired).toBe(true)
    expect(
      later?.drives.find((drive) => drive.jobId === "job-a")
        ?.hasVolumeKeyUnknown,
    ).toBe(true)
    expect(tracker.isKeyUnknownRecorded).toBe(true)
  })
})
