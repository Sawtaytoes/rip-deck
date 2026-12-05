import {
  isAnnounceable,
  isJobActive,
  type Job,
  KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_RESET_INSTRUCTION,
  keyFirstVerdictMessage,
  RESET_BAY_INSTRUCTION,
  VERDICT_TEMPLATES,
  type Verdict,
  type VerdictAction,
  type VerdictConfidence,
  type VerdictKind,
  type VerdictSubject,
  withKeyFirstVolumeKeyMessage,
} from "@rip-deck/contracts"
import {
  HUB_DISCONNECT_BOTH_KEYS_MESSAGE,
  HUB_DISCONNECT_KEY_MESSAGE,
  HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE,
  HUB_DISCONNECT_MESSAGE,
} from "../health/engine.ts"
import {
  buildDriveAlertPayload,
  buildRipEventPayload,
  type DriveAlertPayload,
  type RipEventPayload,
} from "../mqtt/announcement.ts"
import { createTopicConfig } from "../mqtt/config.ts"
import {
  buildDriveStatePayload,
  type DriveStatePayload,
} from "../mqtt/driveState.ts"
import {
  buildTopics,
  driveSlug,
  type TopicConfig,
} from "../mqtt/topics.ts"
import { isKeepTryingSensibleForStall } from "../rip/liveness.ts"
import {
  buildLoadedDiscsPayload,
  type LoadedDiscsPayload,
  summariseLoadedDiscs,
} from "../rip/loadedDiscs.ts"
import type {
  BaySnapshot,
  TowerSnapshot,
} from "./snapshot.ts"

/**
 * The rip-deck-native view of the tower — Stage 4's half of
 * "MQTT parity".
 *
 * Parity is achieved by CONSTRUCTION, not by agreement: every
 * per-bay body here is the very same object the MQTT bridge
 * publishes, produced by the very same builder in
 * `packages/daemon/src/mqtt/`. Re-deriving the shapes here would
 * mean two sources of truth for a payload that Home Assistant
 * already reads, and the first divergence would be silent.
 *
 * Two deliberate differences from what goes on the wire, both
 * required and both tested:
 *
 *  1. `/json` shows a `suspected` verdict; MQTT does not publish
 *     it. Only `confirmed` (two drives agreeing) may announce —
 *     a suspected disc verdict is a card with a "retry in
 *     another drive" affordance, not something worth
 *     interrupting anyone over. `is_announceable` says which is
 *     which, per bay.
 *  2. `/json` is a snapshot of ALL bays at once; MQTT is a
 *     stream of per-bay retained topics. The owner has asked for
 *     nine concurrent rips, so the view is a list, never "the
 *     current job".
 *
 * `rip/event`'s payload is NOT reshaped here.
 * `automation.job_status_announcement` is shared with the 3D and
 * 2D print pipelines and its spec says replacing the disc
 * pipeline changes only the SOURCE TOPIC — so `last_rip` carries
 * `buildRipEventPayload`'s output byte for byte.
 */

/** What the UI may offer for a bay. */
export type BayAction =
  /** Supervision quarantine is cleared by a human, never
   *  automatically (see `DriveSupervisionState`). */
  | "clear_quarantine"
  /** D4: let a struggling rip keep chugging. */
  | "keep_trying"
  | "give_up"
  /** A suspected DISC verdict wants a second drive's opinion,
   *  which is what upgrades it to `confirmed`. */
  | "retry_in_another_drive"
  | "cancel"
  /** Clear stale media state by resetting this drive only. */
  | "reset_bay"

export type BayView = {
  drive_id: string
  label: string
  bay: number | null
  /** `/dev/srN`. EPHEMERAL — never an identity. */
  dev_path: string | null
  is_present: boolean
  /**
   * The disc in the tray, in 512-byte sectors; null for none.
   *
   * `is_present` is about the DRIVE. This is the only field that
   * says a bay is holding something — which a bay latched on a
   * finished disc needs, because it has no active job to show.
   */
  disc_size_sectors: number | null
  /**
   * The last tray command RIP DECK ITSELF sent this bay.
   *
   * ⚠️ **Not a reading of the hardware, and there is none to be
   * had.** sysfs reports MEDIA, not the door: an open tray and a
   * closed empty tray are the same bytes, and separating them
   * needs a `CDROM_DRIVE_STATUS` ioctl Node cannot issue
   * (`docs/eject-and-durable-bay-state.md` §2). What this field
   * is instead is rip-deck's memory of its own last act — *"the
   * last thing I did was open it"* — which is the most honest
   * basis the dashboard's ⏏ open/close toggle can stand on.
   * `web/src/format.ts` `nextTrayCommandFor` states the
   * inference where it makes it.
   *
   * Null for a bay rip-deck has never moved, and for one it
   * refused or skipped — neither touched a drawer.
   */
  last_tray_command: "open_bay" | "close_bay" | null
  is_quarantined: boolean
  quarantine_reason: string | null
  /** Byte-for-byte the retained `drive/<slug>` payload. */
  state: DriveStatePayload
  state_topic: string
  /**
   * Byte-for-byte the `drive/<slug>/alert` payload — but present
   * for `suspected` verdicts too, which MQTT withholds. Null
   * when the verdict is `ok`, which is the default and needs no
   * card.
   */
  alert: DriveAlertPayload | null
  alert_topic: string
  verdict_confidence: VerdictConfidence | null
  /** True when MQTT would also publish this alert. */
  is_announceable: boolean
  actions: BayAction[]
}

/**
 * One trouble, and every bay it touches.
 *
 * Grouping is presentation, not diagnosis: nothing here invents
 * or upgrades a verdict. It exists because a hub fault is ONE
 * problem — "several drives on the same USB hub stopped
 * responding together" — and listing it four times as four disc
 * problems is precisely the confidently-wrong reading the
 * verdict model was built to prevent.
 */
export type TowerAlert = {
  /**
   * Stable for the life of the trouble, so the dashboard can key
   * on it: `verdict:<kind>` for a group of bay verdicts (with a
   * suffix when the message is not the kind's template), the
   * event id for drives that left the bus together, and
   * `usb-flap` for the bus alert.
   */
  id: string
  /**
   * True for drives that left the bus together: one event the
   * daemon observed, not a group of bay verdicts. The banner keeps
   * it while any of its bays still shows the lost rip, even once
   * only one is left.
   */
  is_shared_event: boolean
  verdict: VerdictKind
  subject: VerdictSubject
  action: VerdictAction
  message: string
  confidence: VerdictConfidence
  is_announceable: boolean
  drive_ids: string[]
  labels: string[]
}

export type TowerView = {
  schema_version: 1
  host: string
  /** Epoch ms, so a stale dashboard is visibly stale. */
  generated_at: number
  /** True when this is a fixture, so nobody mistakes it. */
  is_fake: boolean
  fixture: string | null
  is_mqtt_enabled: boolean
  /**
   * F3: FALSE is normal, not an error. The owner powers the
   * tower independently; an empty rack means "switched off",
   * and rendering it as a fault trains him to ignore faults.
   */
  is_tower_present: boolean
  drive_count: number
  /** Bays with a live `makemkvcon` child right now. */
  active_count: number
  bays: BayView[]
  alerts: TowerAlert[]
  /**
   * A flapping USB bus, or null when it is steady.
   *
   * Its OWN field, deliberately kept out of `alerts`: `alerts` is
   * an aggregation of per-BAY verdicts, and the dashboard filters
   * it to alerts touching a non-held bay. A flap is exactly the
   * thing that HOLDS bays, so folding it into `alerts` would let
   * its own symptom hide it. It is also job-independent — it fires
   * on an idle tower sitting on a bad cable, when there are no bay
   * verdicts to aggregate at all.
   */
  usb_alert: TowerAlert | null
  /**
   * The discs still sitting in the tower, waiting for a human.
   *
   * A CHORE, not an alert — nothing is wrong and nothing is
   * urgent, it just stays true until somebody walks over to the
   * rack. Its own field for the same reason `usb_alert` has one:
   * `alerts` aggregates per-BAY verdicts, and this is a tower-wide
   * fact that is loudest precisely when there are no bay verdicts
   * at all, because the tower has been switched off.
   *
   * Folded from the same `bays` below, so `/json` needs no second
   * source — but note that the MQTT copy is RETAINED and this one
   * is not: a dashboard reload re-reads a live daemon, while the
   * reminder has to outlive one. See `rip/loadedDiscs.ts`.
   */
  loaded_discs: LoadedDiscsPayload
  /** Byte-for-byte the retained `rip/last` payload. */
  last_rip: RipEventPayload | null
  last_rip_topic: string
  availability_topic: string
  /** Empty string when healthy. Never set by an empty rack. */
  error: string
}

const buildBayActions = (bay: BaySnapshot): BayAction[] => {
  const actions: BayAction[] = []

  if (bay.supervision.isQuarantined) {
    actions.push("clear_quarantine")
  }

  if (
    bay.isPresent &&
    bay.disc !== null &&
    bay.disc.bay.phase !== "starting" &&
    bay.disc.bay.phase !== "ripping" &&
    bay.disc.bay.outcome !== null
  ) {
    actions.push("reset_bay")
  }

  const { job } = bay

  if (!job) return actions

  const isActive = isJobActive(job.state)
  const isTroubled =
    job.verdict.kind !== "ok" &&
    job.verdict.kind !== "unknown"
  // The watchdog's flag is a known problem too, even though the
  // verdict stays `unknown` until the rip ends. Without this a
  // stalled rip showed no Keep trying until the watchdog had
  // already abandoned it.
  const isStallKeepTryingSensible =
    job.state === "stalled" &&
    bay.stall !== null &&
    isKeepTryingSensibleForStall(bay.stall)

  if (
    isActive &&
    (isTroubled || isStallKeepTryingSensible) &&
    job.verdict.isKeepTryingSensible &&
    !job.isKeepTryingRequested
  ) {
    actions.push("keep_trying")
  }

  if (isActive) actions.push("cancel")

  return actions
}

/**
 * MakeMKV had no decryption key for this rip's disc, even when a
 * stall timeout or a prompt won its reason. An older record
 * without the fact has only its reason.
 */
const isKeyUnknownJob = (job: Job): boolean =>
  job.hasVolumeKeyUnknown === true ||
  job.failureReason === "volume_key_unknown"

/**
 * A key-blocked bay's lines, with one recovery instruction: the
 * key-first one. For a disc with no decryption key it is one
 * ordered sequence: MakeMKV's key, the key database, then Reset
 * bay. It is kept when the rip already gave it, put in place of
 * a shorter instruction, or added when no line gave one.
 */
const withKeyFirst = (
  evidence: string[],
  isKeyUnknown: boolean,
): string[] => {
  const instruction =
    isKeyUnknown ||
    evidence.some((line) =>
      line.includes(KEY_DATABASE_RESET_INSTRUCTION),
    )
      ? KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION
      : KEY_FIRST_RESET_INSTRUCTION

  if (evidence.some((line) => line.includes(instruction))) {
    return evidence
  }

  const replaced = evidence.map((line) =>
    [
      KEY_DATABASE_RESET_INSTRUCTION,
      KEY_FIRST_RESET_INSTRUCTION,
      RESET_BAY_INSTRUCTION,
    ].reduce(
      (text, shorter) => text.replace(shorter, instruction),
      line,
    ),
  )

  // A disc with no key gives its own instruction once its rip
  // ends, with or without a lost drive. Until then, nothing is
  // added: the alert already says what comes first.
  return replaced.some((line) => line.includes(instruction))
    ? replaced
    : instruction ===
        KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION
      ? evidence
      : [...evidence, `${instruction}.`]
}

const buildBayView = (input: {
  bay: BaySnapshot
  topics: ReturnType<typeof buildTopics>
  nowMs: number
  /** Bays whose disconnect event also has an expired key. */
  keyBlockedDriveIds: ReadonlySet<string>
  /** Bays whose event entry says the disc has no key. */
  keyUnknownDriveIds: ReadonlySet<string>
}): BayView => {
  const { bay, topics, nowMs } = input
  const slug = driveSlug(bay.driveId)
  const ownVerdict: Verdict | null =
    bay.job?.verdict ?? null
  // The card's own lines may say "Press Reset bay", written when
  // this rip ended, before it knew another bay's key had expired.
  // The event knows, so the card gives the alert's one
  // instruction instead, and keeps the rest of its lines: what
  // happened, and where a partial copy was kept.
  const keyFirstEvidence =
    ownVerdict !== null &&
    input.keyBlockedDriveIds.has(bay.driveId)
      ? withKeyFirst(
          ownVerdict.evidence,
          ownVerdict.kind === "volume_key_unknown" ||
            input.keyUnknownDriveIds.has(bay.driveId) ||
            (bay.job !== null && isKeyUnknownJob(bay.job)),
        )
      : null
  const verdict: Verdict | null =
    ownVerdict !== null && keyFirstEvidence !== null
      ? {
          ...ownVerdict,
          // The message gives the evidence's instruction: the
          // key first, and the key database too for a disc with
          // no key.
          message: keyFirstVerdictMessage({
            message: withKeyFirstVolumeKeyMessage(
              ownVerdict.message,
            ),
            outcomeDetail: keyFirstEvidence.join(" "),
          }),
          evidence: keyFirstEvidence,
        }
      : ownVerdict

  return {
    drive_id: bay.driveId,
    label: bay.label,
    bay: bay.bay,
    dev_path: bay.devPath,
    is_present: bay.isPresent,
    disc_size_sectors: bay.discSizeSectors,
    last_tray_command:
      bay.disc?.bay.lastTrayCommand ?? null,
    is_quarantined: bay.supervision.isQuarantined,
    quarantine_reason: bay.supervision.quarantineReason,
    state: buildDriveStatePayload({
      job: bay.job,
      driveLabel: bay.label,
      bay: bay.bay,
      nowMs,
      // The tray, so `state` here really is byte-for-byte the
      // retained `drive/<slug>` payload the comment above
      // promises. Omitting it left `/json` without `has_disc`,
      // `is_holding_finished_disc`, `disc_name`,
      // `destination_path`, `is_present`, `disc_size_sectors`
      // and `is_adopted` — the seven fields that tell a bay
      // holding a finished disc apart from an empty one, which
      // is the situation that whole half of the payload was
      // added to correct. `undefined` (a producer with no bay
      // table, e.g. a fixture) still OMITS them rather than
      // claiming `has_disc: false` on its behalf.
      disc: bay.disc ?? undefined,
    }),
    state_topic: topics.driveState(slug),
    alert:
      verdict && verdict.kind !== "ok"
        ? buildDriveAlertPayload({
            verdict,
            driveLabel: bay.label,
            bay: bay.bay,
          })
        : null,
    alert_topic: topics.driveAlert(slug),
    verdict_confidence: verdict?.confidence ?? null,
    is_announceable: verdict
      ? isAnnounceable(verdict)
      : false,
    actions: buildBayActions(bay),
  }
}

/**
 * A short, stable tag for a message that is not its kind's
 * template. Not a security hash: it only has to keep two
 * different sentences of one kind apart, across polls.
 */
const messageTag = (message: string): string => {
  let hash = 5381

  for (const character of message) {
    hash = ((hash * 33) ^ character.charCodeAt(0)) >>> 0
  }

  return hash.toString(36)
}

const verdictAlertId = (verdict: Verdict): string =>
  verdict.message ===
  VERDICT_TEMPLATES[verdict.kind].message
    ? `verdict:${verdict.kind}`
    : `verdict:${verdict.kind}:${messageTag(verdict.message)}`

/**
 * Drives that left the bus together, one alert per event.
 *
 * Built from the daemon's record of the event, not from the bays'
 * saved verdicts, for two reasons. A verdict may not exist yet: a
 * lost-drive job is sealed only when its event closes, up to 30
 * seconds after its drive left, and a cancelled one too, while its
 * bay already shows the failed rip. The alert names every bay of
 * the event from the first drop. And the verdicts are hidden
 * until the publish gate opens, while the alert does not read the
 * gate at all: the drop is an observed fact, like the USB flap
 * alert, so it shows on a fresh install too.
 *
 * A bay stays in its event's alert only while it still shows the
 * job that lost its drive. Reset bay starts a new job and takes
 * the bay out, so the alert ends when the last bay is reset.
 * `is_announceable: false`, like the flap alert: a screen banner,
 * never a spoken announcement.
 */
const buildDisconnectAlerts = (
  snapshot: TowerSnapshot,
): TowerAlert[] =>
  (snapshot.disconnectEvents ?? []).flatMap((event) => {
    const shown = event.drives.flatMap((drive) => {
      const bay = snapshot.bays.find(
        (candidate) => candidate.driveId === drive.driveId,
      )

      return bay !== undefined &&
        drive.jobId !== null &&
        bay.job?.id === drive.jobId
        ? [{ bay, drive }]
        : []
    })
    const bays = shown.map(({ bay }) => bay)

    if (bays.length === 0) return []

    // An expired key makes every rip fail until it is refreshed,
    // so the alert must not send the owner straight to Reset bay.
    // The event remembers it even after the bay that reported it
    // is reset: the bays left still cannot rip. It knows it with
    // the publish gate shut; a published verdict says it too. The
    // bays shown now only choose the labels.
    const isKeyBlocked =
      event.hasKeyExpired ||
      bays.some(
        (bay) => bay.job?.verdict.kind === "key_expired",
      )
    // A disc with no decryption key fails again after Reset bay
    // alone, so the alert sends the owner to each bay's own
    // instruction instead. Read from the event, which the rip
    // tells the moment MakeMKV says it, while the rip still
    // settles, and from the finished rip. Neither is hidden by
    // the publish gate.
    const hasKeyUnknown = shown.some(
      ({ bay, drive }) =>
        drive.hasVolumeKeyUnknown === true ||
        (bay.job !== null && isKeyUnknownJob(bay.job)),
    )
    const message = isKeyBlocked
      ? hasKeyUnknown
        ? HUB_DISCONNECT_BOTH_KEYS_MESSAGE
        : HUB_DISCONNECT_KEY_MESSAGE
      : hasKeyUnknown
        ? HUB_DISCONNECT_KEY_UNKNOWN_MESSAGE
        : HUB_DISCONNECT_MESSAGE

    return [
      {
        id: event.id,
        is_shared_event: true,
        verdict: "hub_fault",
        subject: "hub",
        action: "check_hub",
        message,
        confidence: "confirmed",
        is_announceable: false,
        drive_ids: bays.map((bay) => bay.driveId),
        labels: bays.map((bay) => bay.label),
      } satisfies TowerAlert,
    ]
  })

const buildTowerAlerts = (
  snapshot: TowerSnapshot,
): TowerAlert[] => {
  const disconnectAlerts = buildDisconnectAlerts(snapshot)

  // A bay in a disconnect event is told by that event's alert,
  // whatever its own verdict says.
  const eventDriveIds = new Set(
    disconnectAlerts.flatMap((alert) => alert.drive_ids),
  )

  // Keyed by kind AND message. Every kind has one template
  // sentence, so this is one alert per kind, except where the
  // engine words a verdict its own way. This path still sees a
  // shared-disconnect `hub_fault` after a restart, when the
  // daemon's record of the event is gone, and must not fold it
  // into a hub whose drives only slowed down.
  const alertsByKey = new Map<string, TowerAlert>()

  for (const bay of snapshot.bays) {
    const verdict = bay.job?.verdict

    // `ok` is the default verdict and carries no news.
    if (!verdict || verdict.kind === "ok") continue
    if (eventDriveIds.has(bay.driveId)) continue

    // A disc with no decryption key is that bay's own trouble:
    // two such discs share nothing, so each stays on its card.
    const key =
      verdict.kind === "volume_key_unknown"
        ? `${verdictAlertId(verdict)}:${bay.driveId}`
        : verdictAlertId(verdict)
    const existing = alertsByKey.get(key)

    if (!existing) {
      alertsByKey.set(key, {
        id: key,
        is_shared_event: false,
        verdict: verdict.kind,
        subject: verdict.subject,
        action: verdict.action,
        message: verdict.message,
        confidence: verdict.confidence,
        is_announceable: isAnnounceable(verdict),
        drive_ids: [bay.driveId],
        labels: [bay.label],
      })

      continue
    }

    existing.drive_ids.push(bay.driveId)
    existing.labels.push(bay.label)

    // One bay's confirmation is enough to confirm the trouble;
    // the other bays are additional evidence for it, not
    // counter-evidence.
    if (verdict.confidence === "confirmed") {
      existing.confidence = "confirmed"
    }

    existing.is_announceable =
      existing.is_announceable || isAnnounceable(verdict)
  }

  return [...disconnectAlerts, ...alertsByKey.values()]
}

/**
 * Turn a flapping bus into the banner that tells the owner to
 * change the cable.
 *
 * Reuses the `hub_fault` KIND — the alert model already has one
 * verdict for "the USB hub or its power, not your discs", which is
 * exactly what a flap is, and it already carries the red hardware
 * tone and the `check_hub` action. Only the MESSAGE is
 * flap-specific, and `TowerAlert.message` is free text per alert,
 * so no new verdict kind is spent. `confidence: "confirmed"`
 * because this is a directly observed fact (drives crossed the bus
 * repeatedly), not an inference from read timings.
 *
 * `is_announceable: false` on purpose: this is a screen banner,
 * not something to read aloud over MQTT every five seconds while
 * the cable stays bad.
 */
const buildUsbAlert = (
  snapshot: TowerSnapshot,
): TowerAlert | null => {
  if (!snapshot.usbStability.isUnstable) return null

  const flapping = new Set(
    snapshot.usbStability.flappingDriveIds,
  )
  const labels = snapshot.bays
    .filter((bay) => flapping.has(bay.driveId))
    .map((bay) => bay.label)

  return {
    id: "usb-flap",
    is_shared_event: false,
    verdict: "hub_fault",
    subject: "hub",
    action: "check_hub",
    message:
      "The USB connection to the tower keeps dropping and " +
      "reconnecting. Discs cannot be read reliably while this " +
      "is happening — a drive that flaps mid-read is why a disc " +
      'lands as "could not read a name". Try a different USB ' +
      "cable or port; a passive extension, or two cables joined, " +
      "is the usual cause.",
    confidence: "confirmed",
    is_announceable: false,
    drive_ids: [...snapshot.usbStability.flappingDriveIds],
    labels,
  }
}

export const buildTowerView = (input: {
  snapshot: TowerSnapshot
  nowMs: number
  isFake?: boolean
  fixture?: string | null
  topicConfig?: TopicConfig
}): TowerView => {
  const {
    snapshot,
    nowMs,
    isFake = false,
    fixture = null,
    topicConfig = createTopicConfig(),
  } = input

  const topics = buildTopics(topicConfig)
  const alerts = buildTowerAlerts(snapshot)
  const keyBlockedDriveIds = new Set(
    alerts
      .filter(
        (alert) =>
          alert.is_shared_event &&
          (alert.message === HUB_DISCONNECT_KEY_MESSAGE ||
            alert.message ===
              HUB_DISCONNECT_BOTH_KEYS_MESSAGE),
      )
      .flatMap((alert) => alert.drive_ids),
  )
  // Known from the event while a rip still settles, before its
  // outcome says it.
  const keyUnknownDriveIds = new Set(
    (snapshot.disconnectEvents ?? []).flatMap((event) =>
      event.drives
        .filter(
          (drive) =>
            drive.hasVolumeKeyUnknown === true &&
            drive.jobId !== null &&
            snapshot.bays.some(
              (bay) =>
                bay.driveId === drive.driveId &&
                bay.job?.id === drive.jobId,
            ),
        )
        .map((drive) => drive.driveId),
    ),
  )

  return {
    schema_version: 1,
    host: snapshot.host,
    generated_at: nowMs,
    is_fake: isFake,
    fixture,
    is_mqtt_enabled: snapshot.isMqttEnabled,
    is_tower_present: snapshot.bays.some(
      (bay) => bay.isPresent,
    ),
    drive_count: snapshot.bays.length,
    active_count: snapshot.bays.filter(
      (bay) =>
        bay.job !== null && isJobActive(bay.job.state),
    ).length,
    bays: snapshot.bays.map((bay) =>
      buildBayView({
        bay,
        topics,
        nowMs,
        keyBlockedDriveIds,
        keyUnknownDriveIds,
      }),
    ),
    alerts,
    usb_alert: buildUsbAlert(snapshot),
    loaded_discs: buildLoadedDiscsPayload({
      // The watcher's own summary when it provided one — the SAME
      // fold MQTT publishes, phantoms from the on-disk ledger
      // included, so `/json` and the reminder never disagree after
      // a restart against a dark tower
      // ([decision](docs/decisions/2026-07-30-loaded-discs-rebuild-from-the-bay-ledger.md)).
      // The fallback below is for a fixture or a watcher-less
      // snapshot, which have no ledger to rebuild from anyway.
      summary:
        snapshot.loadedDiscs ??
        summariseLoadedDiscs(
          // Off `disc.bay` — the watcher's own bay state — and not
          // off the flattened fields beside it. `disc: null` means
          // "this producer was never told about the tray", which is
          // every fixture, and a bay in that state must contribute
          // NOTHING rather than a defaulted `hasDisc: false`. Same
          // rule the tray payload already keeps.
          snapshot.bays.flatMap((bay) =>
            bay.disc === null
              ? []
              : [
                  {
                    bay: bay.bay,
                    label: bay.label,
                    isDrivePresent: bay.isPresent,
                    hasDisc:
                      bay.disc.bay.sizeSectors !== null,
                    isLatched:
                      bay.disc.bay.phase === "done" ||
                      bay.disc.bay.phase === "quarantined",
                    isRipped:
                      bay.disc.bay.outcome?.kind ===
                      "completed",
                    title: bay.disc.bay.discName,
                  },
                ],
          ),
        ),
      nowMs,
    }),
    last_rip: snapshot.lastRip
      ? buildRipEventPayload({
          job: snapshot.lastRip.job,
          verdict: snapshot.lastRip.verdict,
          driveLabel: snapshot.lastRip.driveLabel,
        })
      : null,
    last_rip_topic: topics.ripLast,
    availability_topic: topics.availability,
    error: snapshot.collectorError,
  }
}
