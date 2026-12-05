import { describe, expect, it } from "vitest"
import {
  createDisconnectWindow,
  DISCONNECT_SETTLE_MS,
  DISCONNECT_WINDOW_MS,
  type DriveDisconnect,
  NO_LOST_DRIVE,
  settleDisconnect,
  trackLostDrive,
  untilAborted,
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

  it("keeps an unresolved event through a much later disconnect", () => {
    // Two bays share an event and are not reset. A day later a
    // drive on another root port drops. The event is still shown,
    // so it keeps its id and both drives.
    const window = createDisconnectWindow()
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

    window.record(
      disconnect("9-2.1", 1_000_000 + 25 * 60 * 60 * 1000),
    )

    expect(window.listEvents()).toEqual([before])
  })

  it("keeps an unresolved event when many other disconnects arrive", () => {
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

    for (const index of [1, 2, 3, 4, 5, 6]) {
      window.record(
        disconnect(
          `3-${String(index)}.1`,
          2_000_000 + index,
        ),
      )
    }

    expect(window.listEvents()[0]).toEqual(before)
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

  it("merges a job's final facts into its first record", () => {
    const window = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 1_000_000)

    window.record(first)
    window.record(disconnect("6-3.2.3.2", 1_000_100))
    window.record({ ...first, hasKeyExpired: true })

    const [event] = window.listEvents()

    expect(event?.drives).toHaveLength(2)
    expect(
      event?.drives.find(
        (drive) => drive.driveId === "6-3.2.3.1",
      )?.hasKeyExpired,
    ).toBe(true)
  })

  it("keeps an expired key on the event after its bay is reset", () => {
    // Bay A reported an expired key; its record is then merged
    // with a final summary that no longer says so, and the bay is
    // reset. The event still knows: bay B cannot rip either.
    const window = createDisconnectWindow()
    const first = {
      ...disconnect("6-3.2.3.1", 1_000_000),
      hasKeyExpired: true,
    }

    window.record(first)
    window.record(disconnect("6-3.2.3.2", 1_000_100))
    window.record({ ...first, hasKeyExpired: false })

    expect(window.listEvents()[0]?.hasKeyExpired).toBe(true)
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

  it("keeps genuinely unrelated root ports apart", () => {
    // Three drives on three different root ports, one with a
    // confirmed companion and two without: no shared path, so no
    // shared root and no event.
    const window = createDisconnectWindow()
    const onHub = {
      ...disconnect("2-5.2.1", 1_000_000),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    }
    const elsewhere = {
      ...disconnect("1-4.1", 1_000_100),
      physicalHubChain: ["1-4"],
    }
    // No companion read: its raw chain shares no path either.
    const unread = disconnect("7-4.4.4", 1_000_200)

    window.record(onHub)
    window.record(elsewhere)
    window.record(unread)

    expect(peerIds(window, onHub)).toEqual([])
    expect(peerIds(window, elsewhere)).toEqual([])
    expect(window.listEvents()).toEqual([])
  })

  it("meets a sibling whose companion read failed", () => {
    // One drive read its hub's `peer` links, its sibling under the
    // same hub could not. The raw path is part of the paired name,
    // so they still share the root and the hub.
    const window = createDisconnectWindow()
    const paired = {
      ...disconnect("1-5.2.1", 1_000_000),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    }
    const raw = disconnect("1-5.2.3", 1_000_200)

    window.record(raw)
    window.record(paired)

    expect(peerIds(window, paired)).toEqual(["1-5.2.3"])
    expect(window.listEvents()).toMatchObject([
      { hubPath: "1-5.2/2-5.2", drives: [paired, raw] },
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

  it("gives the same events in any order the disconnects arrive", () => {
    // Three bays at 0, 29, and 35 seconds. The event starts at the
    // first and lasts 30 seconds, whatever order they were recorded.
    const entries = [
      disconnect("6-3.2.3.1", 1_000_000),
      disconnect("6-3.2.3.2", 1_029_000),
      disconnect("6-3.2.3.3", 1_035_000),
    ]
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]

    for (const order of orders) {
      const window = createDisconnectWindow()

      for (const index of order) {
        const entry = entries[index]

        if (entry !== undefined) window.record(entry)
      }

      expect(window.listEvents()).toEqual([
        {
          id: "disconnect:job-6-3.2.3.1-1000000",
          rootPath: "6-3",
          hubPath: "6-3.2.3",
          atMs: 1_000_000,
          hasKeyExpired: false,
          drives: [entries[0], entries[1]],
        },
      ])
    }
  })

  it("groups by the monotonic clock, not the wall clock", () => {
    // The wall clock steps back an hour between two drops that
    // were 200 ms apart: still one event. Two drops a minute apart
    // whose wall-clock times happen to be close: still two.
    const stepped = createDisconnectWindow()
    const first = disconnect("6-3.2.3.1", 5_000_000)
    const second = {
      ...disconnect(
        "6-3.2.3.2",
        5_000_000 - 60 * 60 * 1000,
      ),
      atMonoMs: 5_000_200,
    }

    stepped.record(first)
    stepped.record(second)

    expect(peerIds(stepped, first)).toEqual(["6-3.2.3.2"])

    const apart = createDisconnectWindow()
    const early = disconnect("6-3.2.3.1", 5_000_000)
    const late = {
      ...disconnect("6-3.2.3.2", 5_000_100),
      atMonoMs: 5_060_000,
    }

    apart.record(early)
    apart.record(late)

    expect(peerIds(apart, early)).toEqual([])
  })

  it("names one hub from a raw path on each speed and a confirmed pair, in any order", () => {
    // A read no `peer` links and sits on the High Speed side, B
    // read none and sits on the SuperSpeed side, and C confirmed
    // the pair. C's pair names A's and B's hubs too, whatever
    // order the three were recorded in.
    const physicalHubChain = ["1-5/2-5", "1-5.2/2-5.2"]
    const entries = [
      disconnect("1-5.2.1", 1_000_000),
      disconnect("2-5.2.4", 1_000_100),
      {
        ...disconnect("2-5.2.2", 1_000_200),
        physicalHubChain,
      },
    ]
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]

    for (const order of orders) {
      const window = createDisconnectWindow()

      for (const index of order) {
        const entry = entries[index]

        if (entry !== undefined) window.record(entry)
      }

      expect(window.listEvents()).toMatchObject([
        {
          id: "disconnect:job-1-5.2.1-1000000",
          rootPath: "1-5/2-5",
          hubPath: "1-5.2/2-5.2",
        },
      ])
      expect(window.listEvents()[0]?.drives).toHaveLength(3)
    }
  })

  it("keeps two jobs apart when the wall clock rolls back", () => {
    // A rip and its sibling drop. The wall clock is then set back,
    // and a later rip on the same drive drops at the same
    // wall-clock time. It does not overwrite the first job, and
    // its event gets its own id.
    const window = createDisconnectWindow()
    const first = {
      ...disconnect("6-3.2.3.1", 1_000_000),
      jobId: "job-1",
    }
    const sibling = {
      ...disconnect("6-3.2.3.2", 1_000_100),
      jobId: "job-2",
    }
    const later = {
      ...disconnect("6-3.2.3.1", 1_000_000),
      atMonoMs: 2_000_000,
      jobId: "job-3",
    }
    const laterSibling = {
      ...disconnect("6-3.2.3.2", 1_000_100),
      atMonoMs: 2_000_100,
      jobId: "job-4",
    }

    for (const entry of [
      first,
      sibling,
      later,
      laterSibling,
    ]) {
      window.record(entry)
    }

    expect(peerIds(window, first)).toEqual(["6-3.2.3.2"])
    expect(window.peersOf(first)[0]?.atMs).toBe(1_000_100)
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

  it("never lets one drive that keeps dropping stretch an event", () => {
    // Bays A and B drop together. A stays on the tower. B is reset
    // and drops again every 29 seconds. Each drop is within 30
    // seconds of the one before, but an event spans at most the
    // window from its first disconnect, so A is never a peer of a
    // later B job, and the stored events stay bounded.
    const shown = new Set(["job-a"])
    const window = createDisconnectWindow({ maxEntries: 4 })

    window.setShownJobIdsReader(() => shown)
    window.record({
      ...disconnect("6-3.2.3.1", 1_000_000),
      jobId: "job-a",
    })
    window.record({
      ...disconnect("6-3.2.3.2", 1_000_000),
      jobId: "job-b0",
    })

    const [original] = window.listEvents()
    let latest = disconnect("6-3.2.3.2", 1_000_000)

    for (let retry = 1; retry <= 80; retry += 1) {
      shown.clear()
      shown.add("job-a")
      shown.add(`job-b${String(retry)}`)
      latest = {
        ...disconnect(
          "6-3.2.3.2",
          1_000_000 + retry * 29_000,
        ),
        jobId: `job-b${String(retry)}`,
      }
      window.record(latest)
    }

    expect(peerIds(window, latest)).toEqual([])
    expect(
      window.listEvents().map((event) => event.id),
    ).toEqual([original?.id])
    expect(
      window
        .listEvents()[0]
        ?.drives.map((drive) => drive.driveId),
    ).toEqual(["6-3.2.3.1", "6-3.2.3.2"])
  })
})

describe("an event's id", () => {
  it("stays the same when a later drive names its root's pair", () => {
    // A and B read raw paths. C, later, confirmed the pair, so the
    // root is renamed; the alert must keep its id.
    const window = createDisconnectWindow()

    window.record(disconnect("1-5.2.1", 1_000_000))
    window.record(disconnect("1-5.2.3", 1_000_100))

    const [before] = window.listEvents()

    window.record({
      ...disconnect("2-5.2.2", 1_000_200),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    })

    const [after] = window.listEvents()

    expect(before?.rootPath).toBe("1-5")
    expect(after?.rootPath).toBe("1-5/2-5")
    expect(after?.drives).toHaveLength(3)
    expect(after?.id).toBe(before?.id)
    expect(after?.id).toBe("disconnect:job-1-5.2.1-1000000")
  })
})

describe("a closed event", () => {
  it("keeps its drives and id when a later drop names a pair", () => {
    // Two events on the two speeds of one hub, read as raw paths,
    // so they stayed apart, and both closed. A drop a minute
    // later confirms the pair. The jobs were judged with the
    // events as they were, so the events must not merge.
    const window = createDisconnectWindow()
    const firstDrop = disconnect("1-5.2.1", 1_000_000)
    const highSpeed = [
      firstDrop,
      disconnect("1-5.2.3", 1_000_100),
    ]
    const superSpeed = [
      disconnect("2-5.2.2", 1_000_200),
      disconnect("2-5.2.4", 1_000_300),
    ]

    for (const entry of [...highSpeed, ...superSpeed]) {
      window.record(entry)
    }

    const before = window.listEvents()
    const peersBefore = window.placementOf(firstDrop)

    window.record({
      ...disconnect("2-5.2.1", 1_060_000),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    })

    expect(before).toHaveLength(2)
    expect(window.listEvents()).toEqual(before)
    expect(window.placementOf(firstDrop)).toEqual(
      peersBefore,
    )
  })

  it("keeps the pair it was grouped by after many other pairs", () => {
    // The pair is known only from a drop whose event is later
    // dropped, and the shown event's own drives are raw paths.
    const window = createDisconnectWindow()
    const highSpeed = disconnect("1-5.2.1", 1_060_000)
    const superSpeed = disconnect("2-5.2.4", 1_060_100)
    const shown = new Set<string | null>([
      highSpeed.jobId,
      superSpeed.jobId,
    ]) as ReadonlySet<string>

    window.setShownJobIdsReader(() => shown)
    window.record({
      ...disconnect("2-5.2.9", 1_000_000),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    })
    window.record(highSpeed)
    window.record(superSpeed)

    const before = window.listEvents()

    // Far more unrelated drops, each with its own pair, than the
    // window keeps.
    for (let index = 0; index < 80; index += 1) {
      window.record({
        ...disconnect(
          `${String(10 + index)}-1.1`,
          1_200_000 + index * 100_000,
        ),
        physicalHubChain: [
          `${String(10 + index)}-1/${String(100 + index)}-1`,
        ],
      })
    }

    expect(before).toMatchObject([
      {
        drives: [
          { driveId: "1-5.2.1" },
          { driveId: "2-5.2.4" },
        ],
      },
    ])
    expect(window.listEvents()).toEqual(before)
    expect(peerIds(window, highSpeed)).toEqual(["2-5.2.4"])
  })

  it("still lets a pair seen while an event is open name it", () => {
    const window = createDisconnectWindow()

    window.record(disconnect("1-5.2.1", 1_000_000))
    window.record(disconnect("2-5.2.4", 1_000_100))
    window.record({
      ...disconnect("2-5.2.2", 1_020_000),
      physicalHubChain: ["1-5/2-5", "1-5.2/2-5.2"],
    })

    expect(window.listEvents()).toMatchObject([
      {
        rootPath: "1-5/2-5",
        drives: [
          { driveId: "1-5.2.1" },
          { driveId: "2-5.2.4" },
          { driveId: "2-5.2.2" },
        ],
      },
    ])
  })
})

describe("waiting for the siblings of a lost drive", () => {
  it("waits, by default, until the event can take no more drives", () => {
    expect(DISCONNECT_SETTLE_MS).toBe(DISCONNECT_WINDOW_MS)
  })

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

  it("waits again when its timer fires before the clock is past the cutoff", async () => {
    const window = createDisconnectWindow()
    const mine = disconnect("6-3.2.3.1", 1_000_000)
    // A timer fired a fraction early.
    let monoMs = DISCONNECT_WINDOW_MS - 0.4
    let isSettled = false

    window.record(mine)

    const settled = settleDisconnect({
      window,
      disconnect: mine,
      lostAtMonoMs: 0,
      monoNow: () => monoMs,
    }).then((placement) => {
      isSettled = true

      return placement
    })

    // Exactly at the cutoff, which the event still takes.
    monoMs = DISCONNECT_WINDOW_MS
    window.record(
      disconnect(
        "6-3.2.3.2",
        1_000_000 + DISCONNECT_WINDOW_MS,
      ),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(isSettled).toBe(false)

    monoMs = DISCONNECT_WINDOW_MS + 0.4

    expect(
      (await settled).peers.map((peer) => peer.driveId),
    ).toEqual(["6-3.2.3.2"])
  })

  it("lets a cancelled rip go at once, while the wait goes on", async () => {
    const controller = new AbortController()
    let finish: (value: string) => void = () => {}
    const waiting = new Promise<string>((resolve) => {
      finish = resolve
    })
    const returned = untilAborted(
      waiting,
      controller.signal,
    )

    controller.abort()

    expect(await returned).toBeNull()

    finish("sealed")

    expect(await waiting).toBe("sealed")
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
