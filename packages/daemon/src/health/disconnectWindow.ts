import {
  type DisconnectPeer,
  deepestSharedHub,
  hubChainOf,
  hubPathsOf,
  normalizeHubChains,
} from "@rip-deck/contracts"

/**
 * Recent lost drives, so one hub event is judged as one.
 *
 * Every rip is judged alone when it ends (`evaluateJobHealth`),
 * so a hub that drops several drives at once used to produce one
 * `drive_disappeared` verdict per bay and never the `hub_fault`
 * that names the hub. This is the shared memory that was missing:
 * each rip records the moment its drive left, the judgement of
 * each lost-drive job is given the other drives of the same
 * event, and the tower shows each event as one alert.
 *
 * In memory only. A daemon restart cancels every rip anyway, and
 * the saved verdicts still say what each rip saw.
 */

export type DriveDisconnect = DisconnectPeer & {
  /** The job whose drive left, so the alert can follow the bay. */
  jobId: string | null
  /**
   * When the rip first saw its drive gone, on the daemon's
   * monotonic clock (`performance.now()`). Events are grouped by
   * this, so a wall-clock step cannot split or join them; `atMs`
   * is kept for display and for the saved peers.
   */
  atMonoMs: number
  /**
   * When the job started, on the same clock. A job that started
   * after an event's first disconnect cannot have been in it.
   * Absent when unknown.
   */
  jobStartedAtMonoMs?: number
  /**
   * This rip's MakeMKV had no decryption key for its disc
   * (`MSG:3303`), recorded the moment it is known, so the live
   * alert does not send this bay straight to Reset bay while the
   * rip is still settling. Never saved with the peers.
   */
  hasVolumeKeyUnknown?: boolean
}

/** The fields that say which disconnect an entry is. */
export type DisconnectIdentity = Pick<
  DriveDisconnect,
  "driveId" | "jobId" | "atMonoMs"
>

/**
 * Whether two entries are the same disconnect: the same job, or,
 * without a job, the same drive at the same monotonic moment.
 * Never the wall clock, which can step back.
 */
const getIsSameDisconnect = (
  left: DisconnectIdentity,
  right: DisconnectIdentity,
): boolean =>
  left.jobId !== null || right.jobId !== null
    ? left.jobId === right.jobId
    : left.driveId === right.driveId &&
      left.atMonoMs === right.atMonoMs

/** A stable key for one disconnect, for an event's id. */
const identityKey = (entry: DisconnectIdentity): string =>
  entry.jobId ??
  `${entry.driveId}@${String(entry.atMonoMs)}`

/**
 * Two or more distinct drives under one physical hub that left
 * together.
 *
 * `id` is stable for the life of the event: the identity of its
 * first disconnect (its job), never a time on the wall clock,
 * and never a hub name. A sibling that joins late, behind
 * another chip, can move the deepest shared hub up a tier, and a
 * companion pair learned later can rename the root.
 */
export type DisconnectEvent = {
  id: string
  /** The root port, as a physical hub name where known. */
  rootPath: string
  /** The deepest physical hub above every drive so far. */
  hubPath: string
  /** The first disconnect in the event. */
  atMs: number
  /**
   * MakeMKV reported an expired key in a job of this event.
   * Sticky: resetting that bay does not clear it, because the
   * other bays still cannot rip until the key is refreshed.
   */
  hasKeyExpired: boolean
  /** One entry per drive. */
  drives: DriveDisconnect[]
}

export type DisconnectWindow = {
  /**
   * Remember that a drive left. A second call for the same
   * disconnect (the same job) merges its fields in; an expired
   * key, once recorded, stays.
   */
  record: (disconnect: DriveDisconnect) => void
  /**
   * Tell the window which jobs the tower still shows.
   *
   * An event any of whose jobs is still shown is kept, however
   * old it is and however many other disconnects arrive, so its
   * alert keeps its id until the last bay is reset. Everything
   * else is bounded by age and count.
   */
  setShownJobIdsReader: (
    read: () => ReadonlySet<string>,
  ) => void
  /**
   * The OTHER drives of the event this disconnect belongs to.
   * Empty when no other drive left with it.
   */
  peersOf: (
    disconnect: DisconnectIdentity,
  ) => DisconnectPeer[]
  /**
   * This disconnect's hub chain and its peers, from the one
   * grouping the tower alert uses. Every chain has the physical
   * hub names the window knows, so a verdict that saves them
   * groups the drives as the alert does, now and on replay.
   */
  placementOf: (disconnect: DisconnectIdentity) => {
    /** Undefined when the window does not hold it. */
    physicalHubChain: string[] | undefined
    peers: DisconnectPeer[]
  }
  /** Every event with two or more distinct drives. */
  listEvents: () => DisconnectEvent[]
}

/**
 * How long one event lasts, from its first disconnect.
 *
 * A hub reset removes every drive under it at the same instant.
 * Each running MakeMKV notices on its next read, which is well
 * under a second while it is copying. A drive that was busy
 * retrying one sector can take longer, so the window is wider
 * than that. It is measured from the event's first disconnect,
 * not from one disconnect to the next, so drops that keep coming
 * cannot stretch one event without end.
 */
export const DISCONNECT_WINDOW_MS = 30_000

/**
 * How long a lost-drive job waits, from the moment its drive
 * left, before it is judged: until its event can take no more
 * drives.
 *
 * The first rip to end after a hub reset may end before the
 * other rips have read their first "No such device" line. Each
 * rip records its drive the moment it reads that line, and an
 * event takes drives for the window from its first drop, which
 * is no later than this one. So after this wait every drive of
 * the event is recorded, and the verdict and the alert name the
 * same drives. It delays only a rip that has already failed.
 */
export const DISCONNECT_SETTLE_MS = DISCONNECT_WINDOW_MS

/**
 * The most disconnects kept that the tower no longer shows. Far
 * more than one tower has drives.
 */
const MAX_ENTRIES = 64

/**
 * How long a disconnect the tower no longer shows is kept after
 * a newer one arrives.
 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000

/** The hubs above a drive, as physical hubs where known. */
const hubChainOfDisconnect = (
  disconnect: DisconnectPeer,
): string[] =>
  disconnect.physicalHubChain ??
  hubChainOf(disconnect.usbPortPath)

/** A total order, so the input order never changes the events. */
const byPlacementOrder = (
  left: DriveDisconnect,
  right: DriveDisconnect,
): number =>
  left.atMonoMs - right.atMonoMs ||
  left.driveId.localeCompare(right.driveId) ||
  identityKey(left).localeCompare(identityKey(right))

type Placed = { entry: DriveDisconnect; chain: string[] }

/** A confirmed companion pair, and when it was first seen. */
type KnownPair = { name: string; atMonoMs: number }

/** The confirmed pairs in a disconnect's chain, as hub names. */
const pairsOf = (disconnect: DisconnectPeer): string[] =>
  hubChainOfDisconnect(disconnect).filter((hub) =>
    hub.includes("/"),
  )

/**
 * Group the disconnects of events still open.
 *
 * Every hub is first given one name across all the entries and
 * the pairs known now (`normalizeHubChains`), so a raw port path
 * and its confirmed companion pair are one hub, in any order. Then, in time order,
 * each disconnect joins the earliest event that:
 *
 *  - is under the same root port;
 *  - started at most the window before it;
 *  - does not already hold its drive;
 *  - started after the disconnect's own job did. A job that
 *    started after the event's first drop was not running when
 *    the hub reset, so it is a new drop, not part of that one.
 *
 * Otherwise it starts an event. Drives on different root ports
 * share no hub, so they are never one event.
 */
const placeOpen = (
  entries: DriveDisconnect[],
  windowMs: number,
  /** Confirmed companion pairs known now, as hub names. */
  pairs: readonly string[],
): Placed[][] => {
  const sorted = [...entries].sort(byPlacementOrder)
  const chains = normalizeHubChains([
    [...pairs],
    ...sorted.map(hubChainOfDisconnect),
  ]).slice(1)
  const clusters: Placed[][] = []

  sorted.forEach((entry, index) => {
    const chain = chains[index] ?? []
    const root = chain[0]

    // No hub above it, so no hub to blame with anything else.
    if (root === undefined) return

    const joined = clusters.find((cluster) => {
      const first = cluster[0]

      return (
        first !== undefined &&
        first.chain[0] === root &&
        entry.atMonoMs - first.entry.atMonoMs <= windowMs &&
        (entry.jobStartedAtMonoMs === undefined ||
          entry.jobStartedAtMonoMs <=
            first.entry.atMonoMs) &&
        !cluster.some(
          (member) =>
            member.entry.driveId === entry.driveId,
        )
      )
    })

    if (joined === undefined) {
      clusters.push([{ entry, chain }])
    } else {
      joined.push({ entry, chain })
    }
  })

  return clusters
}

/**
 * Split disconnects into events, as they happened.
 *
 * An event closes once the window after its first drop has
 * passed. From then on it is final: what it holds, its id, and
 * its hub names. So a companion pair seen later names the hubs
 * of events still open, never of closed ones, and two events a
 * job was already judged with are never merged. Replayed in time
 * order from the entries and the pairs, so the order they were
 * recorded in never matters.
 */
const placeDisconnects = (
  entries: DriveDisconnect[],
  windowMs: number,
  /** Confirmed companion pairs seen, with when. */
  knownPairs: readonly KnownPair[] = [],
): Placed[][] => {
  const points = [
    ...knownPairs.map((pair) => ({
      atMonoMs: pair.atMonoMs,
      pairs: [pair.name],
      entry: null,
    })),
    ...entries.map((entry) => ({
      atMonoMs: entry.atMonoMs,
      pairs: pairsOf(entry),
      entry,
    })),
  ].sort((left, right) => left.atMonoMs - right.atMonoMs)
  const closed: Placed[][] = []
  const known: string[] = []
  let open: DriveDisconnect[] = []

  for (const point of points) {
    const placed = placeOpen(open, windowMs, known)
    const ending = placed.filter(
      ([first]) =>
        first !== undefined &&
        point.atMonoMs - first.entry.atMonoMs > windowMs,
    )

    if (ending.length > 0) {
      const ended = new Set(
        ending.flat().map(({ entry }) => entry),
      )

      closed.push(...ending)
      open = open.filter((entry) => !ended.has(entry))
    }

    known.push(...point.pairs)

    if (point.entry !== null) open.push(point.entry)
  }

  return [
    ...closed,
    ...placeOpen(open, windowMs, known),
  ].sort((left, right) =>
    left[0] === undefined || right[0] === undefined
      ? 0
      : byPlacementOrder(left[0].entry, right[0].entry),
  )
}

export const clusterDisconnects = (
  entries: DriveDisconnect[],
  windowMs: number = DISCONNECT_WINDOW_MS,
  knownPairs: readonly KnownPair[] = [],
): DriveDisconnect[][] =>
  placeDisconnects(entries, windowMs, knownPairs).map(
    (cluster) => cluster.map(({ entry }) => entry),
  )

const toEvent = (
  cluster: Placed[],
): DisconnectEvent | null => {
  const [first] = cluster

  if (first === undefined || cluster.length < 2) return null

  const hubPath = deepestSharedHub(
    cluster.map(({ chain }) => chain),
  )

  if (hubPath === null) return null

  return {
    id: `disconnect:${identityKey(first.entry)}`,
    rootPath: first.chain[0] ?? hubPath,
    hubPath,
    atMs: first.entry.atMs,
    hasKeyExpired: cluster.some(
      ({ entry }) => entry.hasKeyExpired === true,
    ),
    drives: cluster.map(({ entry }) => entry),
  }
}

export const createDisconnectWindow = ({
  windowMs = DISCONNECT_WINDOW_MS,
  maxEntries = MAX_ENTRIES,
}: {
  windowMs?: number
  maxEntries?: number
} = {}): DisconnectWindow => {
  let entries: DriveDisconnect[] = []
  // Every confirmed companion pair a kept disconnect may need, so
  // dropping an old event never splits a kept one whose drives
  // were paired only through it. Dropped with the last kept
  // disconnect that names one of its hubs, so it is bounded as
  // the disconnects are.
  let knownPairs: KnownPair[] = []
  let readShownJobIds: () => ReadonlySet<string> = () =>
    new Set()

  /**
   * Drop what no shown job still needs, a whole event at a time.
   * Dropping a whole event never moves a disconnect between the
   * events left, so a kept event keeps its id and its drives. A
   * kept event is bounded anyway: it spans at most the window
   * and holds one entry per drive.
   */
  const prune = () => {
    const shownJobIds = readShownJobIds()
    const clusters = clusterDisconnects(
      entries,
      windowMs,
      knownPairs,
    )
    const isPinned = (cluster: DriveDisconnect[]) =>
      cluster.some(
        (entry) =>
          entry.jobId !== null &&
          shownJobIds.has(entry.jobId),
      )
    const lastMonoMs = (cluster: DriveDisconnect[]) =>
      Math.max(...cluster.map((entry) => entry.atMonoMs))
    const newestMonoMs = Math.max(
      ...entries.map((entry) => entry.atMonoMs),
    )

    let room = maxEntries
    const kept = new Set<DriveDisconnect[]>()

    // Newest first, until the count is spent.
    for (const cluster of clusters
      .filter(
        (cluster) =>
          !isPinned(cluster) &&
          newestMonoMs - lastMonoMs(cluster) <= MAX_AGE_MS,
      )
      .sort(
        (left, right) =>
          lastMonoMs(right) - lastMonoMs(left),
      )) {
      if (cluster.length > room) break

      room -= cluster.length
      kept.add(cluster)
    }

    entries = clusters
      .filter(
        (cluster) => isPinned(cluster) || kept.has(cluster),
      )
      .flat()

    // Keep a pair while it can name a hub of a kept disconnect,
    // directly or through another kept pair. No count cap: a cap
    // could drop a pair a kept event was grouped by.
    const paths = new Set(
      entries
        .flatMap(hubChainOfDisconnect)
        .flatMap(hubPathsOf),
    )
    let pairs: KnownPair[] = []
    let rest = knownPairs
    let isGrowing = true

    while (isGrowing) {
      const named = rest.filter((pair) =>
        hubPathsOf(pair.name).some((path) =>
          paths.has(path),
        ),
      )

      isGrowing = named.length > 0
      pairs = [...pairs, ...named]
      rest = rest.filter((pair) => !named.includes(pair))
      for (const pair of named) {
        for (const path of hubPathsOf(pair.name))
          paths.add(path)
      }
    }

    knownPairs = knownPairs.filter((pair) =>
      pairs.includes(pair),
    )
  }

  const placementOf = (disconnect: DisconnectIdentity) => {
    const cluster =
      placeDisconnects(entries, windowMs, knownPairs).find(
        (candidate) =>
          candidate.some(({ entry }) =>
            getIsSameDisconnect(entry, disconnect),
          ),
      ) ?? []
    const own = cluster.find(({ entry }) =>
      getIsSameDisconnect(entry, disconnect),
    )

    return {
      physicalHubChain: own?.chain,
      peers: cluster
        .filter(
          ({ entry }) =>
            entry.driveId !== disconnect.driveId,
        )
        .map(
          ({
            entry: {
              driveId: id,
              usbPortPath,
              atMs: at,
              hasKeyExpired,
            },
            chain,
          }): DisconnectPeer => ({
            driveId: id,
            usbPortPath,
            atMs: at,
            physicalHubChain: chain,
            ...(hasKeyExpired === true
              ? { hasKeyExpired }
              : {}),
          }),
        ),
    }
  }

  return {
    record: (disconnect) => {
      const known = entries.find((entry) =>
        getIsSameDisconnect(entry, disconnect),
      )

      if (known !== undefined) {
        entries = entries.map((entry) =>
          entry === known
            ? {
                ...known,
                ...disconnect,
                // Where the entry sits never moves once recorded.
                atMs: known.atMs,
                atMonoMs: known.atMonoMs,
                // Never cleared: the job's final record may come
                // from a summary that no longer says it.
                hasKeyExpired:
                  known.hasKeyExpired === true ||
                  disconnect.hasKeyExpired === true,
                hasVolumeKeyUnknown:
                  known.hasVolumeKeyUnknown === true ||
                  disconnect.hasVolumeKeyUnknown === true,
              }
            : entry,
        )

        return
      }

      // Each pair once, at the first moment it was seen.
      for (const name of pairsOf(disconnect)) {
        const seen = knownPairs.find(
          (pair) => pair.name === name,
        )

        knownPairs =
          seen === undefined
            ? [
                ...knownPairs,
                { name, atMonoMs: disconnect.atMonoMs },
              ]
            : knownPairs.map((pair) =>
                pair === seen
                  ? {
                      name,
                      atMonoMs: Math.min(
                        pair.atMonoMs,
                        disconnect.atMonoMs,
                      ),
                    }
                  : pair,
              )
      }
      entries = [...entries, disconnect]
      prune()
    },

    setShownJobIdsReader: (read) => {
      readShownJobIds = read
    },

    peersOf: (disconnect) => placementOf(disconnect).peers,

    placementOf,

    listEvents: () =>
      placeDisconnects(entries, windowMs, knownPairs)
        .map(toEvent)
        .filter(
          (event): event is DisconnectEvent =>
            event !== null,
        ),
  }
}

/** What one rip knows about its own lost drive, line by line. */
export type LostDriveTracker = {
  /** When the rip first saw its drive gone, epoch ms, or null. */
  lostAtMs: number | null
  /** The same moment on the monotonic clock. */
  lostAtMonoMs: number | null
  /** The window already holds this job's expired key. */
  isKeyExpiryRecorded: boolean
  /** The window already holds this job's missing disc key. */
  isKeyUnknownRecorded: boolean
}

export const NO_LOST_DRIVE: LostDriveTracker = {
  lostAtMs: null,
  lostAtMonoMs: null,
  isKeyExpiryRecorded: false,
  isKeyUnknownRecorded: false,
}

/**
 * Record a rip's lost drive, its expired key, and its missing
 * disc key, the moment its MakeMKV reports them.
 *
 * The drive is recorded on its first lost-drive line, not when
 * the rip ends, so a sibling that ends first already sees it. A
 * key fact is recorded on that same line, or on the line that
 * reports it if that comes later, so the tower alert says it at
 * once, before the rip is judged.
 */
export const trackLostDrive = (input: {
  tracker: LostDriveTracker
  window: DisconnectWindow
  /** This job's disconnect at a given time, epoch and monotonic. */
  toDisconnect: (
    atMs: number,
    atMonoMs: number,
  ) => DriveDisconnect
  isDriveGone: boolean
  hasKeyExpired: boolean
  hasVolumeKeyUnknown?: boolean
  atMs: number
  monoMs: number
}): LostDriveTracker => {
  const { tracker } = input
  const hasVolumeKeyUnknown =
    input.hasVolumeKeyUnknown === true

  if (tracker.lostAtMs === null) {
    if (!input.isDriveGone) return tracker

    input.window.record({
      ...input.toDisconnect(input.atMs, input.monoMs),
      hasKeyExpired: input.hasKeyExpired,
      hasVolumeKeyUnknown,
    })

    return {
      lostAtMs: input.atMs,
      lostAtMonoMs: input.monoMs,
      isKeyExpiryRecorded: input.hasKeyExpired,
      isKeyUnknownRecorded: hasVolumeKeyUnknown,
    }
  }

  if (
    (!input.hasKeyExpired || tracker.isKeyExpiryRecorded) &&
    (!hasVolumeKeyUnknown || tracker.isKeyUnknownRecorded)
  ) {
    return tracker
  }

  // Both facts only ever turn on, and the window keeps each one
  // once recorded, so passing the current values is safe.
  input.window.record({
    ...input.toDisconnect(
      tracker.lostAtMs,
      tracker.lostAtMonoMs ?? input.monoMs,
    ),
    hasKeyExpired: input.hasKeyExpired,
    hasVolumeKeyUnknown,
  })

  return {
    ...tracker,
    isKeyExpiryRecorded:
      tracker.isKeyExpiryRecorded || input.hasKeyExpired,
    isKeyUnknownRecorded:
      tracker.isKeyUnknownRecorded || hasVolumeKeyUnknown,
  }
}

/** The daemon's one window, shared by every rip it runs. */
export const sharedDisconnectWindow =
  createDisconnectWindow()

/**
 * Wait out the settle time of a lost drive, then return the drives
 * that left with it, and its own hub chain, from one grouping.
 *
 * Records the disconnect, or merges the job's final facts into
 * the entry the rip recorded when it first saw the drive gone.
 * The deadline is on the monotonic clock, so a wall-clock step
 * cannot stretch it. An event takes a drop at exactly the end of
 * its window, so this returns only once the clock is past the
 * deadline, checked again after each timer: a timer can fire a
 * fraction of a millisecond early.
 *
 * It is not cut short by a cancel. A cancelled rip still stops at
 * once (`untilAborted`); its verdict waits for its event to close.
 * Only `signal`, the daemon's shutdown, ends it early, with the
 * drives recorded so far, and clears its timer, so the wait never
 * keeps a stopping daemon running.
 */
export const settleDisconnect = async (input: {
  window: DisconnectWindow
  disconnect: DriveDisconnect
  /** `monoNow()` when the drive was first seen gone, or null. */
  lostAtMonoMs: number | null
  settleMs?: number
  monoNow?: () => number
  /** The daemon is stopping. */
  signal?: AbortSignal
}): Promise<
  ReturnType<DisconnectWindow["placementOf"]>
> => {
  const monoNow = input.monoNow ?? (() => performance.now())
  const settleMs = input.settleMs ?? DISCONNECT_SETTLE_MS
  const deadline =
    (input.lostAtMonoMs ?? monoNow()) + settleMs

  // Always: if the rip never saw a lost-drive line, this is the
  // first record; if it did, this merges in what is known only
  // now, such as an expired key.
  input.window.record(input.disconnect)

  while (
    input.signal?.aborted !== true &&
    monoNow() <= deadline
  ) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        input.signal?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(
        done,
        Math.max(1, Math.ceil(deadline - monoNow())),
      )

      input.signal?.addEventListener("abort", done, {
        once: true,
      })
    })
  }

  return input.window.placementOf(input.disconnect)
}

/**
 * The value of a promise, or null as soon as the signal aborts.
 * The promise keeps running: what it does still happens, later.
 */
export const untilAborted = <Value>(
  promise: Promise<Value>,
  signal: AbortSignal | undefined,
): Promise<Value | null> =>
  signal === undefined
    ? promise
    : Promise.race([
        promise,
        new Promise<null>((resolve) => {
          if (signal.aborted) {
            resolve(null)
          } else {
            signal.addEventListener(
              "abort",
              () => resolve(null),
              {
                once: true,
              },
            )
          }
        }),
      ])
