import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  mkdir,
  readdir,
  rename,
  rmdir,
  stat,
} from "node:fs/promises"
import { basename, join } from "node:path"
import {
  type DiscType,
  describeVolumeKeyUnknown,
  type FailureReason,
  type JobProgress,
  KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_RESET_INSTRUCTION,
  RESET_BAY_INSTRUCTION,
} from "@rip-deck/contracts"
import {
  catchError,
  defaultIfEmpty,
  defer,
  EMPTY,
  exhaustMap,
  firstValueFrom,
  from,
  lastValueFrom,
  map,
  mergeMap,
  type Observable,
  of,
  raceWith,
  Subject,
  tap,
} from "rxjs"
import type { BayAction } from "../api/towerView.ts"
import {
  type DriveRegistry,
  type DriveRegistryEntry,
  loadDriveRegistry,
  parseTrueModel,
  resolveDrive,
} from "../drives/registry.ts"
import {
  type ProbedDrive,
  probeAllDrives,
} from "../drives/sysfs.ts"
import {
  adoptBayAtStartup,
  type BayLedger,
  type BayLedgerRecord,
  bayLedgerPath,
  EMPTY_BAY_LEDGER,
  ledgerFingerprint,
  readBayLedger,
  toLedgerRecords,
  toTrayRecords,
  writeBayLedger,
} from "./bayLedger.ts"
import {
  buildCyanripInvocation,
  type CyanripCommand,
  type CyanripInvocation,
  resolveCyanripAlbumDir,
  resolveCyanripCommand,
} from "./cyanripCommand.ts"
import {
  type CyanripProcessResult,
  runCyanripJob,
} from "./cyanripJob.ts"
import {
  buildDdrescueInvocation,
  buildDdrescueKillArgs,
  DATA_DISC_SECTOR_BYTES,
  type DdrescueCommand,
  resolveDdrescueCommand,
} from "./ddrescueCommand.ts"
import {
  applyOutputOwnership,
  buildDataImageFolderName,
  buildDataImagePaths,
  buildFolderName,
  checkFreeSpace,
  createOutputOwnership,
  finaliseDestination,
  incompleteDirName,
  prepareDestination,
  renameIntoFreeName,
} from "./destination.ts"
import { enumerateDrives } from "./discIndex.ts"
import {
  type DiscAttentionReason,
  detectDiscType,
} from "./discType.ts"
import {
  createEventLog,
  createNullEventLog,
} from "./eventLog.ts"
import type { Governor } from "./governor.ts"
import {
  chooseDiscNameSource,
  identifyDisc,
} from "./identifyDisc.ts"
import {
  type BayStall,
  isSameBayStall,
  type Liveness,
  toBayStall,
} from "./liveness.ts"
import {
  type LoadedDiscSummary,
  phantomLoadedBays,
  summariseLoadedDiscs,
} from "./loadedDiscs.ts"
import {
  findPartialOutputMention,
  keptPartialOutputSentence,
  type PartialOutputDeps,
  partialOutputClause,
  verifyPartialOutputClaim,
} from "./partialOutput.ts"
import {
  ISOLATED_DISC_INDEX,
  type MakemkvCommand,
  type RipIsolation,
  resolveMakemkvCommand,
  resolveRipCacheMb,
  resolveRipIsolation,
} from "./ripCommand.ts"
import {
  appendRipHistory,
  RIP_HISTORY_VERSION,
  type RipHistoryRecord,
  ripHistoryPath,
} from "./ripHistory.ts"
import {
  type RipJobResult,
  runRipJob,
  waitForDetachedSeals,
} from "./ripJob.ts"
import { waitForSettledMedia } from "./settle.ts"
import {
  type EjectCommand,
  resolveEjectCommand,
  runTrayCommand,
  TRAY_TUNING,
  type TrayResult,
} from "./tray.ts"
import {
  type BayTarget,
  type BayTrayCommand,
  buildClearLoadedResponse,
  buildTowerPowerOffResponse,
  buildTrayCommandResponse,
  buildTrayPowerOnResponse,
  decideTrayBayAction,
  isBayTargeted,
  isRipCompleted,
  type TrayBayResult,
  type TrayCommandRequest,
  type TrayCommandResponsePayload,
} from "./trayCommand.ts"
import {
  unrefInterval,
  unrefTimeout,
} from "./unrefTimers.ts"
import { resetUsbDrive } from "./usbReset.ts"
import {
  detectTransitions,
  pruneTransitions,
  STABLE_USB,
  summariseUsbStability,
  type UsbStability,
  type UsbTransition,
} from "./usbStability.ts"
import { verifyDiscImage } from "./verifyDiscImage.ts"

/**
 * The watcher — insert a disc, get a rip.
 *
 * This is the piece that closes the gap ARM's retirement left
 * open: *"I want it to rip as many discs as I insert. If I insert
 * 9 discs, start 9 rips of the correct type."*
 * ([decision](../../../../docs/decisions/2026-07-26-auto-rip-every-inserted-disc-concurrently.md))
 *
 * It automates, per bay, exactly the sequence `rip-deck rip`
 * already performs by hand, in the same order and with the same
 * refusals: settle, type, identify, resolve, rip. Nothing here
 * decides anything a human command would have decided
 * differently — the only new question is *when*, and the only new
 * risk is *repeatedly*.
 *
 * ## The failure mode this file exists to prevent
 *
 * A poll loop that starts a rip because a bay has media will start
 * that rip again on the next tick, and the tick after that. The
 * manual CLI never had to think about it — a human runs the
 * command once. Automated, the same logic is an insert/eject-class
 * flap-storm wearing different clothes, and the flap-storm is the
 * documented root cause that killed valid rips in *other* bays.
 *
 * So the bay state machine below is not bookkeeping, it is the
 * safety mechanism, and it holds three lines:
 *
 *  1. **A finished, failed or flagged disc is latched.** Nothing
 *     reconsiders that bay until the media actually changes.
 *  2. **Only a PRESENT drive reporting an empty tray releases the
 *     latch.** A drive vanishing from sysfs is not evidence its
 *     disc left — and USB re-enumeration on this tower is routine,
 *     so treating a disappearance as an ejection would re-rip
 *     every finished disc in the rack.
 *  3. **Starts are counted, and a bay that keeps starting without
 *     the tray ever going empty is quarantined.** That is the
 *     backstop for a drive whose reported size flaps between two
 *     values, which is the one input that could otherwise walk
 *     around rule 1 forever.
 *
 * **No decision in this file ejects anything.** Not one branch of
 * `decideBayAction` produces a tray movement, and none may ever
 * be added: the recorded rule is **never eject-loop**
 * ([decision](../../../../docs/decisions/2026-07-26-auto-rip-every-inserted-disc-concurrently.md)),
 * and an automatic eject on the rip cycle is exactly the
 * flap-storm that killed valid rips in other bays. It is why
 * `settle.ts` and `discType.ts` refuse rather than retry, and why
 * an unreadable disc's outcome is a state, not an action.
 *
 * ⚠️ That rule is **narrower** than "rip-deck never ejects",
 * which this repo once wrongly claimed
 * ([decision](../../../../docs/decisions/2026-07-26-operator-triggered-eject-over-mqtt.md)).
 * `runTrayCommand` below moves trays on an **operator's** command
 * and is reachable only from the MQTT command surface — never
 * from the poll loop, never from an outcome. Nothing re-inserts,
 * so no loop exists.
 *
 * ## Bay state survives a restart, and has to
 *
 * The bay table used to be built empty on every boot, which meant
 * a restart with finished discs still loaded **re-ripped every
 * one of them** — a fresh bay is `idle`, so THE RULE could not
 * fire. `bayLedger.ts` persists the latched bays and
 * `adoptBayAtStartup` decides what a bay that already has a disc
 * in it may do. Read that file before changing anything here
 * about `done`.
 *
 * ## Why this may live in the parent process
 *
 * `AGENTS.md`: **never block the parent process on a device
 * call.** The watcher supervises nine bays from the parent, so one
 * synchronous device call here freezes all nine and the API with
 * them. It follows the same five rules `rip/sampler.ts` sets out,
 * for the same reason:
 *
 *  - The poll reads **sysfs and udev files only** — `probeAllDrives`
 *    is `readdir`/`readFile`/`realpath`, and `detectDiscType` is
 *    two file reads. No ioctl, no SCSI command, nothing that can
 *    sit in D-state for 600 s.
 *  - Every probe **races a watchdog** shorter than the poll
 *    interval, and a probe is never queued behind an outstanding
 *    one. A wedged drive costs one dangling read, not a queue.
 *  - **Ticks never overlap**, so a slow tick is skipped rather
 *    than interleaved. `exhaustMap` is what says so: a tick that
 *    arrives mid-poll is dropped, not queued.
 *  - The **rip itself is never awaited by the loop.** Everything
 *    that touches a device for real — `waitForSettledMedia`'s
 *    two-minute window, `identifyDisc`'s scoped `info`,
 *    `runRipJob`'s three-hour child — is pushed onto the dispatch
 *    subject, which the tick does not wait for and cannot be
 *    wedged by.
 *  - The timer is **`unref()`d** unless the caller says this
 *    watcher IS the process — `unrefInterval`, because RxJS's own
 *    `interval` keeps its handle ref'd and would make
 *    `rip-deck rip` hang on exit.
 *
 * One wedged drive therefore costs exactly one bay.
 *
 * ## Concurrency is bounded twice, on purpose
 *
 * The governor holds the leases and is the real cap. The dispatch
 * pipeline's `mergeMap` is bounded to **that same number**, so it
 * can never queue a rip the governor has already leased a bay to
 * — a queued dispatch would hold a lease while doing nothing,
 * which is the one way a bound here could make the tower slower
 * rather than safer. Unbounded `mergeMap` was the alternative and
 * is the wrong one: nine wedged drives are exactly the case this
 * file exists for, and "as many as arrive" is not a bound.
 *
 * ## Zero drives is normal
 *
 * The tower is powered independently of this service (F3), so an
 * empty bus is a valid steady state and never an alarm. The
 * watcher keeps polling and says nothing until that changes.
 */

export const WATCHER_TUNING = {
  /**
   * How often the bus is re-read.
   *
   * Five seconds is chosen against the human, not the machine: a
   * disc takes ~15 s to spin up and `waitForSettledMedia` spends
   * six of those debouncing anyway, so polling faster buys no
   * latency a person could notice while multiplying the number of
   * chances to act on a half-inserted disc.
   */
  pollIntervalMs: 5_000,

  /**
   * How long a bus probe gets before it is abandoned.
   *
   * Shorter than `pollIntervalMs`, so an abandoned probe can never
   * still be running when the next tick fires. Same reasoning and
   * same shape as `SAMPLER_TUNING.readTimeoutMs`: sysfs reads are
   * not supposed to be able to hang, and "not supposed to" is not
   * a guarantee worth betting nine bays on.
   */
  probeTimeoutMs: 3_000,

  /**
   * How long one USB reset of a drive with a stuck tray command
   * may take before the watcher stops waiting for it.
   *
   * The reset itself spends three seconds waiting for the drive
   * to leave the bus and return, so this is slack for a slow
   * kernel and not a guess about drives.
   */
  stuckTrayResetTimeoutMs: 10_000,

  /**
   * How long a stuck tray child gets to exit after its drive was
   * reset.
   *
   * The kernel ends the child's wait when the drive leaves the
   * bus, so a child that is still alive after this did not
   * respond to the reset.
   */
  stuckTrayExitGraceMs: 2_000,

  /**
   * How many guarded resets may be out past their watchdog at
   * once while the daemon shuts down.
   *
   * While the daemon runs, the answer is one. At shutdown nobody
   * can press again, so the next stuck drive is still reset.
   * Two is the cap. It counts every guarded reset whose turn
   * comes after `stop()` has begun, and not only the ones that
   * `stop()` starts itself. A reset the kernel will not finish
   * keeps one of Node's four file-system threads, a
   * partial-output look that has not come back may keep a third,
   * and the rips that are landing need the last one for the
   * ledger.
   */
  overdueResetLimitAtStop: 2,

  /**
   * How long after one of this daemon's own USB resets a drive's
   * disconnect and reconnect are still read as that reset.
   *
   * The drive is back on the bus a few seconds after the bind,
   * and the poll that sees it return can be one interval later
   * still. A minute covers both with room to spare. A drive that
   * keeps dropping for longer than that is counted again.
   */
  ownResetSettleMs: 60_000,

  /**
   * How often a latched "partial output KEPT at" sentence is
   * re-read against the disk.
   *
   * The folder it names can be deleted or renamed at any time,
   * and the bay card repeats the sentence for as long as the disc
   * sits there. A minute is short enough that the card is right
   * by the time someone walks to the tower, and one `stat` per
   * failed bay per minute costs nothing.
   */
  partialOutputRecheckMs: 60_000,

  /**
   * Consecutive empty-tray readings needed to re-arm a bay.
   *
   * More than one, because a single reading is not evidence: the
   * kernel reports the 1 GiB sentinel (2097151 sectors) for a tray
   * that is empty *or* momentarily unreadable, and a disc being
   * re-read mid-spin can produce one of those. Two readings ten
   * seconds apart cannot.
   */
  rearmEmptyObservations: 2,

  /**
   * Starts allowed on one bay before it is quarantined.
   *
   * The counter resets only when the tray is confirmed empty, so
   * this bounds the one loop the latch cannot: a drive whose
   * reported size oscillates between two values looks like a new
   * disc arriving, over and over. Three attempts, then the bay
   * stops on its own and waits for the disc to be taken out.
   */
  maxStartsPerDisc: 3,

  /**
   * Consecutive empty readings before a bay's tray is trusted as
   * GENUINELY empty (`hasSettledEmpty`), and a disc that appears is
   * a fresh insert to rip rather than one that was already loaded.
   *
   * ⚠️ **This is the cold-power-on guard.** When the tower powers
   * on, a drive enumerates a moment before its disc is readable, so
   * the drive's first sighting looks EMPTY. Trusting that one empty
   * reading meant the disc that appeared a poll later was treated
   * as freshly inserted and RE-RIPPED a disc that was loaded before
   * the tower came on (measured: an already-backed-up
   * UHD disc). A genuinely empty drive stays empty for many polls; a
   * spin-up is over in one. Higher than `rearmEmptyObservations`
   * because the cost of trusting empty too early is a full-disc re-rip,
   * where the cost of trusting it too late is a few seconds before
   * a real insert starts
   * ([decision](../../../../docs/decisions/2026-07-31-a-disc-present-at-power-on-is-adopted-not-ripped.md)).
   */
  settleEmptyObservations: 3,
} as const

/* ------------------------------------------------------------ *
 * The per-bay state machine — a pure reducer.
 * ------------------------------------------------------------ */

/**
 * What a bay is doing.
 *
 * Deliberately NOT `JobState` from `@rip-deck/contracts`. That type
 * describes a *job*, which ends; this describes a *bay*, which
 * outlives its jobs and whose whole purpose is to remember that
 * one already happened.
 */
export type BayPhase =
  /** Armed and empty. The only phase a rip can start from. */
  | "idle"
  /** Settling, typing and identifying. The bay is claimed. */
  | "starting"
  /** A ripper child is running against this drive. */
  | "ripping"
  /** Terminal for the disc that is in the drive right now. */
  | "done"
  /** Started too many times without the tray ever going empty. */
  | "quarantined"

export type BayOutcomeKind =
  | "completed"
  /**
   * The rip WORKED, and something about it is worth saying.
   *
   * A separate kind rather than a flag on `completed`, because
   * every reader of this union already switches on the kind —
   * the chip, the ledger, the job state, the console line — and
   * a flag beside it would be a second thing each of them had to
   * remember to look at. The third state is the point
   * ([decision](../../../../docs/decisions/2026-08-27-a-read-error-on-a-verified-backup-is-a-warning-not-a-failure.md)).
   *
   * It is a SUCCESS: the disc is backed up, the bay latches, and
   * `toJobState` maps it to `completed`. What differs is the
   * colour and the sentence.
   */
  | "completed_with_warnings"
  | "failed"
  /** Flagged for a human. The disc STAYS in the drive. */
  | "needs_attention"
  /**
   * The disc left before the rip could start.
   *
   * Not a failure and not a latch: it re-arms the bay. The start
   * counter survives it, so a drive that produces this in a loop
   * still quarantines.
   */
  | "no_media"

export type BayOutcome = {
  kind: BayOutcomeKind
  /** Plain language, for the console and the card. */
  detail: string
  /** Structured cause retained for the API and web UI. */
  failureReason?: FailureReason
  /** Largest available read-error count from MakeMKV or sysfs. */
  readErrorCount?: number
  /**
   * MakeMKV said it has no decryption key for this disc
   * (`MSG:3303`), whatever won the reason. Read by the tower
   * alert and the card, which must not send this bay straight to
   * Reset bay. Absent on outcomes saved before it existed; their
   * `failureReason` says it.
   */
  hasVolumeKeyUnknown?: boolean
  /**
   * What went wrong on a rip that still worked, if anything.
   *
   * Optional so every existing construction site — and every
   * ledger file written before this field existed — stays valid.
   * Absent and empty mean the same thing: nothing to say.
   */
  warnings?: string[]
}

export type BayState = {
  /**
   * Stable drive identity — the USB port path.
   *
   * **Never `/dev/srN`.** It reshuffles on every USB
   * re-enumeration, and a bay's memory of "this disc is already
   * done" attached to a name that moves is worse than no memory at
   * all: it would latch the wrong bay and re-rip the right one.
   */
  driveId: string
  phase: BayPhase
  /**
   * `/sys/block/srN/size` for the disc this bay last acted on.
   *
   * The disc fingerprint, and the reason a finished disc is not
   * re-ripped on the next tick. Coarse on purpose — it is not
   * trying to tell two same-sized discs apart, it is trying to
   * tell "the same disc, still sitting there" from "something
   * changed", and it is backed by the start counter for the case
   * where it is fooled.
   */
  sizeSectors: number | null
  /**
   * The disc's own name, as `identifyDisc` read it.
   *
   * Written from `onIdentified`, which already fires minutes
   * before the outcome does — so this costs no extra device
   * access, and there is exactly one `makemkvcon` read of the
   * label per rip either way.
   *
   * It is here rather than only inside `outcome.detail` because
   * the dashboard needs the NAME, and pulling it back out of an
   * English sentence is the `MSG:5072` mistake this repo refuses
   * on principle. Persisted (`bayLedger.ts` v2), so a held disc
   * still has a name after a restart.
   */
  discName: string | null
  /**
   * What the disc turned out to be — `cd`, `bluray`, `uhd`, …
   *
   * Written from the same `onIdentified` as `discName`, which is
   * why it costs nothing: `decideDiscType` has already run by
   * then (it is what chose the ripper), and re-deriving it later
   * would need udev and a settled drive.
   *
   * Here because the poster lookup has to route on it — an audio
   * CD belongs at a music provider, and asking a film database
   * about an album is how a CD ends up wearing a film's poster.
   * Everything downstream used to write `discType: "unknown"`
   * because the bay table did not record it. Persisted, so an
   * adopted disc is still typed after a restart.
   */
  discType: DiscType | null
  /**
   * Where this bay's rip landed. Null until one has.
   *
   * Same argument as `discName`: the path is in the completion
   * sentence for a human to read, and a structured field for
   * anything that has to render it. Only a rip that actually
   * published sets it — a failure's partial output is reported
   * in the outcome, never here, because this field reads as
   * "the backup is at".
   */
  destinationPath: string | null
  outcome: BayOutcome | null
  /**
   * This bay's disc was ADOPTED, not started here.
   *
   * True only for a bay `adoptBayAtStartup` latched from the
   * ledger: the disc was finished with by the daemon that ran
   * before this one, so nothing in this process ever ripped it
   * and it has no telemetry of its own. It cannot be inferred
   * downstream — an adopted bay does emit one "held on startup"
   * note, which looks exactly like any other bay speaking.
   */
  isAdopted: boolean
  /**
   * When the CURRENT outcome was latched. Null for none.
   *
   * Distinct from `updatedAtMs`, which moves on every tick a
   * held bay is looked at and so cannot date anything: this is
   * the instant the disc in this tray was finished with, and it
   * survives both a restart (through the ledger) and every
   * subsequent hold. It is the only timestamp an ADOPTED disc
   * has, and what stops its card from claiming its rip started
   * one second ago, every second, forever.
   */
  latchedAtMs: number | null
  /**
   * The rip this bay is running, or the last one it ran.
   *
   * It SURVIVES the latch (`applyBayOutcome`) rather than being
   * cleared with it, because `<uuid>.robot.log` outlives the rip
   * and a finished disc's card offers that log. Cleared by the
   * disc leaving, which is when the capture stops describing
   * what is in the tray. Null for a bay that has never started
   * one, and for a quarantine — decided by the poll loop, which
   * never had a job.
   */
  jobUuid: string | null
  /**
   * The last tray command rip-deck itself sent this bay.
   *
   * ⚠️ **Not a reading of the drawer.** There is no reading of
   * the drawer to be had: sysfs reports MEDIA, and an open tray
   * and a closed empty tray are the same bytes without a
   * `CDROM_DRIVE_STATUS` ioctl Node cannot issue. This is the
   * honest substitute the dashboard's ⏏ toggle stands on — *"the
   * last thing I did was open it"* — and it is written only when
   * a tray actually moved, never on a refusal or a skip.
   *
   * It OUTLIVES the disc: `applyBayDecision`'s `rearm` rebuilds
   * every other field from scratch and carries this one across,
   * because the press it exists to answer is the one after the
   * operator has taken the disc out.
   */
  lastTrayCommand: BayTrayCommand | null
  /** Starts since the tray was last confirmed empty. */
  startCount: number
  /** Consecutive empty readings, for the re-arm debounce. */
  emptyObservationCount: number
  /**
   * This drive's tray has been confirmed GENUINELY empty since the
   * drive last appeared on the bus.
   *
   * ⚠️ **The cold-power-on guard.** A disc auto-rips only from a bay
   * whose tray was seen settled-empty first — proof the disc is a
   * fresh insert, not one that was already loaded when the tower
   * powered on. It is FALSE on a fresh bay and reset to false the
   * moment a drive drops off the bus (a power cycle re-opens the
   * question), and becomes true only after
   * `settleEmptyObservations` consecutive empty readings. A disc
   * that appears before then is routed back through
   * `adoptBayAtStartup` — held or ledger-recognised, never
   * blind-ripped
   * ([decision](../../../../docs/decisions/2026-07-31-a-disc-present-at-power-on-is-adopted-not-ripped.md)).
   */
  hasSettledEmpty: boolean
  /**
   * The disc this bay last FINISHED with — set the instant a rip
   * latches terminal (`applyBayOutcome`), and carried THROUGH a
   * re-arm where every other disc field is wiped.
   *
   * ⚠️ **The power-cycle guard.** When the tower's USB power cycles,
   * the daemon keeps running: `adoptBayAtStartup` never re-runs, the
   * in-memory `ledger` is a stale startup snapshot, and the drive
   * enumerates for ~10s reporting an empty tray before its disc is
   * readable — long enough that a `done` bay RE-ARMS to `idle` and
   * `persistLedger` erases its on-disk record before the disc reads.
   * So neither the ledger nor `hasSettledEmpty` can tell that the
   * disc which reappears is one already ripped: the 1.2.4 guard keyed
   * on `hasSettledEmpty` and re-ripped a completed disc (a
   * Blu-ray). This field is the bay's OWN memory that
   * survives the re-arm — a returning disc whose size matches it is
   * held, never re-ripped. `null` for a bay that has finished
   * nothing
   * ([decision](../../../../docs/decisions/2026-07-31-power-cycle-holds-a-finished-disc-from-bay-memory.md)).
   */
  lastFinished: BayLedgerRecord | null
  /**
   * A human has SAID this bay's disc is out, and the drive has
   * not agreed.
   *
   * Written only by the `clear_loaded` press ("Mark as taken
   * out"). It clears the reminder AND hides the old terminal card.
   * The latch, the fingerprint and the start counter are all
   * untouched, so a disc that really is still in the tray is still
   * held rather than re-ripped.
   *
   * ⚠️ **Without it the button does nothing on this rack.** These
   * drives keep reporting their disc long after the tray opens
   * ([decision](../../../../docs/decisions/2026-07-27-tray-memory-beats-disc-presence.md)),
   * so a present bay's `sizeSectors` is not evidence the disc is
   * there — and `clear_loaded` used to skip every present bay to
   * avoid "claiming a disc anyone can see is gone".
   *
   * Cleared by every fold that changes which disc this bay is
   * about — `start`, `rearm`, `quarantine`, and the outcome latch
   * — so a dismissal can never silence the reminder for the NEXT
   * disc. Persisted with the disc record it belongs to
   * (`BayLedgerRecord.isLoadedDismissed`), so a deploy landing
   * after the press does not bring the reminder back.
   */
  isLoadedDismissed: boolean
  /** A human told the liveness watchdog to continue this rip. */
  isKeepTryingRequested?: boolean
  /**
   * What the liveness watchdog last said about the running rip,
   * or null while it reads normally.
   *
   * A live reading and never persisted: the ledger writes its own
   * fields, and a restarted daemon has no rip to judge. Cleared
   * when a rip starts and when it finishes, so it can only ever
   * describe the rip in the tray now. It is what makes the card
   * read `stalled` and offer Keep trying before the watchdog
   * abandons the rip.
   */
  stall?: BayStall | null
  updatedAtMs: number
}

/** One tick's reading of one bay. */
export type BayObservation = {
  /**
   * The drive is in this probe's results at all.
   *
   * False is NOT "the disc was removed" — it is "we cannot see the
   * drive", which happens on a USB re-enumeration and every time
   * the tower is powered off.
   */
  isDrivePresent: boolean
  hasMedia: boolean
  sizeSectors: number
}

/**
 * What the last probe saw of one bay's HARDWARE.
 *
 * Kept beside `BayState` rather than inside it, and never
 * persisted: `BayState` is the pure fold the ledger writes down
 * and none of this is worth remembering across a restart — it is
 * a reading, retaken every tick. `/dev/srN` above all, which
 * reshuffles on every USB re-enumeration.
 *
 * It exists because every field below is knowable ONLY in the
 * poll loop, which holds the probe and the registry; no handler
 * carries either. Until this was surfaced, every drive in
 * `/json` read `name: null, mount: null, maker: null,
 * model: null, serial_id: null` — the dashboard had no drive
 * identity at all.
 */
export type BaySighting = {
  driveId: string
  /**
   * The drive answered THIS probe.
   *
   * The real fact behind `BayObservation.isDrivePresent`, and
   * not "the watcher has seen this bay once" — which is what the
   * API used to publish, so bays lingered as present forever
   * after the owner switched the tower off.
   */
  isDrivePresent: boolean
  bay: number | null
  /** House label, already bay-prefixed: `07 - Example BD-X300`. */
  label: string
  /** `/dev/srN`. EPHEMERAL — never identity. Null when absent. */
  devPath: string | null
  vendor: string | null
  /**
   * The REGISTRY's true model wherever there is one: a
   * cross-flashed drive can report another vendor's model.
   */
  model: string | null
  /** Firmware serial — canonical identity, registry only. */
  serial: string | null
}

export type BayDecision =
  | { action: "start" }
  /** Media confirmed gone. Forget the disc, arm the bay. */
  | { action: "rearm" }
  | { action: "quarantine"; reason: string }
  /** Do nothing this tick, and say why. */
  | { action: "hold"; reason: string }

export const createBayState = (input: {
  driveId: string
  atMs: number
}): BayState => ({
  driveId: input.driveId,
  phase: "idle",
  sizeSectors: null,
  discName: null,
  discType: null,
  destinationPath: null,
  outcome: null,
  isAdopted: false,
  latchedAtMs: null,
  jobUuid: null,
  lastTrayCommand: null,
  startCount: 0,
  emptyObservationCount: 0,
  // A fresh bay has not confirmed its tray empty yet — the drive
  // may have just powered on with a disc already in it.
  hasSettledEmpty: false,
  // A fresh bay has finished nothing to remember.
  lastFinished: null,
  // Nobody has said anything about a disc this bay does not yet
  // have. `rearm` builds through here, which is what makes the
  // dismissal die with the disc it was about.
  isLoadedDismissed: false,
  isKeepTryingRequested: false,
  stall: null,
  updatedAtMs: input.atMs,
})

/**
 * What to do about one bay, given one reading.
 *
 * Pure, and takes the governor's answer as a boolean rather than
 * the governor itself, so all nine bays' transitions — including
 * the ones that only happen on hardware nobody can reproduce on
 * demand — are testable without a drive. Same shape as
 * `decideOnChildExit` in `@rip-deck/contracts`.
 *
 * Read the order of these branches as the safety argument: every
 * path that could start a rip is guarded by all three of the
 * latch, the fingerprint and the start counter, and there is no
 * path at all that ejects.
 */
export const decideBayAction = (input: {
  bay: BayState
  observation: BayObservation
  /** The governor has room for another rip right now. */
  isSlotAvailable: boolean
}): BayDecision => {
  const { bay, observation } = input

  // A drive we cannot see tells us nothing about its disc. Holding
  // here is what stops a USB re-enumeration — routine on this
  // tower — from reading as "nine discs were just ejected", which
  // would re-rip the entire rack.
  if (!observation.isDrivePresent) {
    return {
      action: "hold",
      reason: "the drive is not on the bus right now",
    }
  }

  // The bay is claimed. Whatever the tray says, the running task
  // owns this drive: a disc that vanishes mid-rip is `ripJob`'s
  // business (it fails `disc_removed`), not the poll loop's, and
  // two opinions about one device is how a drive gets two writers.
  if (bay.phase === "starting" || bay.phase === "ripping") {
    return {
      action: "hold",
      reason: `already ${bay.phase}`,
    }
  }

  if (!observation.hasMedia) {
    const isRearmDue =
      bay.phase !== "idle" &&
      bay.emptyObservationCount + 1 >=
        WATCHER_TUNING.rearmEmptyObservations

    return isRearmDue
      ? { action: "rearm" }
      : { action: "hold", reason: "the tray is empty" }
  }

  // Quarantine clears on an empty tray and on nothing else — see
  // the branch above. That is deliberate and it matches
  // `clearQuarantine`'s reasoning in `@rip-deck/contracts`: the way
  // out is a human doing something, and here the human action IS
  // taking the disc out.
  if (bay.phase === "quarantined") {
    return {
      action: "hold",
      reason:
        "quarantined — take the disc out to re-arm this bay",
    }
  }

  // THE RULE. A disc that has already been ripped, has already
  // failed, or has already been flagged is not picked up again
  // while it is still sitting in the drive.
  if (
    bay.phase === "done" &&
    observation.sizeSectors === bay.sizeSectors
  ) {
    return {
      action: "hold",
      reason: `already ${bay.outcome?.kind ?? "handled"}`,
    }
  }

  // Reachable two ways: a genuinely new disc that arrived without
  // us ever seeing the tray empty, or a drive whose reported size
  // is oscillating. The second one is indistinguishable from the
  // first at this level and would loop forever, so it is bounded
  // here rather than diagnosed.
  if (bay.startCount >= WATCHER_TUNING.maxStartsPerDisc) {
    return {
      action: "quarantine",
      reason:
        `Started ${bay.startCount} times without the tray ` +
        "ever reading empty. Either the disc keeps changing " +
        "size or the drive is confused; the disc has been " +
        "left exactly where it is.",
    }
  }

  if (!input.isSlotAvailable) {
    return {
      action: "hold",
      reason: "waiting for a rip bay",
    }
  }

  return { action: "start" }
}

/**
 * Fold a decision back into the bay.
 *
 * Takes the observation too, because the two counters are
 * observation arithmetic rather than decisions — keeping them here
 * is what lets `decideBayAction` stay a readable list of refusals.
 */
export const applyBayDecision = (input: {
  bay: BayState
  observation: BayObservation
  action: BayDecision
  atMs: number
  /** Required for `start`; ignored otherwise. */
  jobUuid?: string
}): BayState => {
  const { bay, observation, action, atMs } = input

  // A drive that is off the bus tells us nothing about its tray,
  // so it must HOLD this tally rather than reset it. Resetting to
  // zero on every off-bus poll meant a drive flapping off the bus
  // between two confirmed-empty reads oscillated 1 → 0 → 1 → 0 and
  // never reached `rearmEmptyObservations` — so a rip that failed
  // while the tower's USB power was unstable latched its verdict
  // forever, with no disc in the tray (a USB power incident;
  // see `docs/decisions/2026-07-28-empty-tray-clears-a-terminal-verdict.md`).
  // Only a disc we can actually SEE — present, with media — is
  // evidence the tray is not empty and resets the count. A running
  // rip's tray readings still belong to the rip, not to this count.
  const emptyObservationCount = !observation.isDrivePresent
    ? bay.emptyObservationCount
    : observation.hasMedia
      ? 0
      : bay.emptyObservationCount + 1

  // Confirmed genuinely empty after `settleEmptyObservations`
  // consecutive empty readings, and stays confirmed until the drive
  // drops off the bus — a power cycle re-opens the question, because
  // the disc could have been swapped while the tower was dark. A
  // drive off the bus tells us nothing, so it resets rather than
  // holds this (unlike the re-arm tally): the whole point is that a
  // drive which has just reappeared is NOT yet trusted as empty.
  const hasSettledEmpty = !observation.isDrivePresent
    ? false
    : observation.hasMedia
      ? bay.hasSettledEmpty
      : bay.hasSettledEmpty ||
        emptyObservationCount >=
          WATCHER_TUNING.settleEmptyObservations

  switch (action.action) {
    case "start":
      return {
        ...bay,
        phase: "starting",
        sizeSectors: observation.sizeSectors,
        // A start means a disc nothing has identified yet. The
        // name and path this bay was carrying describe the disc
        // that came BEFORE this one, and leaving them in place
        // would label the new rip with the old rip's folder
        // until identify caught up.
        discName: null,
        discType: null,
        destinationPath: null,
        outcome: null,
        // This process is starting this rip, so whatever the
        // bay was carrying from the last daemon is over.
        isAdopted: false,
        latchedAtMs: null,
        jobUuid: input.jobUuid ?? null,
        startCount: bay.startCount + 1,
        emptyObservationCount: 0,
        // A rip is starting, so the settle question is closed for
        // this disc — the bay will not be re-adopted while it is
        // starting/ripping, and a failure re-arms from scratch.
        hasSettledEmpty: true,
        // A different disc, so whatever the operator said about
        // the last one is spent.
        isLoadedDismissed: false,
        isKeepTryingRequested: false,
        stall: null,
        updatedAtMs: atMs,
      }

    case "rearm":
      return {
        ...createBayState({
          driveId: bay.driveId,
          atMs,
        }),
        // Everything else about this bay described the disc,
        // and the disc has gone. The tray memory did not: it
        // describes the DRAWER, and re-arming is what happens
        // moments after the operator takes out the disc rip-deck
        // just opened the tray for. Dropping it here would reset
        // the ⏏ toggle to "open" at exactly the instant the
        // owner is about to press it to close.
        lastTrayCommand: bay.lastTrayCommand,
        // A re-arm only fires after the tray was confirmed empty,
        // so the drive IS settled empty — the next disc is a fresh
        // insert to rip, not one adopted from a power-on.
        hasSettledEmpty: true,
        // CARRIED across, like `lastTrayCommand` — and for the same
        // shape of reason. A power cycle's spin-up re-arms this bay
        // before its still-loaded disc is readable; without keeping
        // this, the disc that reappears a poll later looks fresh and
        // re-rips. This is the memory that lets the poll loop
        // recognise it coming back (`isFinishedDiscBack`).
        lastFinished: bay.lastFinished,
      }

    case "quarantine": {
      const outcome: BayOutcome = {
        kind: "needs_attention",
        detail: action.reason,
      }
      return {
        ...bay,
        phase: "quarantined",
        outcome,
        latchedAtMs: atMs,
        // A quarantine is the poll loop's own decision and never
        // had a rip, so there is no capture to point a card at.
        jobUuid: null,
        emptyObservationCount,
        hasSettledEmpty,
        // A quarantined disc is terminal too: if a power cycle
        // re-arms this bay before the disc reads, it is re-held
        // (quarantined) from this memory, not blind-ripped.
        lastFinished: {
          driveId: bay.driveId,
          phase: "quarantined",
          sizeSectors: observation.sizeSectors,
          discName: bay.discName,
          discType: bay.discType,
          destinationPath: bay.destinationPath,
          jobUuid: null,
          outcome,
          isLoadedDismissed: false,
          updatedAtMs: atMs,
        },
        // A bay the poll loop has just quarantined has something
        // new to say about its disc, so it earns its place in the
        // reminder again even if the last thing said about it was
        // "taken out".
        isLoadedDismissed: false,
        updatedAtMs: atMs,
      }
    }

    case "hold":
      return {
        ...bay,
        emptyObservationCount,
        hasSettledEmpty,
        updatedAtMs: atMs,
      }
  }
}

/**
 * The ripper child actually started. `starting` -> `ripping`.
 *
 * ⚠️ **This is also the one moment the drawer's position can be
 * known rather than remembered.** A drive cannot read a disc with
 * its drawer out, so a bay that has started ripping is shut - and
 * that is independent of `lastTrayCommand`, which is written only
 * when rip-deck itself moved a tray and is otherwise blind.
 *
 * Without this the normal way to load a disc poisons the memory
 * permanently: press ▲, put the disc in, push the drawer shut by
 * hand. Nothing tells rip-deck the drawer moved, so
 * `lastTrayCommand` reads `open_bay` through the whole rip and
 * after it. `open_trays` folds exactly that field to decide
 * whether every finished bay is already open, so one stale
 * `open_bay` makes the fold say yes, collapses the escalation
 * straight to `"all"`, and opens all nine drawers on the FIRST
 * press instead of the finished one.
 */
export const applyRipStarted = (input: {
  bay: BayState
  atMs: number
}): BayState =>
  input.bay.phase === "starting"
    ? {
        ...input.bay,
        phase: "ripping",
        lastTrayCommand: "close_bay",
        updatedAtMs: input.atMs,
      }
    : input.bay

/**
 * The dispatched task finished. This is where the latch closes.
 *
 * `no_media` is the one outcome that does not latch — the disc
 * left before anything could be done with it, so there is nothing
 * to remember. The start counter survives it deliberately, so a
 * drive that produces `no_media` on every attempt still runs out
 * of attempts instead of retrying forever.
 */
export const applyBayOutcome = (input: {
  bay: BayState
  outcome: BayOutcome
  atMs: number
}): BayState =>
  input.outcome.kind === "no_media"
    ? {
        ...input.bay,
        phase: "idle",
        sizeSectors: null,
        // The disc left, so nothing about it is true of this
        // bay any more — including the name identify may have
        // read off it a moment before it was pulled.
        discName: null,
        discType: null,
        destinationPath: null,
        outcome: input.outcome,
        latchedAtMs: input.atMs,
        jobUuid: null,
        // The disc left before anything could be done with it, so
        // there is nothing left to have been dismissed.
        isLoadedDismissed: false,
        // The rip is over, so nothing is stalling any more.
        stall: null,
        updatedAtMs: input.atMs,
      }
    : {
        ...input.bay,
        phase: "done",
        outcome: input.outcome,
        latchedAtMs: input.atMs,
        // KEPT, where this used to null it. The rip is over but
        // `$RIP_DECK_STATE_DIR/<uuid>.robot.log` is not: it is
        // the capture behind the finished card's log button, and
        // clearing the id here is what left an adopted disc —
        // the case the owner most wants a log for — falling back
        // to a placeholder that names no file. Cleared instead
        // by the disc leaving (`rearm`), which is when the
        // capture stops describing what is in the tray.
        // The bay's own memory of the disc it just finished with,
        // so a tower power-cycle that re-arms this bay before the
        // still-loaded disc is readable can recognise it coming
        // back and hold it, instead of re-ripping a completed
        // backup. Survives the re-arm; the on-disk ledger does not.
        lastFinished: {
          driveId: input.bay.driveId,
          phase: "done",
          sizeSectors: input.bay.sizeSectors,
          discName: input.bay.discName,
          discType: input.bay.discType,
          destinationPath: input.bay.destinationPath,
          jobUuid: input.bay.jobUuid,
          outcome: input.outcome,
          isLoadedDismissed: false,
          updatedAtMs: input.atMs,
        },
        // A freshly finished disc is a fresh chore. Anything the
        // operator said about the bay before this latch was about
        // an earlier disc.
        isLoadedDismissed: false,
        // The rip is over, so nothing is stalling any more.
        stall: null,
        updatedAtMs: input.atMs,
      }

/* ------------------------------------------------------------ *
 * The start pipeline — one bay, one disc, off the poll loop.
 * ------------------------------------------------------------ */

export type WatcherConfig = {
  destinationRoot: string
  /** The same dataset as the ripper sees it, when it differs. */
  innerDestinationRoot?: string
  stateDir: string
  registryPath: string
  makemkv: MakemkvCommand
  cyanrip: CyanripCommand
  ddrescue: DdrescueCommand
  /**
   * How to move a tray. Operator commands only — see `tray.ts`.
   */
  eject: EjectCommand
  isolation: RipIsolation | null
  /** Independent MakeMKV cache per video rip, in MiB. */
  ripCacheMb: number
  /** Raw robot-mode capture, on by default. */
  isEventLogEnabled?: boolean
  /** Continue without a disc name or audio metadata. Opt-in. */
  isUnnamedDiscRippingEnabled?: boolean
}

export const createWatcherConfig = (
  env: Record<string, string | undefined>,
): WatcherConfig => ({
  destinationRoot: env.RIP_DECK_DEST ?? "/media/Disc-Rips",
  innerDestinationRoot: env.RIP_DECK_DEST_INNER,
  stateDir: env.RIP_DECK_STATE_DIR ?? "/var/lib/rip-deck",
  registryPath:
    env.RIP_DECK_DRIVES_CONFIG ?? "config/drives.json",
  makemkv: resolveMakemkvCommand(env.RIP_DECK_MAKEMKVCON),
  cyanrip: resolveCyanripCommand(env.RIP_DECK_CYANRIP),
  ddrescue: resolveDdrescueCommand(env.RIP_DECK_DDRESCUE),
  eject: resolveEjectCommand(env.RIP_DECK_EJECT),
  isolation: resolveRipIsolation(env),
  ripCacheMb: resolveRipCacheMb(env.RIP_DECK_RIP_CACHE_MB),
  isEventLogEnabled: env.RIP_DECK_EVENT_LOG !== "false",
  isUnnamedDiscRippingEnabled:
    env.RIP_DECK_ALLOW_UNNAMED_DISCS === "true",
})

/** One bay's dispatched task, as the pipeline sees it. */
export type BayRipInput = {
  driveId: string
  bay: number | null
  name: string
  /** e.g. "sr3". Ephemeral; re-read every tick. */
  kernelName: string
  /** e.g. "/dev/sr3". Ephemeral; resolved just before the spawn. */
  devPath: string
  jobUuid: string
  /**
   * This drive's measured AccurateRip read offset, in samples,
   * straight off its `config/drives.json` entry — resolved by
   * FIRMWARE SERIAL, never by model, because a cross-flashed
   * drive can report another vendor's model.
   *
   * Null until the drive's offset has been measured. That is a
   * supported state — the CD rip runs
   * with no `-s` flag and says nothing about it.
   */
  readOffsetSamples: number | null
  /**
   * A name the OPERATOR gave, or null to read one off the disc.
   *
   * Non-null only when a `rip_bay` command carried one. It is the
   * daemon-side twin of `rip-deck rip --name`, and it is the whole
   * point of that flag: a disc whose label is unreadable is not
   * unrippable, it just needs a human to say what it is.
   *
   * With headless naming enabled, a missing name becomes an
   * explicit Unknown title containing this job's UUID.
   */
  explicitName?: string | null
  config: WatcherConfig
  signal: AbortSignal
  /**
   * Fires when the daemon stops. A rip that lost its drive is
   * then judged at once rather than when its event closes, so
   * no wait outlives the daemon.
   */
  shutdownSignal?: AbortSignal
  isKeepTryingRequested?: () => boolean
  /**
   * Every liveness reading the ripper's watchdog takes.
   *
   * Both rippers run under `startLivenessWatchdog`, and this is
   * how its "this rip has stopped moving" reaches the bay table
   * and the dashboard while there is still time to press Keep
   * trying.
   */
  onLiveness?: (liveness: Liveness) => void
  /** Progress narration, for the console. */
  note: (message: string) => void
  /** Called the instant a ripper child exists. */
  onRipStarted: () => void
  /**
   * Called once the disc has a name, BEFORE the rip finishes.
   *
   * The title is the one fact a listener actually hears — the
   * house announcement says "{title} finished ripping" — and it
   * is known here minutes before the outcome is. Without this,
   * anything downstream of the outcome would have to
   * reverse-engineer it out of the destination path.
   */
  onIdentified?: (identity: BayDiscIdentity) => void
  /**
   * Called once the rip is published, with where it landed.
   *
   * The destination is decided late and by the ripper — a
   * collision renames it — so it is reported the instant it is
   * a fact rather than derived by anything downstream. It
   * already travels inside the completion sentence for a human
   * to read; this is the same path as a FIELD, so the dashboard
   * never has to parse the sentence to find it.
   */
  onDestination?: (destinationPath: string) => void
  onProgress?: (progress: JobProgress) => void
}

/** What the disc in a bay turned out to be. */
export type BayDiscIdentity = {
  title: string
  discType: DiscType
}

/** Why a flagged disc is flagged, in the owner's words. */
export const describeAttentionReason = (
  reason: DiscAttentionReason,
): string => {
  switch (reason) {
    case "audio_cd_unconfirmed":
      return (
        "CD-sized, but udev's database was unreadable, so " +
        "nothing can say whether this is an audio CD or a " +
        "data CD-ROM. Those take different rippers and " +
        "capacity alone cannot choose. Type its name on this " +
        "card and press Rip."
      )
    case "blank_media":
      return "Blank recordable media. Nothing to rip."
    case "conflicting_evidence":
      return (
        "udev and sysfs disagree about what is in this " +
        "drive, so typing it would be a guess."
      )
    case "unrecognised_media":
      return "Optical media of a kind we have no ripper for."
  }
}

/**
 * Everything that happens between "a disc appeared" and "there is
 * a finished rip", for one bay.
 *
 * This is `runRip` in `cli.ts` with the console taken out and the
 * disc-type fork put in — same order, same refusals, same
 * fail-closed behaviour. Where the two differ, `cli.ts` is the
 * reference: it is the sequence that has ripped two real discs.
 *
 * Returns an outcome; never throws. A rejection here would land in
 * a timer callback and could take the whole daemon down with it,
 * so `startWatcher` also catches — this is belt and braces on the
 * one path where a bug costs all nine bays rather than one.
 */
export const runBayRip = async (
  input: BayRipInput,
): Promise<BayOutcome> => {
  // --- Three-layer settle. ---------------------------------
  input.note("waiting for the disc to settle…")

  const settled = await waitForSettledMedia({
    kernelName: input.kernelName,
  })

  if (settled.kind === "no_media") {
    return {
      kind: "no_media",
      detail: "the disc was gone before it settled",
    }
  }

  if (settled.kind === "timed_out") {
    // NEVER eject. The eject loop is what caused the flap-storm
    // that killed valid rips in other bays (B3/E8).
    return {
      kind: "needs_attention",
      detail:
        "the disc never settled — its reported size kept " +
        "changing. It is still in the drive; nothing was " +
        "ejected.",
    }
  }

  // --- Route by disc type, and refuse rather than guess. ----
  const typed = await detectDiscType({
    kernelName: input.kernelName,
  })

  if (typed.kind === "no_media") {
    return {
      kind: "no_media",
      detail: "the disc was gone before it could be typed",
    }
  }

  if (typed.kind === "needs_attention") {
    return {
      kind: "needs_attention",
      detail: describeAttentionReason(typed.reason),
    }
  }

  input.note(
    `${typed.discType}, ` +
      `${formatBytes(typed.capacityBytes)} — ` +
      `${typed.ripper}`,
  )

  if (typed.hasDataTracks && typed.ripper === "cyanrip") {
    // ⚠️ The mixed-mode gap, stated rather than hidden. A disc
    // carrying BOTH audio tracks and a data session goes to
    // cyanrip whole, so the data half is not imaged even now
    // that a data ripper exists. Ripping one disc with two
    // tools in sequence is a change this one deliberately did
    // not make; naming it is how it stays visible.
    input.note(
      "this disc also carries a data session; cyanrip rips " +
        "the audio tracks and leaves that behind. Imaging the " +
        "data half of a mixed disc is not built.",
    )
  }

  switch (typed.ripper) {
    case "cyanrip":
      return await ripAudioCd({
        input,
        capacityBytes: typed.capacityBytes,
      })

    case "ddrescue":
      return await ripDataDisc({
        input,
        capacityBytes: typed.capacityBytes,
        volumeLabel: typed.volumeLabel,
      })

    case "makemkv":
      return await ripWithMakemkv({
        input,
        discType: typed.discType,
        capacityBytes: typed.capacityBytes,
        volumeLabel: typed.volumeLabel,
      })
  }
}

/**
 * The proven path: `makemkvcon backup --decrypt`.
 *
 * Two real Blu-rays have gone through this, byte-identical, via
 * `rip-deck rip`. The only thing auto-rip changes is who typed the
 * command.
 */
const ripWithMakemkv = async (context: {
  input: BayRipInput
  discType: DiscType
  capacityBytes: number
  /**
   * The disc's volume label as udev already recorded it, or null
   * when udev had none. See `readVolumeLabel`.
   */
  volumeLabel: string | null
}): Promise<BayOutcome> => {
  const { input } = context
  const { config } = input

  // --- Identify, fail closed. ------------------------------
  // …unless an operator already said what this disc is, which is
  // the one case identify has nothing to add: he is looking at the
  // sleeve. Exactly what `cli.ts` does for `--name` (~L427), and
  // deliberately the same shape, because the whole argument for
  // `runBayRip` is that it IS `rip-deck rip` with the console taken
  // out — same order, same refusals. Skipping the read is not just
  // a saving: on a disc identify could not name, running it again
  // would return the same nothing and hold the bay a second time.
  //
  // …and unless udev ALREADY read the label off this disc, which
  // is the common case and costs nothing. `detectDiscType` read
  // the record a moment ago to route the disc; the name was in
  // the same file. Going to `makemkvcon` for a string we are
  // already holding is what once made every loaded DVD ask the
  // owner to type a title: `info` ignores `--noscan`, walked the
  // bus, and outran its timeout because drives on that bus were
  // wedged.
  //
  // Order is deliberate — operator, then disc, then makemkvcon:
  // the operator is looking at the sleeve, udev is quoting the
  // disc itself, and `makemkvcon` is the one that can hang.
  const nameSource = chooseDiscNameSource({
    explicitName: input.explicitName ?? null,
    volumeLabel: context.volumeLabel,
  })

  if (nameSource.kind === "volume_label") {
    // Said out loud. "Where did that folder name come from" is
    // the first question a wrong one raises, and the answer is
    // different for each of the three sources.
    input.note(
      `named "${nameSource.discName}" from the disc's own ` +
        "volume label — no drive read needed",
    )
  }

  const identified =
    nameSource.kind === "identify"
      ? await identifyDisc({
          devPath: input.devPath,
          makemkv: config.makemkv,
        })
      : {
          discName: nameSource.discName,
          spawnFailure: null,
        }

  if (identified.spawnFailure !== null) {
    // NOT a disc fault, and saying so matters: this disc was
    // never read. Reporting it as "nameless" sent a reader to the
    // tower to inspect a disc whose label was fine, while the
    // real fault was a PATH that had lost /opt/makemkv/bin.
    return {
      kind: "needs_attention",
      detail:
        "could not run makemkvcon to identify this disc — " +
        `${identified.spawnFailure}. The disc was never read, ` +
        "so this is a rip-deck/deployment fault, not a disc " +
        "fault; `--name` will not help.",
    }
  }

  if (
    identified.discName === null &&
    config.isUnnamedDiscRippingEnabled
  ) {
    identified.discName = unknownDiscName(input.jobUuid)
    input.note(
      `No disc name found; using "${identified.discName}".`,
    )
  }

  if (identified.discName === null) {
    // Requirement B3, and it is not softened by the rip being
    // automatic: an invented name buries the one fact that makes
    // the disc findable again.
    //
    // What CHANGED is the instruction. This used to end *"rip it by
    // hand with `rip-deck rip --bay N --name "…"`"* — a CLI
    // command printed on a dashboard that cannot run one, next to
    // an eject button that does not un-hold on this hardware. The
    // operator's own words: "I don't have a way to do anything
    // actionable other than eject. Horrible user experience." The
    // `rip_bay` command is the way, so the text names the button
    // instead of a shell.
    return {
      kind: "needs_attention",
      detail:
        "could not read a name off this disc. Refusing to " +
        "invent one — it stays in the drive. Type its name on " +
        "this card and press Rip.",
    }
  }

  const folderName = buildFolderName({
    title: identified.discName,
    year: null,
    discType: context.discType,
    // Always a backup: A2 forbids transcoding, so every video
    // rip rip-deck performs is a whole disc structure that still
    // needs its real titles pulled out by hand.
    isDiscBackup: true,
  })

  input.note(`identified as "${folderName}"`)

  input.onIdentified?.({
    // The disc's own name, not the folder name: the folder
    // carries a `[BACKUP]` marker and a type suffix that nobody
    // wants read out loud.
    title: identified.discName,
    discType: context.discType,
  })

  // --- Resolve the disc index. -----------------------------
  // Under isolation this is a constant and NO bus scan happens,
  // which is the half of the isolation win that `cli.ts` had to
  // fix separately. It matters far more here: nine auto-started
  // rips each pre-scanning the bus is the 81-probe contention the
  // isolation decision exists to prevent, and it would happen
  // every time the owner loaded the tower.
  const discIndex =
    config.isolation === null
      ? (
          await enumerateDrives({ makemkv: config.makemkv })
        ).indexByDevPath.get(input.devPath)
      : ISOLATED_DISC_INDEX

  if (discIndex === undefined) {
    return {
      kind: "needs_attention",
      detail:
        `MakeMKV does not list ${input.devPath}. The drive ` +
        "is present and not usable, so the disc stays put.",
    }
  }

  const eventLogPath = `${config.stateDir}/${input.jobUuid}.robot.log`
  const eventLog =
    config.isEventLogEnabled === false
      ? createNullEventLog()
      : await createEventLog({ path: eventLogPath }).catch(
          () => createNullEventLog(),
        )

  input.onRipStarted()
  input.note(`ripping -> ${folderName}`)

  const result = await runRipJob(
    {
      driveId: input.driveId,
      devPath: input.devPath,
      discIndex,
      jobUuid: input.jobUuid,
      discBytes: context.capacityBytes,
      destinationRoot: config.destinationRoot,
      innerDestinationRoot: config.innerDestinationRoot,
      folderName,
      stateDir: config.stateDir,
      makemkv: config.makemkv,
      isolation: config.isolation,
      cacheMb: config.ripCacheMb,
      eventLog,
      signal: input.signal,
      shutdownSignal: input.shutdownSignal,
      isKeepTryingRequested: input.isKeepTryingRequested,
    },
    {
      onProgress: input.onProgress,
      onLiveness: input.onLiveness,
    },
  )

  if (result.isSuccessful) {
    const destinationPath =
      result.destinationPath ?? config.destinationRoot

    input.onDestination?.(destinationPath)
  }

  return describeRipOutcome({
    result,
    destinationPath:
      result.destinationPath ?? config.destinationRoot,
  })
}

/**
 * Appended when a termination or a prompt won the reason of a
 * rip whose key had also expired, so the card never advises a
 * new rip that cannot work. No final period, like the sentence
 * below.
 */
export const KEY_EXPIRED_SENTENCE =
  "MakeMKV also reported an expired or invalid key. Every rip " +
  "will fail until the key is refreshed"

/**
 * The outcome sentence of a rip whose drive left the USB bus.
 *
 * The same three facts as the `drive_disappeared` verdict: what
 * happened, that the disc is not at fault, and the way back. No
 * final period, like every other outcome sentence, because the
 * partial-output sentence may follow it.
 */
export const DRIVE_DISAPPEARED_SENTENCE =
  "The drive left the USB bus during the rip, so the rip " +
  `stopped. The disc is not at fault. ${RESET_BAY_INSTRUCTION}`

/**
 * The same sentence when MakeMKV's key had also expired. The
 * drive loss is still a fact worth saying, but a new rip fails
 * until the key is refreshed, so the way back is the key first.
 */
export const DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE =
  "The drive left the USB bus during the rip, so the rip " +
  `stopped. The disc is not at fault. ${KEY_FIRST_RESET_INSTRUCTION}`

/**
 * The outcome sentence of a rip MakeMKV could not decrypt
 * (`MSG:3303`). The same facts as the `volume_key_unknown`
 * verdict, and no key source: the owner's runbook names that.
 * No final period, like every other outcome sentence.
 */
export const VOLUME_KEY_UNKNOWN_SENTENCE =
  describeVolumeKeyUnknown({
    isDriveLost: false,
    isKeyExpired: false,
  })

/**
 * Said when MakeMKV's key expired and it had no decryption key
 * for the disc either. No final period.
 */
export const VOLUME_KEY_UNKNOWN_TOO_SENTENCE =
  "MakeMKV also does not have this disc's decryption key"

/**
 * The outcome sentence of a rip whose reason is MakeMKV's
 * expired key, so the card says what to do when the publish gate
 * hides the `key_expired` verdict. No final period.
 */
export const KEY_EXPIRED_REASON_SENTENCE =
  "MakeMKV reported an expired or invalid key, so every rip " +
  "fails until it is refreshed. The disc is not at fault. " +
  KEY_FIRST_RESET_INSTRUCTION

/**
 * The rip's own result, as the bay latches it.
 *
 * Extracted from `runBayRip` and exported so it can be
 * EXECUTED. `runBayRip` sits behind `waitForSettledMedia`,
 * `detectDiscType` and a `makemkvcon` spawn, so no test reaches
 * it — which is how the failure sentence came to be composed
 * from three inputs with nothing asserting what it says. That
 * sentence is what the owner reads on a phone at the rack, and
 * it once read `empty_output` about a rip that had produced a
 * complete ISO.
 *
 * The three outcomes it can produce are the three states:
 * `completed`, `completed_with_warnings`, `failed`
 * ([decision](../../../../docs/decisions/2026-08-27-a-read-error-on-a-verified-backup-is-a-warning-not-a-failure.md)).
 */
export const describeRipOutcome = (input: {
  result: RipJobResult
  /** Where it landed. Only read on the success path. */
  destinationPath: string
}): BayOutcome => {
  const { result } = input

  const warnings = result.warnings.map(
    (warning) => warning.message,
  )

  // `kernelIoErrorCount` is deliberately COPY-PHASE only. The
  // whole-job count remains in the feature vector, where startup
  // probe-command increments can be inspected without being
  // presented as disc read errors. A copy-phase increment is a
  // real warning even when MakeMKV did not emit MSG:2003.
  if (
    result.isSuccessful &&
    result.kernelIoErrorCount > 0
  ) {
    warnings.push(
      `The kernel recorded ${String(result.kernelIoErrorCount)} ` +
        `I/O error${result.kernelIoErrorCount === 1 ? "" : "s"} ` +
        "while disc data was being copied.",
    )
  }

  // A lost drive is the exception. The kernel logs I/O errors
  // while it tears the device down, and those are not the disc
  // refusing a sector, so the bay shows only the read errors
  // MakeMKV attributed to the disc. The kernel count stays in the
  // feature vector as a diagnostic.
  //
  // `hasDriveDisappeared` rather than the reason: the stall
  // watchdog or a prompt can win the reason for a rip whose drive
  // had already gone, and the teardown errors are just as
  // unrelated to the disc then.
  const hasDriveDisappeared =
    result.hasDriveDisappeared ||
    result.failureReason === "drive_disappeared"

  // The observed key state, not only the reason: a termination
  // or a prompt can win the reason on a rip whose key had also
  // expired, and the health engine reads the same fact.
  const hasKeyExpired =
    result.hasKeyExpired ||
    result.failureReason === "key_expired"

  // MakeMKV has one key. A peer in this rip's disconnect event
  // that reported it expired blocks this bay too.
  const isKeyFirst =
    hasKeyExpired || result.hasPeerKeyExpired === true

  // Always said, whatever won the reason. With an expired key
  // the way back is the key first: every rip fails until it is
  // refreshed, so "rip it again" alone would be wrong advice.
  const driveLossSentence = isKeyFirst
    ? DRIVE_DISAPPEARED_KEY_FIRST_SENTENCE
    : DRIVE_DISAPPEARED_SENTENCE

  // A disc MakeMKV could not decrypt leaves kernel I/O errors
  // from its attempts to read the encrypted data. They are not
  // the disc refusing a sector either.
  const hasVolumeKeyUnknown =
    result.hasVolumeKeyUnknown ||
    result.failureReason === "volume_key_unknown"

  // Said with the lost drive when that happened too, so the card
  // never drops it, and with the key first after a peer's expired
  // key. This rip's own expired key wins the reason instead; see
  // `withKeyDatabaseStep`.
  const keyUnknownSentence = describeVolumeKeyUnknown({
    isDriveLost: hasDriveDisappeared,
    isKeyExpired: isKeyFirst,
  })

  const readErrorCount =
    hasDriveDisappeared || hasVolumeKeyUnknown
      ? result.readErrorCount
      : Math.max(
          result.readErrorCount,
          result.kernelIoErrorCount,
        )

  if (result.isSuccessful) {
    return {
      // The rip landed either way. A warning changes the badge
      // and adds a sentence; it never turns a finished backup
      // into a bay the owner has to rescue.
      kind:
        warnings.length === 0
          ? "completed"
          : "completed_with_warnings",
      detail:
        input.destinationPath +
        // A collision never clobbers: the new rip lands beside the
        // old one under a marked name and a human picks. Saying so
        // on the success line is the only place it gets said.
        (result.hasCollision
          ? " (landed beside an existing folder of the same " +
            "name — decide which copy to keep)"
          : "") +
        // Appended rather than replacing the path: the path is
        // what the owner goes and looks at, and the warning is
        // why he should look at it.
        (warnings.length === 0
          ? ""
          : ` — ${warnings.join(" ")}`),
      warnings,
      readErrorCount,
    }
  }

  // MakeMKV's key expired, and it had no decryption key for the
  // disc either. The expired key wins the reason, and the way
  // back is one ordered sequence, so the card never skips the
  // key database.
  const bothKeysInstruction =
    `${VOLUME_KEY_UNKNOWN_TOO_SENTENCE}. ` +
    KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION +
    (hasDriveDisappeared ? " when the drive is back" : "")
  // Appended only after a timeout or prompt won the reason with
  // no lost drive, whose line does not yet clear the disc.
  const withKeyDatabaseStep = (text: string): string =>
    !(hasKeyExpired && hasVolumeKeyUnknown)
      ? text
      : text.includes(KEY_FIRST_RESET_INSTRUCTION)
        ? text.replace(
            KEY_FIRST_RESET_INSTRUCTION,
            bothKeysInstruction,
          )
        : `${text}. The disc is not at fault. ${bothKeysInstruction}`

  // Exit code 0 with a failure reason is the whole point of this
  // project, so it is stated rather than flattened into "failed".
  return {
    kind: "failed",
    failureReason: result.failureReason ?? "unknown",
    detail:
      // The bay card falls back to this sentence when no health
      // verdict is shown (the gate is shut, or no verdict file
      // was written), so a lost drive is explained here in the
      // words the verdict uses, not as a reason code and an
      // exit-code note about a silent success.
      withKeyDatabaseStep(
        result.failureReason === "drive_disappeared"
          ? driveLossSentence
          : result.failureReason === "volume_key_unknown"
            ? keyUnknownSentence
            : // With a lost drive too, the line below says both.
              result.failureReason === "key_expired" &&
                !hasDriveDisappeared
              ? KEY_EXPIRED_REASON_SENTENCE
              : `${result.failureReason}` +
                (result.exitCode === 0
                  ? " (makemkvcon exited 0 — the silent-success case " +
                    "ARM reports as a completed rip)"
                  : ` (exit ${String(result.exitCode)})`) +
                // Another reason won. One more sentence, ranked as the
                // reason ranks them: MakeMKV's expired key, then a disc
                // it could not decrypt, then the lost drive. A lost
                // drive is said with an expired key too, its way back
                // the key first.
                (hasDriveDisappeared &&
                (hasKeyExpired || !hasVolumeKeyUnknown)
                  ? `. ${driveLossSentence}`
                  : result.failureReason !==
                        "key_expired" && hasKeyExpired
                    ? `. ${KEY_EXPIRED_SENTENCE}`
                    : hasVolumeKeyUnknown && !hasKeyExpired
                      ? `. ${keyUnknownSentence}`
                      : ""),
      ) +
      // What the structural check actually saw. `empty_output`
      // alone is the same word for "the destination is not
      // there", "this is a file with no ISO9660 signature" and
      // "only half a disc landed", and the owner reads this
      // sentence on a phone.
      (result.verificationFailure === null
        ? ""
        : ` — ${result.verificationFailure}`) +
      // `runRipJob` looked before it reported this path, so the
      // claim is true as it is written (`partialOutput.ts`).
      (result.incompletePath === null
        ? ""
        : `. ${keptPartialOutputSentence(result.incompletePath)}`),
    // Read errors on a rip that failed anyway still explain it,
    // so they travel with the failure rather than being dropped
    // for not being a warning-shaped outcome.
    warnings,
    readErrorCount,
    ...(hasVolumeKeyUnknown ? { hasVolumeKeyUnknown } : {}),
  }
}

/**
 * One bay's cyanrip invocation, offset and all.
 *
 * A named, exported function rather than an inline call inside
 * `ripAudioCd`, for one reason: `ripAudioCd` cannot be reached
 * from a test. It sits behind `waitForSettledMedia` and
 * `detectDiscType`, both of which read `/sys/block/srN`
 * directly, so nothing without the real tower gets past them.
 * This repo has already shipped five functions that were
 * written, unit-tested and called by NOTHING, so the one link
 * that carries a drive's read offset out of the registry and
 * into the argv is an expression a test can execute rather than
 * a line only a code reader can check.
 *
 * `BayRipInput` is passed whole on purpose — the point is that
 * the offset is not re-derived here. Whatever the watcher put
 * on the bay is what cyanrip is told.
 */
export const buildBayCyanripInvocation = (input: {
  cyanrip: CyanripCommand
  incompletePath: string
  rip: BayRipInput
  fallbackName?: string
}): CyanripInvocation =>
  buildCyanripInvocation({
    cyanrip: input.cyanrip,
    incompletePath: input.incompletePath,
    rip: {
      devPath: input.rip.devPath,
      driveOffsetSamples: input.rip.readOffsetSamples,
      isMetadataLookupEnabled: !(
        input.fallbackName ?? input.rip.explicitName
      ),
      albumName:
        input.fallbackName ??
        input.rip.explicitName ??
        undefined,
    },
  })

/**
 * The audio-CD path: cyanrip to FLAC.
 *
 * Metadata lookup is attempted first. In headless mode only a
 * missing-metadata refusal is retried offline with a unique name.
 * Read errors and all other failures remain failures.
 *
 * ## Supervision lives in `runCyanripJob`
 *
 * Each cyanrip run goes through `runCyanripJob` (`cyanripJob.ts`),
 * which parses cyanrip's status line into progress, writes the
 * heartbeat, and runs the same liveness watchdog as the MakeMKV
 * path. A stalled drive is abandoned as `stall_timeout` and is
 * never retried offline. What it still does not do is health
 * sampling: the health engine's features are MakeMKV's.
 *
 * ## The output layout differs from backup mode, and it matters
 *
 * `makemkvcon backup` writes the disc structure directly into the
 * directory it is handed, so `finaliseDestination` can rename that
 * directory into place. cyanrip creates an album directory
 * *inside* its working directory, so the same rename would produce
 * `Album/Album [flac]/01 - …` — one level too deep. The album
 * directory is therefore resolved afterwards and moved on its own.
 */
export const unknownDiscName = (jobUuid: string): string =>
  `Unknown ${jobUuid}`

export const ripAudioCd = async (context: {
  input: BayRipInput
  capacityBytes: number
  /** Tests only. See `startLivenessWatchdog`. */
  watchdog?: Parameters<typeof runCyanripJob>[0]["watchdog"]
}): Promise<BayOutcome> => {
  const { input } = context
  const { config } = input

  const space = await checkFreeSpace({
    rootPath: config.destinationRoot,
    discBytes: context.capacityBytes,
  })

  if (!space.hasEnoughSpace) {
    return {
      kind: "failed",
      detail: "not enough free space; refusing to start",
    }
  }

  // Straight onto the destination dataset, exactly as A6/A7 ask
  // and for the same reason: a killed rip must leave its partial
  // output where the operator can see it (D4), which staging in a
  // container's overlay would not.
  const incompletePath = join(
    config.destinationRoot,
    incompleteDirName(input.jobUuid),
  )

  await mkdir(incompletePath, { recursive: true })

  const invocation = buildBayCyanripInvocation({
    cyanrip: config.cyanrip,
    incompletePath,
    rip: input,
  })

  input.onRipStarted()
  input.note("ripping audio with cyanrip")

  const log =
    config.isEventLogEnabled === false
      ? createNullEventLog()
      : await createEventLog({
          path: join(
            config.stateDir,
            `${input.jobUuid}.robot.log`,
          ),
        })
  let result: CyanripProcessResult
  try {
    const supervision = {
      cyanrip: config.cyanrip,
      devPath: input.devPath,
      jobUuid: input.jobUuid,
      stateDir: config.stateDir,
      signal: input.signal,
      log,
      isKeepTryingRequested: input.isKeepTryingRequested,
      onLiveness: input.onLiveness,
      onProgress: input.onProgress,
      watchdog: context.watchdog,
    }
    result = await runCyanripJob({
      ...supervision,
      invocation,
    })
    if (
      shouldRetryAudioWithoutMetadata({
        ...result,
        isEnabled:
          config.isUnnamedDiscRippingEnabled === true,
        // A run the watchdog or the operator stopped is never
        // retried, whatever its output says.
        isAborted:
          input.signal.aborted ||
          result.termination !== "exited",
      })
    ) {
      const title = unknownDiscName(input.jobUuid)
      input.note(
        `No audio metadata found; ripping as "${title}".`,
      )
      input.onIdentified?.({ title, discType: "cd" })
      result = await runCyanripJob({
        ...supervision,
        invocation: buildBayCyanripInvocation({
          cyanrip: config.cyanrip,
          incompletePath,
          rip: input,
          fallbackName: title,
        }),
      })
    }
  } finally {
    await log.close()
  }
  if (result.termination === "stall_timeout") {
    return {
      kind: "failed",
      failureReason: "stall_timeout",
      detail:
        "cyanrip stopped making progress and was abandoned" +
        (result.stallReason === null
          ? ""
          : `: ${result.stallReason}`) +
        // Looked for, not assumed. This folder was created
        // above, and it can still be gone by now.
        (await partialOutputClause(incompletePath)),
    }
  }

  const exitCode = result.exitCode

  if (exitCode !== 0) {
    return {
      kind: "failed",
      detail:
        `cyanrip exited ${String(exitCode)}: ${result.outputTail.trim().slice(-2048)}` +
        (await partialOutputClause(incompletePath)),
    }
  }

  const entries = await readdir(incompletePath, {
    withFileTypes: true,
  }).catch(() => [])

  const albumDirName = resolveCyanripAlbumDir(
    entries.map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
    })),
  )

  if (albumDirName === null) {
    // Zero directories means cyanrip wrote no album at all — the
    // audio-path twin of the `backup` silent-success trap, and
    // exit 0 does not excuse it (D1). More than one means a
    // multi-disc set or leftovers, and picking one would file half
    // an album under the other half's name.
    return {
      kind: "failed",
      detail:
        "cyanrip exited 0 but did not leave exactly one album " +
        `directory in ${incompletePath}, so there is nothing ` +
        "safe to publish. The output is KEPT.",
    }
  }

  // Late, and unavoidably so: cyanrip decides the album name from
  // the metadata it looked up, and there is nothing to report
  // until it has written the directory.
  input.onIdentified?.({
    title: albumDirName,
    discType: "cd",
  })

  return await publishAlbum({
    incompletePath,
    albumDirName,
    destinationRoot: config.destinationRoot,
    jobUuid: input.jobUuid,
    onDestination: input.onDestination,
  })
}

export const shouldRetryAudioWithoutMetadata = (
  input: Pick<
    CyanripProcessResult,
    "exitCode" | "outputTail"
  > & {
    isEnabled: boolean
    isAborted: boolean
  },
): boolean =>
  input.isEnabled &&
  !input.isAborted &&
  input.exitCode === 1 &&
  [
    "Unable to find release info for this CD, and metadata hasn't been manually added!",
    "MusicBrainz lookup failed, but DiscID has a matching stub",
    "Could not connect to MusicBrainz.",
    "MusicBrainz query failed:",
    "Please specify which release to use by adding the -R argument with an index or ID.",
  ].some((message) => input.outputTail.includes(message))

/**
 * Move a finished album out of the incomplete directory.
 *
 * Same two refusals as `finaliseDestination`, for the same
 * reasons: an existing folder is never clobbered, and the rip log
 * cyanrip writes beside the album is carried along rather than
 * stranded in a dot-directory nobody looks in — it is the file
 * that records the AccurateRip and CRC32 results.
 */
const publishAlbum = async (input: {
  incompletePath: string
  albumDirName: string
  destinationRoot: string
  jobUuid: string
  onDestination?: (destinationPath: string) => void
}): Promise<BayOutcome> => {
  const intendedPath = join(
    input.destinationRoot,
    input.albumDirName,
  )

  const albumPath = join(
    input.incompletePath,
    input.albumDirName,
  )

  const ownership = createOutputOwnership()

  // Before the move, so the library never contains — even for an
  // instant — a folder a scanner can see but not read (§2.7).
  // Reported rather than thrown: the bytes are good, and refusing
  // to publish them over a metadata problem strands them.
  const ownershipError =
    ownership === null
      ? null
      : await applyOutputOwnership({
          path: albumPath,
          ownership,
        }).then(
          () => null,
          (error: unknown) =>
            error instanceof Error
              ? error.message
              : String(error),
        )

  // Claimed, not checked: two bays finishing the same album at
  // once must not both decide the name is free. See
  // `renameWithoutReplacing`.
  const landing = await renameIntoFreeName({
    source: albumPath,
    candidates: [
      intendedPath,
      `${intendedPath} ` +
        `(rip-deck-duplicate-${input.jobUuid.slice(0, 8)})`,
    ],
  })
  const finalPath = landing.path
  const hasCollision = landing.candidateIndex > 0

  // The rip log lives beside the album, not inside it. Carry it
  // over, then take the empty directory away — `rmdir` and not
  // `rm -r`, so anything unexpected left behind survives instead
  // of being deleted by a cleanup step.
  const leftovers = await readdir(
    input.incompletePath,
  ).catch(() => [])

  for (const name of leftovers) {
    await rename(
      join(input.incompletePath, name),
      join(finalPath, name),
    ).catch(() => {})
  }

  await rmdir(input.incompletePath).catch(() => {})

  // After the move, not before: until the rename lands there is
  // nothing at this path, and a bay claiming a destination that
  // does not exist yet is the same class of lie as claiming a
  // rip finished.
  input.onDestination?.(finalPath)

  return {
    kind: "completed",
    detail:
      finalPath +
      (hasCollision
        ? " (landed beside an existing folder of the same " +
          "name — decide which copy to keep)"
        : "") +
      (ownershipError === null
        ? ""
        : ` — WRONG OWNER: ${ownershipError}. The configured media server cannot ` +
          `read it until you chown it.`),
  }
}

/**
 * The data-disc path: ddrescue to a raw image (requirement A4).
 *
 * ⚠️ **Nothing here has ever met a disc.** Same standing as the
 * cyanrip path on the day it was written, and the same warning
 * applies: the first real data CD should be expected to correct
 * some of it. What it does have is a binary whose every flag was
 * read out of `ddrescue --help` rather than out of a web page —
 * see `ddrescueCommand.ts`.
 *
 * ## Three things it does differently from the other two paths
 *
 *  1. **The exit code does not decide the outcome.**
 *     `verifyDiscImage` does, from ddrescue's mapfile. A
 *     non-zero exit on a complete image is a warning — it is
 *     what the `--timeout` guard produces after the last
 *     handful of sectors were already recovered — and a ZERO
 *     exit proves nothing at all, which is the assumption this
 *     repository exists because of.
 *  2. **There is no identify step.** `makemkvcon` cannot read a
 *     data disc, so the two name sources are the operator and
 *     udev's volume label. Headless mode supplies a unique
 *     Unknown title when both are absent; otherwise it holds.
 *  3. **It publishes a DIRECTORY holding two files.** The image
 *     is worth little without the mapfile that says which
 *     sectors are in it, so they travel together —
 *     `finaliseDestination` moves the whole incomplete
 *     directory, which also gets the collision, ownership and
 *     EXDEV rules for free.
 */
export const ripDataDisc = async (context: {
  input: BayRipInput
  capacityBytes: number
  /** The disc's volume label as udev recorded it, or null. */
  volumeLabel: string | null
}): Promise<BayOutcome> => {
  const { input } = context
  const { config } = input

  const space = await checkFreeSpace({
    rootPath: config.destinationRoot,
    discBytes: context.capacityBytes,
  })

  if (!space.hasEnoughSpace) {
    return {
      kind: "failed",
      detail: "not enough free space; refusing to start",
    }
  }

  const nameSource = chooseDiscNameSource({
    explicitName: input.explicitName ?? null,
    volumeLabel: context.volumeLabel,
  })

  if (
    nameSource.kind === "identify" &&
    !config.isUnnamedDiscRippingEnabled
  ) {
    // Preserve the original naming requirement unless opted in.
    return {
      kind: "needs_attention",
      detail:
        "this data disc carries no volume label, and nothing " +
        "can read a name off it — makemkvcon does not handle " +
        "data discs. Common on a sampler or console disc, " +
        "which has no ISO 9660 filesystem to hold a label. " +
        "Type its name on this card and press Rip.",
    }
  }

  const title =
    nameSource.kind === "identify"
      ? unknownDiscName(input.jobUuid)
      : nameSource.discName

  if (nameSource.kind === "volume_label") {
    input.note(
      `named "${title}" from the disc's own volume label — ` +
        "no drive read needed",
    )
  }

  const folderName = buildDataImageFolderName({ title })

  input.note(`identified as "${folderName}"`)
  input.onIdentified?.({ title, discType: "cd_rom" })

  const prepared = prepareDestination({
    rootPath: config.destinationRoot,
    folderName,
    jobUuid: input.jobUuid,
  })

  // ⚠️ CREATED here, unlike the makemkv path. `makemkvcon`
  // refuses a destination that already exists (MSG:5068) and
  // creates its own; ddrescue does the opposite and will not
  // create a directory for its output file. The two disagree on
  // purpose — do not "consolidate" them.
  await mkdir(prepared.incompletePath, { recursive: true })

  const { imagePath, mapfilePath } = buildDataImagePaths({
    incompletePath: prepared.incompletePath,
    title,
  })

  const invocation = buildDdrescueInvocation({
    ddrescue: config.ddrescue,
    rip: {
      devPath: input.devPath,
      imagePath,
      mapfilePath,
    },
  })

  input.onRipStarted()
  input.note(
    "imaging with ddrescue (never verified on this rig)",
  )

  const stopProgress = startImageProgress({
    imagePath,
    discBytes: context.capacityBytes,
    onProgress: input.onProgress,
  })

  const spawned = await spawnDdrescue({
    invocation,
    ddrescue: config.ddrescue,
    devPath: input.devPath,
    signal: input.signal,
  }).finally(stopProgress)

  const verification = await verifyDiscImage({
    imagePath,
    mapfilePath,
    discBytes: context.capacityBytes,
  })

  const warnings = [...verification.warnings]

  if (spawned.exitCode !== 0) {
    warnings.push(
      `ddrescue exited ${String(spawned.exitCode)}` +
        (spawned.stderrTail === ""
          ? "."
          : `: ${spawned.stderrTail}`),
    )
  }

  if (!verification.isVerified) {
    return {
      kind: "failed",
      // The two ways this fails are genuinely different faults
      // and the card should not flatten them: sectors the drive
      // could not read is a DISC problem, and an image or
      // mapfile that never appeared is a deployment one.
      failureReason:
        verification.unrecoveredBytes !== null &&
        verification.unrecoveredBytes > 0
          ? "read_errors"
          : "empty_output",
      detail:
        verification.reason +
        (await partialOutputClause(
          prepared.incompletePath,
        )),
      warnings,
      // Every unrecovered sector is a read error, and reporting
      // zero here on a disc the drive could not read would put
      // a clean number beside a failure sentence.
      readErrorCount: countUnrecoveredSectors(
        verification.unrecoveredBytes,
      ),
    }
  }

  const finalised = await finaliseDestination(prepared)

  input.onDestination?.(finalised.path)

  return {
    kind:
      warnings.length === 0
        ? "completed"
        : "completed_with_warnings",
    detail:
      `${finalised.path} — ${verification.reason}` +
      (finalised.hasCollision
        ? " (landed beside an existing folder of the same " +
          "name — decide which copy to keep)"
        : "") +
      (finalised.ownershipError === null
        ? ""
        : ` — ${finalised.ownershipError}`),
    warnings,
    readErrorCount: countUnrecoveredSectors(
      verification.unrecoveredBytes,
    ),
  }
}

/** Unrecovered bytes as the sector count a person acts on. */
const countUnrecoveredSectors = (
  unrecoveredBytes: number | null,
): number =>
  unrecoveredBytes === null || unrecoveredBytes <= 0
    ? 0
    : Math.ceil(unrecoveredBytes / DATA_DISC_SECTOR_BYTES)

/** How often the image is measured while ddrescue runs. */
const IMAGE_PROGRESS_INTERVAL_MS = 2_000

/**
 * Report progress by MEASURING THE IMAGE, not by parsing output.
 *
 * ddrescue's status display is a redrawn block of text meant for
 * a person watching a terminal — rates with unit suffixes, a
 * moving cursor, fields that differ between versions. The length
 * of the output file is a fact the kernel reports, costs one
 * `stat`, and cannot be mis-parsed.
 *
 * ⚠️ **It stops climbing before the rip is finished, and that is
 * correct.** ddrescue copies, then trims, then scrapes, and only
 * the first of those three extends the file. On a clean disc the
 * later phases have nothing to do and the rip ends at once; on a
 * damaged one the bar sits near its top while the drive works
 * through the bad areas. Do not "fix" this by preallocating the
 * image — the outcome is decided by the image's length, so a
 * preallocated file would verify a dead rip as complete.
 */
const startImageProgress = (input: {
  imagePath: string
  discBytes: number
  onProgress?: (progress: JobProgress) => void
}): (() => void) => {
  const { onProgress } = input

  if (onProgress === undefined) return () => {}

  let previousBytes = 0
  let previousAtMs = Date.now()

  const timer = setInterval(() => {
    void stat(input.imagePath)
      .then((info) => {
        const nowMs = Date.now()
        const elapsedSeconds = (nowMs - previousAtMs) / 1000
        const gainedBytes = info.size - previousBytes

        previousBytes = info.size
        previousAtMs = nowMs

        const throughputBytesPerSec =
          elapsedSeconds <= 0 || gainedBytes <= 0
            ? null
            : gainedBytes / elapsedSeconds

        const fraction =
          input.discBytes <= 0
            ? 0
            : Math.min(info.size / input.discBytes, 1)

        onProgress({
          totalFraction: fraction,
          currentFraction: fraction,
          totalLabel: "Imaging the disc",
          currentLabel: null,
          fileIndex: null,
          fileCount: null,
          bytesWritten: info.size,
          throughputBytesPerSec,
          etaSeconds:
            throughputBytesPerSec === null
              ? null
              : Math.max(input.discBytes - info.size, 0) /
                throughputBytesPerSec,
          // Never claimed. An ETA trend is only meaningful over
          // a window, and the two later ddrescue phases stop
          // the file growing entirely — so every damaged disc
          // would report a "rising" ETA that means nothing.
          etaTrend: null,
        })
      })
      .catch(() => {
        // The image is not there yet, or it went away with the
        // job. Neither is worth a log line every two seconds.
      })
  }, IMAGE_PROGRESS_INTERVAL_MS)

  timer.unref()

  return () => {
    clearInterval(timer)
  }
}

export type DdrescueRun = {
  exitCode: number | null
  /** The tail of stderr, for the failure sentence. */
  stderrTail: string
}

/** How much of ddrescue's stderr is kept for the card. */
const STDERR_TAIL_LIMIT = 500

/** Run ddrescue, and make sure a cancel actually lands (E5). */
const spawnDdrescue = async (input: {
  invocation: {
    command: string
    args: string[]
  }
  ddrescue: DdrescueCommand
  devPath: string
  signal: AbortSignal
}): Promise<DdrescueRun> => {
  const child = spawn(
    input.invocation.command,
    input.invocation.args,
    {
      // stdout ignored and stderr KEPT. ddrescue says why it
      // gave up on stderr — a device that cannot be opened, a
      // full pool, an unreadable mapfile — and that sentence is
      // the difference between a disc fault and a deployment
      // fault. stdin is closed, matching `ripJob`: a ripper that
      // decides to ask a question must fail fast rather than sit
      // holding the drive forever.
      stdio: ["ignore", "ignore", "pipe"],
    },
  )

  let stderr = ""

  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    // Bounded, and keeping the TAIL: ddrescue's last words are
    // the ones that say why it stopped.
    stderr = (stderr + chunk).slice(-STDERR_TAIL_LIMIT)
  })

  const onAbort = () => {
    child.kill("SIGTERM")

    // A wrapper (`docker exec …`, `ssh … ddrescue`) does not
    // forward signals, so killing our handle would leave a
    // ddrescue inside the container still holding the drive.
    // Measured for the makemkvcon twin.
    if (input.ddrescue.wrapperArgs === null) return

    try {
      spawn(
        input.ddrescue.command,
        buildDdrescueKillArgs({
          wrapperArgs: input.ddrescue.wrapperArgs,
          devPath: input.devPath,
          signal: "TERM",
        }),
        { stdio: "ignore" },
      ).on("error", () => {})
    } catch {
      // The outer signal has already gone; nothing else to do.
    }
  }

  input.signal.addEventListener("abort", onAbort, {
    once: true,
  })

  try {
    return await new Promise<DdrescueRun>((resolve) => {
      child.once("error", () =>
        resolve({
          exitCode: null,
          stderrTail: stderr.trim(),
        }),
      )
      child.once("close", (code) =>
        resolve({
          exitCode: code,
          stderrTail: stderr.trim(),
        }),
      )
    })
  } finally {
    input.signal.removeEventListener("abort", onAbort)
  }
}

/**
 * An empty sysfs attribute is "we do not know", not a value.
 *
 * `probeDrive` writes `""` for an attribute it could not read,
 * and `""` rendered on a card reads as a blank field the owner
 * would take for a bug.
 */
const textOrNull = (value: string): string | null =>
  value.trim() === "" ? null : value.trim()

export const formatBytes = (bytes: number): string =>
  `${(bytes / 1024 ** 3).toFixed(1)} GB`

/* ------------------------------------------------------------ *
 * The loop.
 * ------------------------------------------------------------ */

export type WatcherDeps = {
  /** The ONLY device-adjacent read in the poll loop. */
  probeDrives: () => Promise<ProbedDrive[]>
  loadRegistry: (path: string) => Promise<DriveRegistry>
  runBayRip: (input: BayRipInput) => Promise<BayOutcome>
  readLedger: (input: {
    path: string
  }) => Promise<BayLedger>
  writeLedger: (input: {
    path: string
    ledger: BayLedger
  }) => Promise<void>
  /**
   * Write one finished rip into the permanent history.
   *
   * A separate dep from `writeLedger` because the two files have
   * opposite shapes: the ledger is current state, rewritten
   * whole behind a fingerprint; this is an append that is never
   * edited again. Injectable for the same reason the ledger is —
   * a watcher test must not need a state directory.
   */
  appendHistory: (input: {
    path: string
    record: RipHistoryRecord
  }) => Promise<void>
  /**
   * Move one tray. Reachable ONLY from `runTrayCommand`, i.e.
   * from an operator pressing something.
   */
  runTray: (input: {
    action: "open" | "close"
    devPath: string
    eject: EjectCommand
    /**
     * Fires at `stop()`, so a shutdown never waits out a tray
     * command's watchdog.
     */
    signal?: AbortSignal
  }) => Promise<TrayResult>
  resetDrive?: (input: {
    driveId: string
    kernelName: string
  }) => Promise<void>
  /**
   * How a partial-output folder is looked for.
   *
   * Optional so a watcher test needs no destination directory;
   * the default is the real disk. A look that throws, or that
   * does not come back in time, leaves a sentence as it is.
   */
  partialOutput?: PartialOutputDeps
  now: () => number
}

export const defaultWatcherDeps: WatcherDeps = {
  probeDrives: probeAllDrives,
  loadRegistry: loadDriveRegistry,
  runBayRip,
  readLedger: readBayLedger,
  writeLedger: writeBayLedger,
  appendHistory: appendRipHistory,
  runTray: runTrayCommand,
  resetDrive: resetUsbDrive,
  now: () => Date.now(),
}

/** Everything the console wants to say, as it happens. */
export type WatcherHandlers = {
  onBayNote?: (input: {
    driveId: string
    bay: number | null
    name: string
    message: string
  }) => void
  onBayIdentified?: (input: {
    driveId: string
    bay: number | null
    name: string
    identity: BayDiscIdentity
  }) => void
  onBayOutcome?: (input: {
    driveId: string
    bay: number | null
    name: string
    outcome: BayOutcome
    /**
     * Absent for a quarantine, which is decided by the poll loop
     * and never had a job.
     */
    jobUuid?: string
  }) => void
  onBayProgress?: (input: {
    driveId: string
    bay: number | null
    name: string
    progress: JobProgress
  }) => void
  /** Bus-level news: drive count changed, a probe timed out. */
  onNote?: (message: string) => void
  /**
   * One poll finished and the bay table now describes it.
   *
   * The one handler that is not news and is never printed. It
   * exists because an IDLE bay says nothing at all — no note, no
   * progress, no outcome — so the bay table is the only place
   * eight quiet bays are described, and a reader of that table
   * needs to be told when it is worth re-reading.
   *
   * Fired at the END of the tick, after every bay has been
   * decided, because that is the first instant `getBays()` and
   * `getBaySightings()` describe THIS poll rather than the last
   * one. Firing it earlier is what left `/json` showing three
   * bays of nine.
   */
  onTickComplete?: () => void
  /**
   * The bay table changed, and NOT because a poll found
   * something.
   *
   * `onTickComplete` says "the table now describes this poll";
   * this says "the table changed between two polls" — an operator
   * command that moved a drawer, or one that forgot a disc. Same
   * meaning for a reader (`getBays()` is worth re-reading), and
   * the reason it is a second handler is that it must not claim a
   * poll happened: nothing was probed, so the sightings are
   * exactly as old as they were and anything folded off presence
   * would be folding the previous tick's.
   *
   * ⚠️ **Without it the ⏏ toggle points the wrong way for a whole
   * tick.** `last_tray_command` is the only thing the toggle's
   * direction stands on, `/json` carries it only through the
   * roster `onTickComplete` republishes, and the dashboard
   * refetches the instant its POST resolves — which is always
   * BEFORE the next poll. So an Open trays press was followed by a
   * ⏏ that still offered `open_bay`, and pressing it re-opened an
   * already-open drawer: the owner, *"I clicked
   * eject, and it should close it, but it's not."*
   */
  onBayTableChanged?: () => void
}

export type WatcherInput = {
  config: WatcherConfig
  governor: Governor
  handlers?: WatcherHandlers
  pollIntervalMs?: number
  /**
   * This watcher IS the process, so its timer holds it open.
   *
   * Default false, matching every other timer in this codebase: a
   * watcher embedded in something larger must never be the reason
   * that process refuses to exit. `main.ts` passes true.
   */
  isKeepingProcessAlive?: boolean
  /**
   * Ask Home Assistant to power the tower on, over MQTT.
   *
   * Called only from the `open_trays` path when the tower is off,
   * and injected by the MQTT bridge (`withPublishing`) — a watcher
   * with no broker leaves it unset, and an Open press on an off
   * tower then reports "off" without a power-on it cannot send.
   * The daemon never touches the HA switch directly; it publishes a
   * request an HA automation acts on
   * ([decision](../../../../docs/decisions/2026-07-30-open-trays-escalates-and-close-trays-is-plain.md)).
   */
  publishTowerPowerOn?: () => void
  /**
   * Ask Home Assistant to power the tower OFF, over MQTT.
   *
   * The mirror of `publishTowerPowerOn`, injected the same way and
   * for the same reason: rip-deck never touches the HA switch
   * directly, it publishes a request an automation acts on. Called
   * only from the `power_off` command, and only once every bay has
   * been asked whether a rip owns it.
   */
  publishTowerPowerOff?: () => void
  /**
   * Tests only. Shorter waits around a stuck tray command, so a
   * test of a child that never exits does not take real seconds.
   * Production reads `WATCHER_TUNING` and `TRAY_TUNING`.
   */
  stuckTray?: {
    resetTimeoutMs?: number
    exitGraceMs?: number
    stopWaitMs?: number
  }
}

export type RunningWatcher = {
  /** One poll, driven by hand. Never overlaps a timer tick. */
  tickNow: () => Promise<void>
  /**
   * Cancel every running rip and wait for them to land.
   *
   * Never waits for a tray child. A tray command in flight is
   * abandoned, and a drive that still holds a stuck tray child is
   * reset so the process can exit.
   */
  stop: () => Promise<void>
  getBays: () => BayState[]
  /**
   * What the last probe saw of each bay's hardware.
   *
   * Separate from `getBays()` because the two have different
   * lifetimes: a `BayState` is remembered across a restart, a
   * sighting is only ever as old as the last poll. Both are
   * memory reads and neither touches a device.
   */
  getBaySightings: () => BaySighting[]
  /**
   * Is the USB bus flapping right now?
   *
   * A bus-wide reading of drive presence over the last few
   * minutes — see `usbStability.ts`. Like a sighting it is only
   * as old as the last poll and touches no device; unlike a
   * sighting it describes the whole bus, not one bay, which is
   * why it is its own accessor rather than a field on each.
   */
  getUsbStability: () => UsbStability
  /**
   * Move trays, because a human asked.
   *
   * Lives on the watcher rather than beside the broker because
   * the watcher is the only thing that holds both halves of the
   * answer: the bay table (which bay is mid-rip and must be
   * refused) and the bus probe (which `/dev/srN` a bay is
   * wearing this minute — never assumed, it reshuffles).
   *
   * Two opinions about one device is how a drive gets two
   * writers, so there is exactly one command path and it is
   * this one.
   */
  runTrayCommand: (input: {
    request: TrayCommandRequest
    requestId?: string | null
  }) => Promise<TrayCommandResponsePayload>
  /** Control a job that already owns one bay. */
  runBayAction?: (input: {
    driveId: string
    action: BayAction
  }) => Promise<{ ok: boolean; msg: string }>
  /**
   * The discs still sitting in the tower, waiting for a human.
   *
   * Folded from the bay table and the sighting table rather than
   * from a probe, because the case it exists for is a tower that
   * has been switched OFF — where there is nothing to probe and
   * every bay reads absent. Both tables keep a vanished bay, which
   * is what makes the answer survive the power going out.
   * See `loadedDiscs.ts`.
   */
  getLoadedDiscs: () => LoadedDiscSummary
}

/** One bay's rip, queued for the dispatch pipeline. */
type BayDispatch = {
  drive: ProbedDrive
  jobUuid: string
  /**
   * Created at ENQUEUE time, not at start time.
   *
   * `stop()` cancels whatever is in `controllers`, and a dispatch
   * still waiting for a `mergeMap` bay has to be cancellable
   * too — otherwise Ctrl-C would leave it to start a rip nobody
   * is waiting for (E5).
   */
  controller: AbortController
  /**
   * The name an OPERATOR supplied, or null to identify the disc.
   *
   * Only ever non-null on a `rip_bay` command. The poll loop always
   * enqueues null — an auto-rip has nobody to ask, and B3 is why it
   * holds a disc it cannot name rather than making one up.
   */
  explicitName: string | null
}

/** The tray children on one drive that outlived SIGKILL. */
type StuckTray = {
  /** The `srN` name the newest child was aimed at. */
  kernelName: string
  /** How many children this entry stands for. Almost always one. */
  childCount: number
  /** Resolves when the kernel has let every one of them go. */
  exited: Promise<void>
}

/** What a guarded reset of a stuck drive came to. */
type StuckTrayReset =
  /** The reset ran and the stuck child exited. */
  | { kind: "freed" }
  /** The child exited by itself, so no reset was sent. */
  | { kind: "exited_first" }
  /** The reset ran and the child is still there. */
  | { kind: "still_stuck" }
  /** A rip owns the bay. The drive was not touched. */
  | { kind: "refused_ripping" }
  /** Another reset of this drive is running. Nothing was added. */
  | { kind: "already_resetting" }
  | { kind: "failed"; reason: string }

/**
 * What the operator is told about a guarded reset.
 *
 * No closing full stop: `buildTrayCommandMessage` appends a
 * failed bay's detail to its own sentence.
 */
const describeStuckTrayReset = (
  reset: StuckTrayReset,
): string => {
  switch (reset.kind) {
    case "freed":
      return (
        "Rip Deck reset this drive's USB connection, which " +
        "freed it. Press the button again when the drive is back"
      )

    case "exited_first":
      return (
        "The stuck command then ended without a reset. Press " +
        "the button again"
      )

    case "still_stuck":
      return (
        "Rip Deck reset this drive's USB connection, but the " +
        "command is still stuck. Turn the drive off and on again"
      )

    case "refused_ripping":
      return (
        "Rip Deck did not reset the drive, because a rip is " +
        "using it"
      )

    case "already_resetting":
      return (
        "Rip Deck is already resetting this drive's USB " +
        "connection. Press the button again in a few seconds"
      )

    case "failed":
      return (
        "Rip Deck could not reset this drive's USB connection " +
        `(${reset.reason}). Turn the drive off and on again`
      )
  }
}

/** A guarded reset outlasted its watchdog. */
const RESET_OVERDUE = Symbol("stuck-tray-reset-overdue")

/** A tray that was not moved, and why. */
const unmovedTray = (detail: string): TrayResult => ({
  isSuccessful: false,
  isCommandMissing: false,
  isTimedOut: false,
  exitCode: null,
  detail,
})

export const startWatcher = (
  input: WatcherInput,
  deps: WatcherDeps = defaultWatcherDeps,
): RunningWatcher => {
  const handlers = input.handlers ?? {}
  const pollIntervalMs =
    input.pollIntervalMs ?? WATCHER_TUNING.pollIntervalMs

  const bays = new Map<string, BayState>()
  const sightings = new Map<string, BaySighting>()
  const controllers = new Map<string, AbortController>()
  const settlements = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >()
  const dispatches = new Subject<BayDispatch>()

  let registry: DriveRegistry | null = null
  let ledger: BayLedger | null = null
  let publishedLedgerFingerprint: string | null = null
  let isLedgerWriteInFlight = false
  /**
   * When a write is already in flight, keep the LATEST desired
   * payload and flush it in `finally`. Dropping the update used
   * to lose a just-latched completion if a poll write was mid-flight
   * (completion called `persistLedger` and returned, disk kept the
   * older empty set, and the next blind tick never re-wrote the
   * record).
   */
  let pendingLedgerWrite: {
    records: ReturnType<typeof toLedgerRecords>
    trayCommands: ReturnType<typeof toTrayRecords>
  } | null = null
  let isStopped = false
  let isTickInFlight = false
  let outstandingProbeCount = 0
  let lastDriveCount: number | null = null

  // Drive presence as the LAST poll saw it, and the rolling window
  // of present↔absent edges since. Kept here, never persisted: a
  // flap is a live hardware condition, not a fact worth remembering
  // across a restart, and the window prunes itself every tick.
  let previousPresence = new Map<string, boolean>()
  let usbTransitions: UsbTransition[] = []
  let usbStability: UsbStability = STABLE_USB

  /**
   * Tray children the kernel will not let die, one entry per
   * drive.
   *
   * A drive in SCSI error recovery holds `eject` in an
   * uninterruptible wait that SIGKILL cannot end. `runTray`
   * detaches such a child and reports it. This map is what stops
   * a second child being sent behind the first, what stops a rip
   * starting on a drive that cannot answer, and what `stop()`
   * reads to free those drives before the process exits
   * ([decision](../../../../docs/decisions/2026-11-28-a-stuck-tray-command-is-detached-and-its-drive-is-reset.md)).
   *
   * An entry removes itself when every child it stands for has
   * exited. Never persisted: it describes processes, and they do
   * not outlive this one.
   */
  const stuckTrays = new Map<string, StuckTray>()
  /**
   * Drives whose USB connection is being reset right now, by the
   * guarded reset or by the operator's Reset bay.
   */
  const resettingDriveIds = new Set<string>()
  /**
   * Drives whose guarded reset outlasted its watchdog and has
   * still not ended.
   *
   * ⚠️ A reset is two file writes, and a write the kernel will
   * not finish keeps one of Node's four file-system threads. So
   * while one reset is overdue, no other guarded reset is
   * started, on this drive or on any other: each one could cost
   * another thread, and the drive probe and the ledger share
   * them. The operator is told to turn the drive off and on, and
   * not to press again. A drive leaves this set when its reset
   * ends.
   *
   * `stop()` is the one exception, and it is capped
   * (`WATCHER_TUNING.overdueResetLimitAtStop`).
   */
  const overdueResetDriveIds = new Set<string>()
  /**
   * Until when a drive's presence edges are this daemon's own
   * doing, by drive.
   *
   * ⚠️ A reset is a disconnect and a reconnect, which is exactly
   * what the flap window counts (`usbStability.ts`). Two resets of
   * one drive inside five minutes are four edges, and three are
   * enough for the banner that tells the operator to try a
   * different USB cable. The fault is not in the cable: the
   * daemon unbound the drive itself. So the edges of a drive that
   * is being reset here, or was a moment ago, are not counted.
   *
   * Only this daemon's own resets. A drive that someone else
   * unbinds is still counted, because nothing here knows of it.
   */
  const ownResetSettledAtMs = new Map<string, number>()
  /** When the latched partial-output sentences were last re-read. */
  let partialOutputCheckedAtMs: number | null = null
  let isPartialOutputCheckInFlight = false
  /** Tray moves in flight, so `stop()` can let them finish. */
  const trayMovesInFlight = new Set<Promise<TrayResult>>()
  /** Fires at `stop()`. Every tray command in flight is abandoned. */
  const shutdown = new AbortController()
  /**
   * One guarded reset is started at a time, on any drive: the
   * drives can share upstream USB power, and the bus events this
   * code causes by itself stay serial while the daemon runs.
   *
   * ⚠️ Serial is not the same as one at a time once `stop()`
   * has begun. A reset that is out past its watchdog has left
   * this queue and still runs, and at shutdown one more may
   * start beside it (`overdueResetLimitAtStop`).
   *
   * The operator's own Reset bay is not queued behind them. It
   * marks its drive in `resettingDriveIds` instead, so the two
   * never run on the same drive at once.
   */
  let resetQueue: Promise<unknown> = Promise.resolve()

  /**
   * Write the latched bays down, if they have changed.
   *
   * Fired and forgotten, and that is the rule this obeys rather
   * than an oversight: a state directory that has gone
   * read-only must cost the memory of what finished, never a
   * rip. It is the same bargain `mqtt/watchMqtt.ts` makes with
   * the broker.
   *
   * The fingerprint check is what stops nine held bays
   * rewriting the file every five seconds — `updatedAtMs` moves
   * on every tick, so comparing the JSON would never settle.
   * One write in flight at a time, because two concurrent
   * `rename`s of the same temp path is a race with no upside.
   *
   * ⚠️ **`isBlind` is what keeps a restart against a dark tower
   * from erasing the ledger.** The poll loop builds NO bays when
   * no drive is on the bus, so `toLedgerRecords([])` is empty —
   * and writing that would overwrite the record of a disc left
   * loaded in a powered-off tower, so the next daemon re-rips it.
   * That empty set is not "everything was taken out", it is "we
   * cannot see anything": the same distinction
   * `shouldPublishLoadedDiscs` draws, and the reason this ledger
   * (and the loaded-discs reminder that reads it) can survive a
   * tower-off restart at all
   * ([decision](../../../../docs/decisions/2026-07-30-loaded-discs-rebuild-from-the-bay-ledger.md)).
   * So an empty **records** result is persisted only when NOT
   * blind — a drive is present to have gone empty, or the caller
   * is an operator action that knows what it changed (the
   * default). A non-empty result is always evidence and always
   * written.
   *
   * ⚠️ **Tray commands alone must not punch a hole in that guard.**
   * Measured on real hardware: after a finished UHD rip the on-disk
   * ledger held `records: []` but a full set of `trayCommands`
   * (`close_bay` on idle bays). The old guard required BOTH
   * records and trayCommands empty before skipping a blind write,
   * so a dark-tower tick with only tray memory rewrote the file
   * and wiped any latched disc records. Tray position is not
   * evidence that the finished discs came out.
   */
  const persistLedger = (
    options: { isBlind?: boolean } = {},
  ): void => {
    const allBays = [...bays.values()]
    // A disconnected bay may exist only in the durable ledger. Preserve it
    // until an explicit removal or a live bay supersedes that record.
    const records = [
      ...toLedgerRecords(allBays),
      ...(ledger?.records ?? []).filter(
        (record) => !bays.has(record.driveId),
      ),
    ]
    // Written on the same file and the same trigger, because
    // the two facts change on the same events: a tray command
    // that opens a finished bay is both the last thing done to
    // that drawer and — one debounce later — the removal that
    // clears the disc record.
    const trayCommands = toTrayRecords(allBays)

    // Never wipe latched-disc records while blind. Tray-command
    // churn alone is not enough evidence that the discs left —
    // only a non-blind empty (tower on, trays readable) or an
    // explicit operator clear may publish records: [].
    if (options.isBlind === true && records.length === 0) {
      return
    }

    flushLedgerWrite({ records, trayCommands })
  }

  const flushLedgerWrite = (payload: {
    records: ReturnType<typeof toLedgerRecords>
    trayCommands: ReturnType<typeof toTrayRecords>
  }): void => {
    const fingerprint = ledgerFingerprint(payload)

    if (fingerprint === publishedLedgerFingerprint) return

    if (isLedgerWriteInFlight) {
      // Keep the newest intent; the in-flight `finally` flushes it.
      pendingLedgerWrite = payload
      return
    }

    publishedLedgerFingerprint = fingerprint
    isLedgerWriteInFlight = true

    void deps
      .writeLedger({
        path: bayLedgerPath(input.config.stateDir),
        ledger: {
          ...EMPTY_BAY_LEDGER,
          records: payload.records,
          trayCommands: payload.trayCommands,
          hasPriorState: true,
        },
      })
      .catch((error: unknown) => {
        // Re-armed so the next tick tries again: a transient
        // ENOSPC must not make us stop remembering forever.
        publishedLedgerFingerprint = null

        console.error(
          "[watcher] could not write the bay ledger. A " +
            "restart will not know which discs are already " +
            "finished.",
          error,
        )
      })
      .finally(() => {
        isLedgerWriteInFlight = false
        const pending = pendingLedgerWrite
        pendingLedgerWrite = null
        if (pending !== null) {
          flushLedgerWrite(pending)
        }
      })
  }

  /**
   * Where a bay is, in the words the owner uses.
   *
   * The registry is loaded once and cached: it is a config file,
   * it changes when someone re-cables the tower, and re-reading it
   * nine times a minute buys nothing. A missing one is not fatal —
   * the bay number is how a human finds the bay, not how the code
   * finds the drive.
   */
  const registryEntryOf = (
    drive: ProbedDrive,
  ): DriveRegistryEntry | null =>
    registry === null
      ? null
      : resolveDrive(registry, {
          usbPortPath: drive.identity.usbPortPath,
          bridgeSerial: drive.identity.bridgeSerial,
        }).entry

  const placementOf = (drive: ProbedDrive) => {
    const entry = registryEntryOf(drive)

    return {
      bay: entry?.bay ?? null,
      // Already the house label, prefix and all — the registry
      // writes `07 - Example BD-X300`. Nothing downstream may
      // add the prefix a second time.
      name: entry?.name ?? drive.identity.usbPortPath,
    }
  }

  /**
   * This bay's measured read offset, or null.
   *
   * A drive the registry has never heard of gets null, which is
   * the same answer as a drive nobody has measured yet — and
   * that collapse is deliberate. Both mean "we have no offset
   * for this drive", and the only correct response to either is
   * to omit `-s`. Guessing one from the model is the thing this
   * whole field exists to prevent.
   */
  const readOffsetOf = (
    drive: ProbedDrive,
  ): number | null =>
    registryEntryOf(drive)?.readOffsetSamples ?? null

  /**
   * Everything this probe learned about one bay's hardware.
   *
   * The registry wins over the drive's own answers wherever it
   * has one, and that is not a preference: a cross-flashed drive
   * can report another vendor's model, so a self-reported model
   * is the one fact known to lie. The self-reported pair is used
   * only for a drive the registry has never heard of, where it is
   * all there is.
   */
  const sightingOf = (drive: ProbedDrive): BaySighting => {
    const entry = registryEntryOf(drive)
    const trueModel = parseTrueModel(entry?.trueModel ?? "")

    return {
      driveId: drive.identity.usbPortPath,
      isDrivePresent: true,
      bay: entry?.bay ?? null,
      label: entry?.name ?? drive.identity.usbPortPath,
      devPath: drive.address.devPath,
      vendor:
        trueModel.vendor ??
        textOrNull(drive.identity.vendor),
      model:
        trueModel.model ?? textOrNull(drive.identity.model),
      // The FIRMWARE serial, never the bridge's: the USB bridges'
      // serials are often shared placeholders, so they are not
      // identity.
      serial: entry?.firmwareSerial ?? null,
    }
  }

  /**
   * One bus probe, raced against a watchdog.
   *
   * The loser is not cancelled — a file read has no cancellation
   * — but `raceWith` unsubscribes it, its rejection is already
   * handled and its result is dropped, so the worst case is one
   * dangling probe rather than a wedged loop. Same shape as
   * `sampler.ts`, which solves the identical problem one level
   * down; both take their timer from `unrefTimers.ts`.
   */
  const probe = async (): Promise<ProbedDrive[] | null> =>
    await firstValueFrom(
      defer((): Observable<ProbedDrive[] | null> => {
        // A probe issued by an earlier tick has still not come
        // back, so the bus is not answering. Queueing a second one
        // behind it would pile up file handles and tell us nothing
        // the first one will not.
        if (outstandingProbeCount > 0) return of(null)

        outstandingProbeCount += 1

        // Settled BEFORE the race, so a rejection can never
        // surface as an unhandled rejection after the watchdog
        // has won.
        const work = deps
          .probeDrives()
          .catch(() => [] as ProbedDrive[])
          .finally(() => {
            outstandingProbeCount -= 1
          })

        return from(work).pipe(
          raceWith(
            unrefTimeout<ProbedDrive[] | null>({
              delayMs: WATCHER_TUNING.probeTimeoutMs,
              value: null,
            }),
          ),
        )
      }),
    )

  /**
   * Record a fact a running rip learned, onto its bay.
   *
   * A no-op for a bay that is no longer there — the disc was
   * pulled, the drive left the bus — because a rip's late news
   * must never resurrect a bay the poll loop has re-armed.
   *
   * `updatedAtMs` is deliberately untouched: it dates the last
   * DECISION about a bay, and learning the disc's name is not
   * one. Moving it here would make the ledger's own timestamp
   * drift for reasons a reader could not account for.
   */
  const rememberOnBay = (
    driveId: string,
    remember: (bay: BayState) => BayState,
  ): void => {
    const current = bays.get(driveId)
    if (current === undefined) return

    bays.set(driveId, remember(current))
  }

  /**
   * Write down that rip-deck itself moved this drawer.
   *
   * Called from ONE place — the branch of `runTrayCommand` where
   * `runTray` came back successful — and that placement is the
   * whole correctness argument. A refusal (`refused_ripping`) and
   * a skip (`skipped_no_disc`, `skipped_not_present`, …) never
   * reach it, because neither touched the tray, and a toggle
   * that flipped on a refusal would tell the owner his ripping
   * bay was open.
   *
   * Persisted immediately rather than at the next tick: the point
   * of remembering is to survive a restart, and a deploy landing
   * in the five seconds after a press is exactly when the owner
   * is standing at the tower.
   *
   * ⚠️ **A bay the poll loop has never seen is skipped, not
   * created.** `rememberOnBay` no-ops on an unknown bay, and that
   * is deliberate: the tick treats "no entry in `bays`" as *this
   * process has never seen this bay*, which is the one moment
   * `adoptBayAtStartup` gets to decide whether a loaded disc was
   * already ripped. Inventing an entry here to hold one string
   * would skip that decision and re-rip a finished disc. The
   * memory is the cheap thing to lose; fail closed.
   */
  const rememberTrayCommand = (params: {
    driveId: string
    action: "open" | "close"
  }): void => {
    const lastTrayCommand: BayTrayCommand =
      params.action === "open" ? "open_bay" : "close_bay"

    rememberOnBay(params.driveId, (bay) => ({
      ...bay,
      lastTrayCommand,
    }))

    persistLedger()

    // Synchronously, and before the command's response is built:
    // the dashboard refetches `/json` the moment that response
    // lands, and this is the memory the ⏏ toggle reads to decide
    // which way it sends next.
    handlers.onBayTableChanged?.()
  }

  /**
   * Everything one dispatched bay does, as one observable.
   *
   * It never errors: a throw from the pipeline has to become an
   * outcome, because this runs inside the shared dispatch
   * subscription and an error there would tear down the pipeline
   * for all nine bays rather than fail the one.
   */
  const runDispatched = (
    dispatch: BayDispatch,
  ): Observable<BayOutcome> => {
    const { bay, name } = placementOf(dispatch.drive)
    const driveId = dispatch.drive.identity.usbPortPath

    // Stamped where the pipeline starts rather than read back
    // off the bay: `BayState` has no start time, deliberately —
    // it is a fold over observations and a dispatch instant is
    // not one. The history row wants it, so it is captured at
    // the one place that knows it.
    const startedAtMs = deps.now()

    return defer(() =>
      // Cancelled before it ever reached the head of the queue.
      // Only reachable if the `mergeMap` bound is ever set below
      // the governor's cap, and far cheaper than the alternative:
      // a rip started against a signal that has already fired,
      // whose cancel therefore never lands.
      dispatch.controller.signal.aborted
        ? of<BayOutcome>({
            kind: "failed",
            detail: "cancelled_by_operator",
          })
        : deps.runBayRip({
            driveId,
            bay,
            name,
            kernelName: dispatch.drive.address.kernelName,
            devPath: dispatch.drive.address.devPath,
            jobUuid: dispatch.jobUuid,
            readOffsetSamples: readOffsetOf(dispatch.drive),
            explicitName: dispatch.explicitName,
            config: input.config,
            signal: dispatch.controller.signal,
            shutdownSignal: shutdown.signal,
            isKeepTryingRequested: () =>
              bays.get(driveId)?.isKeepTryingRequested ??
              false,
            note: (message) =>
              handlers.onBayNote?.({
                driveId,
                bay,
                name,
                message,
              }),
            onRipStarted: () => {
              const current = bays.get(driveId)
              if (current === undefined) return

              bays.set(
                driveId,
                applyRipStarted({
                  bay: current,
                  atMs: deps.now(),
                }),
              )
            },
            onIdentified: (identity) => {
              // Onto the bay table FIRST, because that table is
              // what the ledger writes down and what `/json`
              // reads: a console handler that throws must not
              // cost this bay the one name it has. The name and
              // not the folder — the folder carries a
              // `[BACKUP]` marker nobody wants read out loud.
              rememberOnBay(driveId, (bay) => ({
                ...bay,
                discName: identity.title,
                // Typed by `decideDiscType` before the ripper
                // was even chosen — it is what chose the ripper
                // — so recording it here costs nothing and is
                // the only chance: nothing later re-derives it,
                // and the poster lookup has to know whether to
                // ask a music provider or a film one.
                discType: identity.discType,
              }))

              handlers.onBayIdentified?.({
                driveId,
                bay,
                name,
                identity,
              })
            },
            onDestination: (destinationPath) =>
              rememberOnBay(driveId, (bay) => ({
                ...bay,
                destinationPath,
              })),
            onLiveness: (liveness) => {
              const current = bays.get(driveId)

              // Only the rip in the tray now. A reading that
              // lands after the outcome latched describes a rip
              // that is already over.
              if (
                current === undefined ||
                current.phase !== "ripping"
              ) {
                return
              }

              // Once the watchdog has started stopping this rip,
              // nothing can take that back: TERM has been sent and
              // KILL is scheduled. A later reading, such as output
              // during the termination grace, must not make Keep
              // trying look possible again.
              if (current.stall?.isAbandoning === true)
                return

              const stall = toBayStall(liveness)

              // The watchdog ticks every few seconds and the
              // reason's seconds move on each one. Only a change
              // the dashboard can show is worth a roster sync.
              if (
                isSameBayStall(current.stall ?? null, stall)
              ) {
                return
              }

              bays.set(driveId, {
                ...current,
                stall,
                updatedAtMs: deps.now(),
              })

              if (stall !== null) {
                handlers.onBayNote?.({
                  driveId,
                  bay,
                  name,
                  message: `stall watchdog: ${stall.reason}`,
                })
              }

              handlers.onBayTableChanged?.()
            },
            onProgress: (progress) =>
              handlers.onBayProgress?.({
                driveId,
                bay,
                name,
                progress,
              }),
          }),
    ).pipe(
      catchError((error: unknown) =>
        of<BayOutcome>({
          kind: "failed",
          detail:
            error instanceof Error
              ? error.message
              : String(error),
        }),
      ),
      tap((outcome) => {
        input.governor.release({ driveId })
        controllers.delete(driveId)
        settlements.get(driveId)?.resolve()
        settlements.delete(driveId)

        const current = bays.get(driveId)
        const finishedAtMs = deps.now()

        if (current !== undefined) {
          bays.set(
            driveId,
            applyBayOutcome({
              bay: current,
              outcome,
              atMs: finishedAtMs,
            }),
          )
        }

        // Here rather than only at the next tick: a rip that
        // finishes and is followed by a SIGKILL five seconds
        // later must not come back as a disc nobody remembers
        // ripping.
        persistLedger()

        // ⚠️ **The bay's LAST chance to say what the disc was.**
        // `bays.get` above is the only place the name, the type
        // and the destination exist together with the outcome —
        // the ledger overwrites all three the moment the next
        // disc lands in this bay, and no job file records any of
        // them. So the row is written here, once, and it is the
        // only reason a rip from last month has a title
        // (`ripHistory.ts`).
        //
        // `no_media` is excluded, matching `applyBayOutcome`'s
        // own latch rule: the disc left before anything could be
        // done with it, so there is no rip to remember.
        //
        // Never awaited and it cannot throw — `appendRipHistory`
        // swallows every filesystem failure. Losing a row is a
        // nuisance; delaying the eight other bays' supervision
        // behind a disk write is the failure this architecture
        // exists to prevent.
        if (
          current !== undefined &&
          outcome.kind !== "no_media"
        ) {
          void deps.appendHistory({
            path: ripHistoryPath(input.config.stateDir),
            record: {
              v: RIP_HISTORY_VERSION,
              jobUuid: dispatch.jobUuid,
              driveId,
              bay,
              bayName: name,
              discName: current.discName,
              discType: current.discType,
              destinationPath: current.destinationPath,
              sizeSectors: current.sizeSectors,
              startedAtMs,
              finishedAtMs,
              outcome,
              source: "live",
            },
          })
        }

        handlers.onBayOutcome?.({
          driveId,
          bay,
          name,
          outcome,
          jobUuid: dispatch.jobUuid,
        })
      }),
      // A console handler that throws must cost this bay and not
      // the dispatch pipeline. Without this the eight bays that
      // did nothing wrong would never be dispatched again.
      catchError(() => EMPTY),
    )
  }

  /**
   * The dispatch pipeline, subscribed for the watcher's lifetime.
   *
   * Awaited by `stop()`: completing the subject lets `mergeMap`
   * finish once every inner rip has landed, which is the "cancel,
   * then wait for them" half of E5.
   */
  const dispatchesSettled = lastValueFrom(
    dispatches.pipe(
      // Bounded at the governor's own cap — see the header. Never
      // unbounded: nine wedged drives is the case this file is
      // for.
      mergeMap(
        runDispatched,
        input.governor.maxConcurrentRips,
      ),
      defaultIfEmpty(undefined),
    ),
  )

  const dispatch = (input: {
    drive: ProbedDrive
    jobUuid: string
    /** Operator-supplied; null on every poll-loop dispatch. */
    explicitName?: string | null
  }): void => {
    const controller = new AbortController()
    let resolve = (): void => {}
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    controllers.set(
      input.drive.identity.usbPortPath,
      controller,
    )
    settlements.set(input.drive.identity.usbPortPath, {
      promise,
      resolve,
    })

    dispatches.next({
      drive: input.drive,
      jobUuid: input.jobUuid,
      controller,
      explicitName: input.explicitName ?? null,
    })
  }

  /**
   * The ledger, with every latched partial-output sentence
   * re-read against the disk.
   *
   * Every look is bounded by its own watchdog
   * (`checkPartialOutput`). The looks go out one at a time, and
   * every watchdog starts when its look is asked for, so the
   * whole ledger is answered within one limit. A destination that
   * will not answer must cost the correction and never the
   * startup, so a late answer leaves the sentences as written and
   * the periodic re-read below gets the next chance.
   */
  const withVerifiedPartialOutput = async (
    read: BayLedger,
  ): Promise<BayLedger> => ({
    ...read,
    records: await Promise.all(
      read.records.map(async (record) => ({
        ...record,
        outcome: {
          ...record.outcome,
          detail: await verifyPartialOutputClaim(
            record.outcome.detail,
            deps.partialOutput,
          ),
        },
      })),
    ),
  })

  /**
   * Re-read the latched partial-output sentences, about once a
   * minute.
   *
   * Fired and forgotten, on the same bargain as `persistLedger`:
   * a destination that has stopped answering must cost a
   * correction and never a poll. One re-read in flight at a time,
   * and each wait is bounded. A `stat` that has not come back is
   * the last one sent until it does (`checkPartialOutput`), so a
   * dead destination costs one file-system thread and never a
   * pile of them. The re-reads resume when it answers.
   *
   * Both wordings are re-read. A sentence that already says the
   * folder is gone is put back if the folder is there again,
   * which is what a destination that was not mounted for a while
   * leaves behind.
   *
   * ⚠️ Only the sentence that was checked is replaced. A rip that
   * started on the bay while the check was out has its own
   * outcome, and this must not write an old sentence over it.
   */
  const recheckPartialOutputClaims = (): void => {
    if (isPartialOutputCheckInFlight) return

    const nowMs = deps.now()

    if (
      partialOutputCheckedAtMs !== null &&
      nowMs - partialOutputCheckedAtMs <
        WATCHER_TUNING.partialOutputRecheckMs
    ) {
      return
    }

    partialOutputCheckedAtMs = nowMs

    const claims = [...bays.values()].flatMap((bay) =>
      bay.outcome !== null &&
      findPartialOutputMention(bay.outcome.detail) !== null
        ? [
            {
              driveId: bay.driveId,
              detail: bay.outcome.detail,
            },
          ]
        : [],
    )

    if (claims.length === 0) return

    isPartialOutputCheckInFlight = true

    void Promise.all(
      claims.map(async (claim) => ({
        ...claim,
        verified: await verifyPartialOutputClaim(
          claim.detail,
          deps.partialOutput,
        ),
      })),
    )
      .then((checked) => {
        let hasChanged = false

        for (const {
          driveId,
          detail,
          verified,
        } of checked) {
          if (verified === detail) continue

          const current = bays.get(driveId)

          if (current?.outcome?.detail !== detail) continue

          bays.set(driveId, {
            ...current,
            outcome: {
              ...current.outcome,
              detail: verified,
            },
            // The bay's own copy of the same sentence, which is
            // what a power cycle re-holds the disc from.
            lastFinished:
              current.lastFinished?.outcome.detail ===
              detail
                ? {
                    ...current.lastFinished,
                    outcome: {
                      ...current.lastFinished.outcome,
                      detail: verified,
                    },
                  }
                : current.lastFinished,
          })

          hasChanged = true
        }

        if (!hasChanged) return

        persistLedger()
        handlers.onBayTableChanged?.()
      })
      .catch(() => {})
      .finally(() => {
        isPartialOutputCheckInFlight = false
      })
  }

  const tickNow = async (): Promise<void> => {
    // Overlap would let two ticks decide about the same bay from
    // the same stale reading and start two rips on one drive.
    if (isStopped || isTickInFlight) return

    isTickInFlight = true

    try {
      if (registry === null) {
        registry = await deps
          .loadRegistry(input.config.registryPath)
          // A missing registry costs bay NUMBERS, not identity —
          // bays are keyed on the USB port path either way. Not a
          // reason to stop ripping.
          .catch(() => ({
            towerRootPortPath: "",
            entries: [],
          }))
      }

      if (ledger === null) {
        // Read once, lazily, on the same tick as the registry.
        // An unreadable ledger reads as NO memory rather than
        // as an empty one, which is the fail-closed path in
        // `adoptBayAtStartup` — and never a reason to refuse to
        // start.
        ledger = await deps
          .readLedger({
            path: bayLedgerPath(input.config.stateDir),
          })
          .catch(() => EMPTY_BAY_LEDGER)

        // A restart replays every latched sentence: on the
        // "held on startup" note, and on the card of each bay it
        // adopts. Re-read them against the disk first, so a
        // folder removed while the last daemon ran is not
        // announced as kept.
        ledger = await withVerifiedPartialOutput(ledger)
      }

      const probed = await probe()

      if (probed === null) {
        handlers.onNote?.(
          "sysfs did not answer within " +
            `${WATCHER_TUNING.probeTimeoutMs}ms. Skipping ` +
            "this poll; no bay was touched.",
        )
        return
      }

      if (probed.length !== lastDriveCount) {
        // Zero drives is a valid normal state (F3) — the tower is
        // powered independently of this service — so this is news,
        // never an alarm.
        handlers.onNote?.(
          probed.length === 0
            ? "No optical drives present. That is a valid " +
                "state; still watching."
            : `${probed.length} drive(s) present.`,
        )
        lastDriveCount = probed.length
      }

      const atMs = deps.now()
      const seen = new Set<string>()

      // Lowest bay first, so a scarce rip bay goes to a
      // predictable bay rather than to whichever one sysfs
      // happened to list first.
      const ordered = [...probed].sort(
        (a, b) =>
          (placementOf(a).bay ?? 99) -
          (placementOf(b).bay ?? 99),
      )

      for (const drive of ordered) {
        const driveId = drive.identity.usbPortPath
        seen.add(driveId)

        // Recorded for EVERY present drive, whatever the bay
        // then decides to do: a bay that is quietly idle still
        // has to be nameable on the dashboard, and it emits no
        // event that could carry this.
        sightings.set(driveId, sightingOf(drive))

        const observation: BayObservation = {
          isDrivePresent: true,
          hasMedia: drive.media.hasMedia,
          sizeSectors: drive.media.sizeSectors,
        }

        const known = bays.get(driveId)

        // Adopt a loaded disc — decide rip vs hold vs
        // ledger-recognised — from the ledger and the owner's
        // decision, failing closed. Factored because the poll loop
        // now runs it in TWO moments: a bay's first sighting, and
        // (below) a disc that appears on a bay whose tray never
        // settled empty since the drive appeared.
        // The bay's OWN memory of its last finished disc beats the
        // in-memory `ledger` here: `ledger` is a snapshot frozen the
        // tick this daemon started, so a disc this same daemon has
        // ripped since is simply not in it, and — the bug this
        // supersedes — a re-arm erases the on-disk record before the
        // disc reads. `lastFinished` survives the re-arm.
        const finishedMemory =
          known?.lastFinished ??
          ledger?.records.find(
            (record) => record.driveId === driveId,
          )

        const adopt = (): BayState =>
          adoptBayAtStartup({
            driveId,
            record: finishedMemory,
            trayRecord: ledger?.trayCommands.find(
              (record) => record.driveId === driveId,
            ),
            // A bay that remembers finishing a disc IS prior state,
            // even when the frozen ledger predates it — so a
            // genuinely DIFFERENT disc on that bay ripens through
            // branch 3 (rip), not the no-memory fail-closed hold.
            hasPriorState:
              ledger?.hasPriorState === true ||
              known?.lastFinished != null,
            observation,
            atMs,
          })

        // The FIRST time this process ever sees a bay is the
        // one moment a loaded disc is ambiguous: it may have
        // been ripped by the daemon that was running a minute
        // ago, and nothing in a fresh `BayState` remembers.
        // `adoptBayAtStartup` is where that is decided, and it
        // fails closed. Every later tick reads the bay we
        // already have.
        let bay = known ?? adopt()

        if (known === undefined) {
          bays.set(driveId, bay)

          if (bay.outcome !== null) {
            // A NOTE, deliberately, and never `onBayOutcome`.
            // An outcome publishes `rip/event`, which is what
            // makes the speakers talk — so adopting three
            // finished discs at boot would announce three rips
            // that did not just happen, on every restart. That
            // is the 3am "<title> finished ripping" failure the
            // retention rules exist to prevent, arriving
            // through a different door.
            handlers.onBayNote?.({
              driveId,
              ...placementOf(drive),
              message: `held on startup — ${bay.outcome.detail}`,
            })
          }
        }

        // ⚠️ **The power-cycle guard.** A disc reappearing on a bay
        // this process has already seen, whose size matches a disc
        // the bay remembers FINISHING, is that same disc coming back
        // on the bus after the tower's USB power cycled — not a
        // fresh insert. The daemon never restarted, so
        // `adoptBayAtStartup` did not re-run; the drive enumerated
        // empty for the ~10s of spin-up, long enough to re-arm this
        // bay to `idle` and set `hasSettledEmpty` — which is exactly
        // why the 1.2.4 guard, keyed on that flag, re-ripped a
        // completed disc (a Blu-ray). Key on the
        // finished-disc memory instead: held or recognised, never a
        // blind re-rip. A genuinely different disc (no size match)
        // is left to `decideBayAction`, which rips it under the
        // owner's rule; and a bay already holding this disc as
        // terminal is left to THE RULE there, so this fires once —
        // on the tick the re-armed bay recognises its disc is back
        // ([decision](../../../../docs/decisions/2026-07-31-power-cycle-holds-a-finished-disc-from-bay-memory.md)).
        const isHoldingThisDisc =
          (bay.phase === "done" ||
            bay.phase === "quarantined") &&
          bay.sizeSectors === observation.sizeSectors

        // (a) The COLD power-on case: a disc appeared on a bay whose
        // tray never read genuinely empty since the drive came up,
        // so it was loaded before power-on, not freshly inserted —
        // adopt it, failing closed even with no memory at all
        // ([decision](../../../../docs/decisions/2026-07-31-a-disc-present-at-power-on-is-adopted-not-ripped.md)).
        const isUnsettledLoad = !bay.hasSettledEmpty
        // (b) The RUNNING-daemon power-cycle case: the disc matches
        // one this bay finished, so it is that disc coming back even
        // though the ~10s spin-up re-armed the bay and marked the
        // tray settled-empty — the flag `isUnsettledLoad` trusts and
        // this case cannot.
        const isFinishedDiscBack =
          finishedMemory != null &&
          finishedMemory.sizeSectors ===
            observation.sizeSectors

        if (
          known !== undefined &&
          observation.hasMedia &&
          bay.phase !== "starting" &&
          bay.phase !== "ripping" &&
          !isHoldingThisDisc &&
          (isUnsettledLoad || isFinishedDiscBack)
        ) {
          const readopted = adopt()

          if (readopted.phase !== "idle") {
            // Held or recognised as a finished disc — never a
            // blind rip.
            bays.set(driveId, readopted)

            if (readopted.outcome !== null) {
              handlers.onBayNote?.({
                driveId,
                ...placementOf(drive),
                message: `held on power-on — ${readopted.outcome.detail}`,
              })
            }

            continue
          }

          // Size matched a record, so `adopt` returns a hold, not
          // `idle` — but if a future branch ever let it, fall
          // through with the armed bay rather than skip the rip.
          bay = readopted
        }

        const decided = decideBayAction({
          bay,
          observation,
          isSlotAvailable: input.governor.hasCapacity(),
        })

        // ⚠️ A drive with a tray command stuck inside the kernel
        // cannot read a disc. A rip started on it would also put
        // the guarded USB reset out of reach, because
        // `resetStuckDrive` refuses a bay that a rip owns. Hold
        // until the child exits, which clears the entry.
        const action: BayDecision =
          decided.action === "start" &&
          isTrayBlocked(driveId)
            ? {
                action: "hold",
                reason: stuckTrays.has(driveId)
                  ? "a tray command is stuck on this drive"
                  : "this drive's USB connection is being reset",
              }
            : decided

        if (action.action !== "start") {
          bays.set(
            driveId,
            applyBayDecision({
              bay,
              observation,
              action,
              atMs,
            }),
          )

          if (action.action === "quarantine") {
            handlers.onBayOutcome?.({
              driveId,
              ...placementOf(drive),
              outcome: {
                kind: "needs_attention",
                detail: action.reason,
              },
            })
          }

          continue
        }

        // The lease is the last word. `hasCapacity` answered a
        // moment ago and this loop has been handing out leases
        // since, so the governor — not the decision — decides.
        if (!input.governor.tryAcquire({ driveId })) {
          bays.set(
            driveId,
            applyBayDecision({
              bay,
              observation,
              action: {
                action: "hold",
                reason: "no rip bay free",
              },
              atMs,
            }),
          )
          continue
        }

        const jobUuid = randomUUID()

        bays.set(
          driveId,
          applyBayDecision({
            bay,
            observation,
            action,
            atMs,
            jobUuid,
          }),
        )

        dispatch({ drive, jobUuid })
      }

      // Bays whose drive is not in this probe. Their state is
      // KEPT and fed an absent observation, never dropped: a
      // dropped bay comes back as a fresh idle one, and a fresh
      // idle bay with a finished disc still in it re-rips that
      // disc. USB re-enumeration on this tower is routine.
      for (const [driveId, bay] of bays) {
        if (seen.has(driveId)) continue

        const sighting = sightings.get(driveId)

        if (sighting !== undefined) {
          sightings.set(driveId, {
            ...sighting,
            isDrivePresent: false,
            // The identity is KEPT so a bay that vanished is
            // still named on the dashboard — but `/dev/srN` is
            // dropped, because it now belongs to whatever
            // inherits the name at the next re-enumeration.
            devPath: null,
          })
        }

        const observation: BayObservation = {
          isDrivePresent: false,
          hasMedia: false,
          sizeSectors: 0,
        }

        bays.set(
          driveId,
          applyBayDecision({
            bay,
            observation,
            action: decideBayAction({
              bay,
              observation,
              isSlotAvailable: false,
            }),
            atMs,
          }),
        )
      }

      // Blind when this probe found no drive at all — a
      // powered-off tower. An empty bay table then is absence of
      // sight, not proof the discs came out, so the guard keeps
      // the last ledger rather than erasing it.
      persistLedger({ isBlind: probed.length === 0 })

      // Now that `sightings` describes this whole poll — present
      // drives from the loop above, absent ones from the sweep —
      // fold its presence into the flap window. Every drive the
      // watcher knows is in the map with a real present/absent
      // reading, so a drive that dropped off the bus this tick
      // registers an edge here even though it emitted no event.
      const currentPresence = new Map<string, boolean>()
      for (const [driveId, sighting] of sightings) {
        currentPresence.set(
          driveId,
          sighting.isDrivePresent,
        )
      }

      for (const [
        driveId,
        settledAtMs,
      ] of ownResetSettledAtMs) {
        if (settledAtMs <= atMs) {
          ownResetSettledAtMs.delete(driveId)
        }
      }

      usbTransitions = pruneTransitions({
        transitions: [
          ...usbTransitions,
          ...detectTransitions({
            previous: previousPresence,
            current: currentPresence,
            atMs,
          }).filter(
            // Not an edge that the daemon made itself
            // (`ownResetSettledAtMs`).
            (transition) =>
              !resettingDriveIds.has(transition.driveId) &&
              !ownResetSettledAtMs.has(transition.driveId),
          ),
        ],
        nowMs: atMs,
      })
      usbStability = summariseUsbStability({
        transitions: usbTransitions,
        nowMs: atMs,
      })
      previousPresence = currentPresence

      recheckPartialOutputClaims()

      // Last, because everything above is what it announces:
      // the bay table and the sightings now describe this poll.
      handlers.onTickComplete?.()
    } finally {
      isTickInFlight = false
    }
  }

  const pollSubscription = unrefInterval({
    periodMs: pollIntervalMs,
    isKeepingProcessAlive: input.isKeepingProcessAlive,
  })
    .pipe(
      exhaustMap(() =>
        defer(tickNow).pipe(
          // A poll failure must cost this poll and never the
          // daemon. This used to be a `void tickNow()` inside a
          // timer callback, where the same failure surfaced as an
          // unhandled rejection instead.
          catchError(() => EMPTY),
        ),
      ),
    )
    .subscribe()

  /**
   * Bay + house label for a driveId, from the registry alone.
   *
   * Phantom loaded discs (below) exist for a drive that is NOT on
   * the bus, so there is no sighting and no probe to name them
   * from — only the registry, which is a config file loaded once
   * and does not depend on the tower's power. A driveId the
   * registry has never heard of keeps its usbPortPath as the
   * label, which is what `placementOf` does for a present drive
   * too.
   */
  const placementForDriveId = (
    driveId: string,
  ): { bay: number | null; label: string } => {
    const entry =
      registry?.entries.find(
        (candidate) => candidate.usbPortPath === driveId,
      ) ?? null

    return {
      bay: entry?.bay ?? null,
      label: entry?.name ?? driveId,
    }
  }

  /**
   * Fold "what is still in there" from the bay table AND the ledger.
   *
   * ⚠️ **Off memory, never off a probe**, and that is the whole
   * design: the question is asked most often about a tower that
   * has been switched OFF, where a probe returns nothing and every
   * `hasFinishedDisc` answers false. Two layers of memory feed it:
   *
   *  1. **The live bay + sighting tables.** `tickNow` KEEPS a bay
   *     whose drive left the bus (a dropped bay comes back idle and
   *     re-rips its own finished disc) and keeps its sighting with
   *     the bay and label intact — so a tower switched off *while
   *     the daemon keeps running* still remembers what is loaded.
   *  2. **The on-disk bay ledger**, for the case the tables cannot
   *     cover: a daemon RESTARTED against a dark tower starts with
   *     both tables empty, because nothing answered the probe.
   *     `phantomLoadedBays` rebuilds the loaded set from the ledger
   *     records for every driveId the probe did not answer for.
   *     These are display-only and never enter the `bays` map, so
   *     they cannot start a rip or move a tray (`loadedDiscs.ts`).
   *
   * `isBlind` is the honest floor under both: only when the bus is
   * empty AND the ledger was not readable does the daemon truly not
   * know, and only then must an empty answer be withheld rather
   * than published as an all-clear
   * ([decision](../../../../docs/decisions/2026-07-30-loaded-discs-rebuild-from-the-bay-ledger.md)).
   */
  const loadedDiscsNow = (): LoadedDiscSummary => {
    const liveBays = [...bays.values()].map((bay) => {
      const sighting = sightings.get(bay.driveId)

      return {
        bay: sighting?.bay ?? null,
        label: sighting?.label ?? bay.driveId,
        isDrivePresent: sighting?.isDrivePresent ?? false,
        // ⚠️ The operator's word beats the drive's reading, and
        // only here. `isLoadedDismissed` is the "Mark as taken
        // out" press, and this summary is the ONE thing it
        // changes — the bay stays latched, so nothing re-rips.
        // It has to fold in at `hasDisc` rather than at
        // `isLatched` because the latch is what holds the disc.
        hasDisc:
          bay.sizeSectors !== null &&
          !bay.isLoadedDismissed,
        // The same latch `buildDriveDiscState` publishes as
        // `is_holding_finished_disc`, spelled out here rather
        // than imported from the MQTT layer, which this file
        // must not depend on.
        isLatched:
          bay.phase === "done" ||
          bay.phase === "quarantined",
        isRipped: bay.outcome?.kind === "completed",
        title: bay.discName,
      }
    })

    const phantoms = phantomLoadedBays({
      // ⚠️ A dismissed record is not a phantom. The dismissal has
      // to survive the tower going dark, which is exactly when a
      // bay stops being live and its ledger record starts
      // speaking for it — so a disc the operator already took out
      // would otherwise start reminding again the moment the rack
      // was switched off, or on the next restart against it.
      records: (ledger?.records ?? [])
        .filter((record) => !record.isLoadedDismissed)
        .map((record) => ({
          driveId: record.driveId,
          phase: record.phase,
          discName: record.discName,
          isRipped: record.outcome.kind === "completed",
        })),
      // A live bay already speaks for its drive; the ledger phantom
      // for the same driveId would double-count it.
      liveDriveIds: new Set(bays.keys()),
      placementOf: placementForDriveId,
    })

    // Blind = nothing on the bus AND no readable ledger. A readable
    // ledger that recorded nothing is a genuine all-clear, not
    // blindness; `summariseLoadedDiscs` also forces this false the
    // moment any drive is present.
    const isBlind =
      !liveBays.some((bay) => bay.isDrivePresent) &&
      ledger?.hasPriorState !== true

    return summariseLoadedDiscs(
      [...liveBays, ...phantoms],
      {
        isBlind,
      },
    )
  }

  /**
   * Cut mains to the tower, once every bay has been asked.
   *
   * ⚠️ **The refusal is the feature.** Every candidate goes through
   * `decideTrayBayAction` exactly as it would for ⏏, so a
   * `starting`/`ripping` bay refuses the whole press — not just its
   * own tray, because the command powers off the entire tower and
   * one of the nine saying no is enough. Trapping a loaded disc costs a walk to
   * the tower; cutting power mid-rip costs a full disc and over an
   * hour, and
   * those two are not traded off against each other.
   *
   * Loaded-but-idle discs are WARNED about and the tower goes off
   * anyway — the owner's own call when asked
   * ([decision](../../../../docs/decisions/2026-07-30-the-dashboard-can-switch-the-tower-off.md)).
   */
  const runTowerPowerOff = async (params: {
    request: TrayCommandRequest
    requestId: string | null
    startedAtMs: number
  }): Promise<TrayCommandResponsePayload> => {
    const probed = await probe()

    // A bus we could not read is NOT a bus with nothing running on
    // it. Fail closed: the one input that could refuse this press
    // is missing, so the press is refused instead of guessed.
    if (probed === null) {
      return buildTrayCommandResponse({
        request: params.request,
        requestId: params.requestId,
        results: [
          {
            driveId: "",
            bay: null,
            label: "the tower",
            resultKind: "failed",
            detail:
              "sysfs did not answer in time, so rip-deck cannot " +
              "tell whether a rip is running. The tower was NOT " +
              "powered off.",
          },
        ],
        startedAtMs: params.startedAtMs,
        finishedAtMs: deps.now(),
      })
    }

    const refused = probed
      .map((drive) => ({
        drive,
        decision: decideTrayBayAction({
          request: params.request,
          bay: bays.get(drive.identity.usbPortPath) ?? null,
          observation: {
            isDrivePresent: true,
            hasMedia: drive.media.hasMedia,
            sizeSectors: drive.media.sizeSectors,
          },
        }),
      }))
      .filter(
        ({ decision }) => decision.action === "refuse",
      )

    if (refused.length > 0) {
      for (const { drive } of refused) {
        console.warn(
          `[power] REFUSED to power off: ${
            placementOf(drive).name
          } is mid-rip.`,
        )
      }

      return buildTrayCommandResponse({
        request: params.request,
        requestId: params.requestId,
        results: refused.map(({ drive, decision }) => ({
          driveId: drive.identity.usbPortPath,
          ...placementOf(drive),
          label: placementOf(drive).name,
          resultKind: "refused_ripping" as const,
          detail:
            decision.action === "refuse"
              ? decision.detail
              : "",
        })),
        startedAtMs: params.startedAtMs,
        finishedAtMs: deps.now(),
      })
    }

    // Read BEFORE the request goes out, while the drives are still
    // on the bus and the tables are current. After the switch flips
    // this is unanswerable for anything the tables had not already
    // seen.
    const loaded = loadedDiscsNow()

    input.publishTowerPowerOff?.()

    return buildTowerPowerOffResponse({
      requestId: params.requestId,
      atMs: deps.now(),
      loaded,
    })
  }

  /**
   * Forget the discs the tower is holding — the "took the trash
   * out" press.
   *
   * ⚠️ **It clears MEMORY, and it moves no tray.** A human has
   * physically pulled the finished discs the reminder was naming —
   * usually while the tower was off, where rip-deck could not watch
   * them go — so this drops rip-deck's record of them and lets the
   * reminder fall silent. No probe, because the thing it acts on is
   * the daemon's own state, and no bus read could add to it
   * ([decision](../../../../docs/decisions/2026-07-30-loaded-discs-rebuild-from-the-bay-ledger.md)).
   *
   * Two sources of that memory, cleared together:
   *
   *  1. **The on-disk ledger's latched records** — the phantom
   *     source `phantomLoadedBays` reads. `hasPriorState` is set
   *     TRUE, not left as read: the operator saying "they are out"
   *     is authoritative, so the next publish is a real all-clear
   *     and never a blind one withheld by `shouldPublishLoadedDiscs`.
   *  2. **Live bays kept only as loaded memory whose drive is off
   *     the bus**, which are dropped outright. A cleared absent bay
   *     whose drive and disc later return is re-adopted through the
   *     fail-closed startup path, which HOLDS rather than re-rips.
   *  3. **Present bays still reporting a finished disc**, which are
   *     marked `isLoadedDismissed` rather than dropped. The bay
   *     stays latched — deleting it would rebuild a fresh `idle`
   *     bay that re-rips the disc it may still be holding — and the
   *     flag removes both its reminder and stale finished card.
   *
   * ⚠️ **Point 3 is the fix for a button that did nothing.** It used
   * to leave every present bay alone, on the reasoning that
   * "clearing must never claim a disc anyone can see is gone; for
   * those the honest path stays Open trays". Nobody can see it: these
   * drives keep reporting their disc long after the tray opens
   * ([decision](../../../../docs/decisions/2026-07-27-tray-memory-beats-disc-presence.md)),
   * so with the tower ON — the normal case, since the reminder names
   * Open trays — every disc was a present one, `cleared` came back 0,
   * and the banner never moved no matter how many times it was
   * pressed. The drive's reading was never evidence here; the human
   * standing at the rack is.
   *
   * `persistLedger` then writes the trimmed and flagged set through,
   * so a restart reads the same all-clear this press asserted.
   */
  const runClearLoaded = (params: {
    requestId: string | null
    target?: BayTarget
    startedAtMs: number
  }): TrayCommandResponsePayload => {
    const target = params.target
    const knownIds = [
      ...new Set([
        ...bays.keys(),
        ...(ledger?.records ?? []).map(
          (record) => record.driveId,
        ),
      ]),
    ]
    const selectedIds = knownIds.filter(
      (driveId) =>
        target === undefined ||
        isBayTargeted({
          target,
          driveId,
          bay: placementForDriveId(driveId).bay,
        }),
    )
    const selectedId =
      target === undefined ? undefined : selectedIds[0]
    const activeBay = selectedIds.find((driveId) => {
      const phase = bays.get(driveId)?.phase
      return phase === "starting" || phase === "ripping"
    })
    if (
      target !== undefined &&
      (selectedIds.length !== 1 || activeBay !== undefined)
    ) {
      return buildTrayCommandResponse({
        request: { kind: "clear_loaded", target },
        requestId: params.requestId,
        startedAtMs: params.startedAtMs,
        finishedAtMs: deps.now(),
        results: [
          {
            driveId: selectedId ?? "",
            ...placementForDriveId(selectedId ?? ""),
            resultKind:
              activeBay === undefined
                ? "failed"
                : "refused_ripping",
            detail:
              activeBay === undefined
                ? "No single known bay matches that target. Nothing was cleared."
                : "This bay is ripping. Its disc cannot be marked as taken out.",
          },
        ],
      })
    }
    const before = loadedDiscsNow().count

    ledger = {
      ...(ledger ?? EMPTY_BAY_LEDGER),
      records:
        target === undefined
          ? []
          : (ledger?.records ?? []).filter(
              (record) => record.driveId !== selectedId,
            ),
      hasPriorState: true,
    }

    for (const [driveId, bay] of [...bays]) {
      if (target !== undefined && driveId !== selectedId)
        continue
      const isPresent =
        sightings.get(driveId)?.isDrivePresent ?? false
      const isLatched =
        bay.phase === "done" || bay.phase === "quarantined"

      if (!isLatched) continue

      if (isPresent) {
        // Flagged, never deleted. A deleted bay comes back on the
        // next tick as a fresh `idle` one, and a fresh idle bay
        // with a finished disc still in it re-rips that disc —
        // which is the whole reason the bay table outlives the
        // drive.
        bays.set(driveId, {
          ...bay,
          isLoadedDismissed: true,
          updatedAtMs: deps.now(),
        })

        continue
      }

      bays.delete(driveId)
      sightings.delete(driveId)
    }

    persistLedger()

    // The bay table changed outside the poll loop, so tell the
    // readers rather than leaving `/json` describing the press
    // before this one for up to a whole tick.
    handlers.onBayTableChanged?.()

    // What actually fell off the reminder: everything before, minus
    // any present-and-loaded disc deliberately kept. A tower that is
    // on with a disc still in it is not lied about.
    const cleared = before - loadedDiscsNow().count

    const response = buildClearLoadedResponse({
      requestId: params.requestId,
      atMs: deps.now(),
      cleared,
    })
    return selectedId === undefined
      ? response
      : {
          ...response,
          message:
            cleared > 0
              ? `${placementForDriveId(selectedId).label}: disc marked as taken out.`
              : `${placementForDriveId(selectedId).label}: no loaded disc to clear.`,
        }
  }

  const stuckResetTimeoutMs =
    input.stuckTray?.resetTimeoutMs ??
    WATCHER_TUNING.stuckTrayResetTimeoutMs
  const stuckExitGraceMs =
    input.stuckTray?.exitGraceMs ??
    WATCHER_TUNING.stuckTrayExitGraceMs

  /**
   * One of this daemon's own USB resets of a drive has ended, and
   * it ran: the drive was unbound and bound again.
   *
   * The settle time runs from here, and not from the start of the
   * reset: `resettingDriveIds` covers the reset itself, however
   * long it takes.
   *
   * ⚠️ Not for a reset that failed. A reset that could not prove
   * its target, or could not write the unbind, moved nothing on
   * the bus. A drive that drops after it is dropping for another
   * reason, and each press on a stuck drive would otherwise
   * excuse it for another minute.
   *
   * A reset whose bind failed did take the drive off the bus, and
   * it is counted all the same. That is two edges at most for
   * one reset, the banner needs three, and a bind that fails is
   * worth noticing.
   */
  const noteOwnResetEnded = (driveId: string): void => {
    ownResetSettledAtMs.set(
      driveId,
      deps.now() + WATCHER_TUNING.ownResetSettleMs,
    )
  }

  /** No tray command and no rip may be sent to this drive now. */
  const isTrayBlocked = (driveId: string): boolean =>
    stuckTrays.has(driveId) ||
    resettingDriveIds.has(driveId)

  /**
   * Write down a tray child that outlived SIGKILL.
   *
   * The entry removes itself when the child exits, and only then:
   * the child's own exit is the one direct sign that the kernel
   * has let go of the drive.
   *
   * ⚠️ **A drive can hold more than one stuck child.** Nothing
   * serializes tray commands across requests, so two requests can
   * each have a command in flight on one drive before either is
   * known to be stuck. Both children then wait in the same kernel
   * queue. The entry stands for all of them and removes itself
   * when the last one has exited. An entry for the newest child
   * alone would unblock the drive while an older child was still
   * stuck on it.
   */
  const rememberStuckTray = (params: {
    driveId: string
    kernelName: string
    exited: Promise<void>
  }): void => {
    const earlier = stuckTrays.get(params.driveId)
    const entry: StuckTray = {
      kernelName: params.kernelName,
      childCount: (earlier?.childCount ?? 0) + 1,
      exited:
        earlier === undefined
          ? params.exited
          : Promise.all([
              earlier.exited,
              params.exited,
            ]).then(() => undefined),
    }
    const { label } = placementForDriveId(params.driveId)

    stuckTrays.set(params.driveId, entry)

    console.warn(
      `[tray] ${label}: a tray command outlived SIGKILL. It ` +
        "is stuck inside the kernel and was detached.",
    )

    void entry.exited.then(() => {
      // Only this entry. A later stuck child on the same drive
      // replaced it with an entry that waits for both.
      if (stuckTrays.get(params.driveId) !== entry) return

      stuckTrays.delete(params.driveId)

      console.warn(
        entry.childCount === 1
          ? `[tray] ${label}: the stuck tray command has exited.`
          : `[tray] ${label}: all ${String(entry.childCount)} ` +
              "stuck tray commands have exited.",
      )
    })
  }

  /**
   * Reset the USB connection of one drive that holds a stuck tray
   * child. Disconnecting the drive is the only thing that ends an
   * uninterruptible wait on it.
   *
   * ⚠️ **Every refusal here is a safety rule, and none is new.**
   *
   *  - **A bay that a rip owns is never reset.** The same refusal
   *    the operator's Reset bay gets. It is checked here, at the
   *    moment of the reset, because a rip can start between a tray
   *    command and its watchdog. `isTrayBlocked` then stops a rip
   *    starting while the reset runs.
   *  - **`resetUsbDrive` proves the target.** It refuses unless
   *    the kernel device belongs to this bay's own USB port, so a
   *    stale `srN` name can never reset a hub or another bay.
   *  - **One reset at a time, and never two on one drive.** A
   *    reset that outlasts its watchdog still counts: nothing
   *    else is started until it ends. Once `stop()` has begun,
   *    one more may start, on another drive, because nobody can
   *    press again once the daemon has gone.
   *  - **It does not repeat.** One attempt per call. A caller is a
   *    tray press, a Rip press, or `stop()`; nothing here retries.
   *
   * The bay record is NOT cleared, unlike the operator's Reset
   * bay. The drive leaves the bus and returns, which the poll loop
   * already treats as routine: a finished disc is still held from
   * the bay's own memory.
   */
  const resetStuckDrive = async (params: {
    driveId: string
    kernelName: string
  }): Promise<StuckTrayReset> => {
    const run = resetQueue.then(
      async (): Promise<StuckTrayReset> => {
        const stuck = stuckTrays.get(params.driveId)

        // The child exited while this reset waited its turn, so
        // the drive answered and there is nothing left to free.
        if (stuck === undefined)
          return { kind: "exited_first" }

        const phase = bays.get(params.driveId)?.phase

        if (phase === "starting" || phase === "ripping") {
          return { kind: "refused_ripping" }
        }

        // By an earlier guarded reset that outran its watchdog,
        // or by the operator's Reset bay.
        if (resettingDriveIds.has(params.driveId)) {
          return overdueResetDriveIds.has(params.driveId)
            ? {
                kind: "failed",
                reason:
                  "an earlier reset of this drive has not finished",
              }
            : { kind: "already_resetting" }
        }

        // One guarded reset at a time means its WRITES, and not
        // only the wait for them (`overdueResetDriveIds`).
        //
        // ⚠️ Once `stop()` has begun, one more may start: for
        // `stop()` itself, for a tray command that was in flight,
        // or for a press that was already waiting here. The limit
        // is read when the turn comes, and not when the press
        // arrived. While the daemon runs, a drive behind an
        // overdue reset waits, because the operator can press
        // again. At shutdown nobody can, and a drive that is not
        // reset keeps a container from stopping. Every rip has
        // been cancelled by then, so a second bus event can only
        // reach a rip that is already ending.
        const overdueResetLimit = isStopped
          ? WATCHER_TUNING.overdueResetLimitAtStop
          : 1

        if (
          overdueResetDriveIds.size >= overdueResetLimit
        ) {
          return {
            kind: "failed",
            reason:
              "an earlier reset of another drive has not finished",
          }
        }

        resettingDriveIds.add(params.driveId)

        const resetDrive = deps.resetDrive ?? resetUsbDrive

        // Settled BEFORE the race, so a rejection can never
        // surface as an unhandled rejection after the watchdog
        // has won. The drive stays marked until the reset really
        // ends, so a second one is never started on top of it.
        //
        // Called inside a `then`, so a `resetDrive` that throws
        // before it returns a promise is a failed reset too, and
        // the drive is still unmarked afterwards.
        const work = Promise.resolve()
          .then(() =>
            resetDrive({
              driveId: params.driveId,
              kernelName: params.kernelName,
            }),
          )
          .then(
            (): string | null => {
              noteOwnResetEnded(params.driveId)

              return null
            },
            (error: unknown): string | null =>
              error instanceof Error
                ? error.message
                : String(error),
          )
          .finally(() => {
            resettingDriveIds.delete(params.driveId)
            overdueResetDriveIds.delete(params.driveId)
          })

        const failure = await firstValueFrom(
          from(work).pipe(
            raceWith(
              unrefTimeout<typeof RESET_OVERDUE>({
                delayMs: stuckResetTimeoutMs,
                value: RESET_OVERDUE,
              }),
            ),
          ),
        )

        if (failure === RESET_OVERDUE) {
          // Still running, and it may never end. The mark stays
          // until it does, and it now says more than "wait".
          if (resettingDriveIds.has(params.driveId)) {
            overdueResetDriveIds.add(params.driveId)
          }

          return {
            kind: "failed",
            reason: "the reset did not finish in time",
          }
        }

        if (failure !== null) {
          return { kind: "failed", reason: failure }
        }

        const hasExited = await firstValueFrom(
          from(stuck.exited).pipe(
            map(() => true),
            raceWith(
              unrefTimeout<boolean>({
                delayMs: stuckExitGraceMs,
                value: false,
              }),
            ),
          ),
        )

        return hasExited
          ? { kind: "freed" }
          : { kind: "still_stuck" }
      },
    )

    // The queue outlives a reset that threw.
    resetQueue = run.catch(() => undefined)

    const reset = await run

    console.warn(
      `[tray] ${placementForDriveId(params.driveId).label}: ` +
        `${describeStuckTrayReset(reset)}.`,
    )

    return reset
  }

  /**
   * The answer for a drive that cannot take a command right now.
   *
   * ⚠️ **Never a second child behind a stuck one.** It would wait
   * in the same kernel queue and become stuck too, and every press
   * would add another. A press on such a drive is the operator
   * asking for the drive, so it gets the guarded reset instead.
   * The tray is not moved in the same press: the reset gives the
   * drive a new `/dev/srN`, and the one this request probed is
   * stale.
   */
  const answerForBlockedDrive = async (params: {
    driveId: string
    devPath: string
  }): Promise<string> => {
    // ⚠️ Not "press again in a few seconds". This reset has
    // outlasted its watchdog and may never end, and nothing here
    // starts another one on top of it.
    if (overdueResetDriveIds.has(params.driveId)) {
      return (
        "Rip Deck started to reset this drive's USB connection, " +
        "and that reset has not finished. Turn the drive off " +
        "and on again"
      )
    }

    // A reset that is running is the answer already, whether or
    // not a stuck child is why it runs.
    if (
      resettingDriveIds.has(params.driveId) ||
      !stuckTrays.has(params.driveId)
    ) {
      return (
        "this drive's USB connection is being reset. Press " +
        "the button again in a few seconds"
      )
    }

    const reset = await resetStuckDrive({
      driveId: params.driveId,
      kernelName: basename(params.devPath),
    })

    return (
      "an earlier tray command for this drive is still stuck " +
      "inside the kernel, so Rip Deck did not send it another " +
      `command. ${describeStuckTrayReset(reset)}`
    )
  }

  /**
   * Move one tray, and account for a child that will not die.
   *
   * The only caller of `deps.runTray`. A child that outlives
   * SIGKILL is written down and its drive is reset here, inline,
   * so the reset happens inside the serial tray loop and bus
   * events never overlap.
   */
  const moveTray = async (params: {
    driveId: string
    devPath: string
    action: "open" | "close"
  }): Promise<TrayResult> => {
    const move = (async (): Promise<TrayResult> => {
      if (shutdown.signal.aborted) {
        return unmovedTray(
          "Rip Deck is shutting down, so the tray was not moved",
        )
      }

      if (isTrayBlocked(params.driveId)) {
        return unmovedTray(
          await answerForBlockedDrive({
            driveId: params.driveId,
            devPath: params.devPath,
          }),
        )
      }

      const result = await deps.runTray({
        action: params.action,
        devPath: params.devPath,
        eject: input.config.eject,
        signal: shutdown.signal,
      })

      if (result.stuckChild === undefined) return result

      const kernelName = basename(params.devPath)

      rememberStuckTray({
        driveId: params.driveId,
        kernelName,
        exited: result.stuckChild.exited,
      })

      const reset = await resetStuckDrive({
        driveId: params.driveId,
        kernelName,
      })

      return {
        ...result,
        detail: `${result.detail}. ${describeStuckTrayReset(reset)}`,
      }
    })()

    trayMovesInFlight.add(move)

    try {
      return await move
    } finally {
      trayMovesInFlight.delete(move)
    }
  }

  /**
   * Free the drives that still hold a stuck tray child, so the
   * process can exit.
   *
   * ⚠️ **This is what lets a container stop.** A detached child no
   * longer holds Node open, but when the daemon is PID 1 of its
   * container the kernel still waits for every process in that
   * PID namespace before it reports the exit. A child in an
   * uninterruptible wait keeps that open for good, whether the
   * daemon exits by itself or is killed. Only the drive leaving
   * the bus ends the wait.
   *
   * Returns the drives it refused because a rip still owned the
   * bay, so `stop()` can come back for them once the rips land.
   */
  const releaseStuckTrays = async (
    only?: ReadonlySet<string>,
  ): Promise<Set<string>> => {
    const refused = new Set<string>()

    for (const [driveId, stuck] of [...stuckTrays]) {
      if (only !== undefined && !only.has(driveId)) continue

      // The newest `/dev/srN` if the drive is on the bus, because
      // the name the child was aimed at may have moved since.
      const devPath =
        sightings.get(driveId)?.devPath ?? null

      const reset = await resetStuckDrive({
        driveId,
        kernelName:
          devPath === null
            ? stuck.kernelName
            : basename(devPath),
      })

      if (reset.kind === "refused_ripping") {
        refused.add(driveId)
        continue
      }

      if (
        reset.kind === "still_stuck" ||
        reset.kind === "failed"
      ) {
        console.error(
          `[tray] ${placementForDriveId(driveId).label}: a ` +
            "tray command is still stuck inside the kernel. " +
            "If this process is PID 1 of a container, the " +
            "container cannot stop until the drive's USB " +
            "connection is reset or the drive is turned off.",
        )
      }
    }

    return refused
  }

  /**
   * Start a rip on one bay because a human pressed Rip.
   *
   * The dead end this ends: a held card offered ⏏ and a sentence
   * telling the operator to run `rip-deck rip --bay N --name "…"`
   * — a CLI command a dashboard cannot run — and ⏏ does not even
   * un-hold on this rig, because the drives keep reporting the disc
   * after the tray opens. Physically pulling the disc out was the
   * only working way to get it ripped
   * ([decision](../../../../docs/decisions/2026-07-30-a-held-bay-is-ripped-from-the-dashboard.md)).
   *
   * ⚠️ **Everything it does is `tickNow`'s start path, in the same
   * order, with the poll loop's *reasons to decline* removed and
   * none of its *safety* removed.** That distinction is the whole
   * design:
   *
   *  - **The refusal is untouched and already happened.** A
   *    `starting`/`ripping` bay is refused by `decideTrayBayAction`
   *    before this is ever called, exactly as it is for ⏏. This
   *    function is unreachable for a bay a rip owns.
   *  - **The governor still has the last word.** Same
   *    `tryAcquire` the poll loop takes, so an operator cannot
   *    push a tenth rip onto a nine-rip cap. Refused loudly, not
   *    queued: a button that silently means "in a while" is the
   *    other kind of dead end.
   *  - **The latch, the fingerprint and the start counter are
   *    what he is overruling.** They exist to stop the POLL LOOP
   *    re-ripping a disc nobody asked about. A person pressing Rip
   *    on a card that says "held" is the ask.
   *
   * `applyBayDecision`'s `start` does the state change, rather than
   * a hand-rolled one — it is the fold that clears the outcome,
   * takes the fingerprint and bumps `startCount`, and a second
   * transcription of it here would be the copy that drifts.
   */
  const startOperatorRip = async (params: {
    drive: ProbedDrive
    base: {
      driveId: string
      bay: number | null
      label: string
    }
    bay: BayState | null
    observation: BayObservation
    name: string | null
  }): Promise<TrayBayResult> => {
    const { base, drive } = params
    const driveId = base.driveId

    // A drive with a tray command stuck inside the kernel cannot
    // read, so a rip started now would only stall. A Rip press is
    // the operator asking for this drive, so it gets the guarded
    // reset, and the rip waits for the next press.
    if (isTrayBlocked(driveId)) {
      return {
        ...base,
        resultKind: "failed",
        detail: await answerForBlockedDrive({
          driveId,
          devPath: drive.address.devPath,
        }),
      }
    }

    // ⚠️ Close the tray first if rip-deck opened it. On this rig a
    // drive with an OPEN tray still reports its disc, so nothing
    // upstream can tell — and `makemkvcon` reading an open tray
    // fails in a way that looks like a bad disc
    // ([decision](../../../../docs/decisions/2026-07-27-tray-memory-beats-disc-presence.md)).
    // `lastTrayCommand` is the only tray knowledge there is, and a
    // held bay has usually been opened at least once by someone
    // trying to un-hold it. The three-layer settle at the top of
    // `runBayRip` covers the spin-up.
    if (params.bay?.lastTrayCommand === "open_bay") {
      const closed = await moveTray({
        driveId,
        action: "close",
        devPath: drive.address.devPath,
      })

      if (!closed.isSuccessful) {
        return {
          ...base,
          resultKind: "failed",
          detail:
            "this bay's tray is open and would not close, so " +
            `there is nothing to read: ${closed.detail}`,
        }
      }

      rememberTrayCommand({ driveId, action: "close" })
    }

    // ⚠️ Asked again, because the close above was awaited. A tray
    // command from another request can have become stuck on this
    // drive in the meantime, and its guarded reset may be running
    // right now. Nothing is awaited between this check and the
    // bay becoming `starting`, so a rip is never started on a
    // drive that is being reset, and a reset is never started on a
    // bay that a rip has just claimed.
    if (isTrayBlocked(driveId)) {
      return {
        ...base,
        resultKind: "failed",
        detail: await answerForBlockedDrive({
          driveId,
          devPath: drive.address.devPath,
        }),
      }
    }

    // The lease, before any state is changed: a bay moved to
    // `starting` that then fails to get a bay would sit claimed
    // with nothing running it.
    if (!input.governor.tryAcquire({ driveId })) {
      return {
        ...base,
        resultKind: "failed",
        detail:
          "every rip bay is busy. Nothing was changed; press " +
          "Rip again when one of the running rips finishes.",
      }
    }

    const jobUuid = randomUUID()

    bays.set(
      driveId,
      applyBayDecision({
        bay:
          params.bay ??
          createBayState({ driveId, atMs: deps.now() }),
        observation: params.observation,
        action: { action: "start" },
        atMs: deps.now(),
        jobUuid,
      }),
    )

    // Now, not at the next tick: the ledger is what a restart
    // reads, and a bay that is `starting` on disk is a bay the
    // next daemon will not adopt as finished.
    persistLedger()

    dispatch({ drive, jobUuid, explicitName: params.name })

    return {
      ...base,
      resultKind: "rip_started",
      detail:
        params.name === null
          ? "reading the disc's own name, then ripping"
          : `ripping as "${params.name}"`,
    }
  }

  /**
   * Every tray the operator asked about, moved and reported.
   *
   * ## Why it re-probes rather than trusting the last tick
   *
   * `/dev/srN` is never identity — it reshuffles on every USB
   * re-enumeration, which is routine on this tower. A tray
   * command resolved from a five-second-old probe is a command
   * that can open the wrong bay, and "the wrong bay" here means
   * a bay that was ripping. The probe is the same watchdog-raced
   * one the poll loop uses, so a wedged bus costs a reported
   * failure rather than a hung button.
   *
   * ## Why the bays are moved in sequence
   *
   * The drives can share upstream USB power. On real hardware,
   * parallel tray-close motors reset the shared bus, disconnected
   * the drives, and killed running rips.
   * A slow report is recoverable; destroyed rips are not.
   * The per-drive watchdog still bounds each move.
   *
   * ⚠️ **This loop is the whole of that protection now.** The same
   * repair also blocked a bulk close outright while any rip ran,
   * and that second guard was later removed
   * ([decision](../../../../docs/decisions/2026-09-11-close-trays-closes-the-safe-bays-during-a-rip.md)):
   * it stopped the button working in the state the owner uses it
   * in, while serial motion was already what fixed the hardware
   * fault. Keep the `await` inside the loop. Moving these presses
   * back into a `Promise.all` re-creates that failure
   * exactly, and now there is nothing above it to catch that.
   */
  const runTrayCommandForRequest = async (params: {
    request: TrayCommandRequest
    requestId?: string | null
  }): Promise<TrayCommandResponsePayload> => {
    const startedAtMs = deps.now()
    const requestId = params.requestId ?? null

    // A command that arrives after `stop()` began must not start
    // anything: the rips are being cancelled and the dispatch
    // pipeline is closed, so a bay moved to `starting` now would
    // sit claimed with nothing running it.
    if (isStopped) {
      return buildTrayCommandResponse({
        request: params.request,
        requestId,
        results: [
          {
            driveId: "",
            bay: null,
            label: "the tower",
            resultKind: "failed",
            detail:
              "Rip Deck is shutting down. Nothing was touched.",
          },
        ],
        startedAtMs,
        finishedAtMs: deps.now(),
      })
    }

    // Its own path: it moves no tray, it acts on the whole tower
    // rather than a set of bays, and it asks every bay one
    // question. Routed before the probe below because it takes its
    // own.
    if (params.request.kind === "power_off") {
      return await runTowerPowerOff({
        request: params.request,
        requestId,
        startedAtMs,
      })
    }

    // Its own path too, and for the same reason: it acts on
    // rip-deck's memory of what is loaded, not on any drawer, so it
    // needs no probe and takes none. Routed before the probe below.
    if (params.request.kind === "clear_loaded") {
      return runClearLoaded({
        requestId,
        startedAtMs,
        target: params.request.target,
      })
    }

    const probed = await probe()

    if (probed === null) {
      return buildTrayCommandResponse({
        request: params.request,
        requestId,
        results: [
          {
            driveId: "",
            bay: null,
            label: "the tower",
            resultKind: "failed",
            detail:
              "sysfs did not answer in time, so no bay could " +
              "be resolved to a device. Nothing was touched.",
          },
        ],
        startedAtMs,
        finishedAtMs: deps.now(),
      })
    }

    // ⚠️ Tower off: an `open_trays` press powers it on and moves no
    // tray this press. "Off" is no drives on the bus — a real,
    // valid state (the rack is powered independently). Only the
    // bulk Open does this; a targeted or close command on an empty
    // bus falls through to the "no bay matches" report below.
    if (
      params.request.kind === "open_trays" &&
      probed.length === 0
    ) {
      input.publishTowerPowerOn?.()

      return buildTrayPowerOnResponse({
        requestId,
        atMs: deps.now(),
      })
    }

    // Observed once per drive, then read twice: by the
    // tower-wide fold below and by the per-bay decision.
    const observationOf = (
      drive: ProbedDrive,
    ): BayObservation => ({
      isDrivePresent: true,
      hasMedia: drive.media.hasMedia,
      sizeSectors: drive.media.sizeSectors,
    })

    // ⚠️ The tower-wide questions, answered HERE because
    // `decideTrayBayAction` is per bay and cannot see the tower.
    // Over the whole probe, never over `candidates` — a targeted
    // command must not change what "the tower" means — and off
    // this same probe, so the answer and the per-bay readings
    // are one snapshot rather than two.
    //
    // Open means every safe tray. Active bays stay quiet while at
    // least one safe tray can still move. If the operator presses
    // again after those trays are open, the active-bay refusal is
    // useful and becomes visible.
    const openScope = "all" as const
    const hasOpenableSafeBay = probed.some((drive) => {
      const bay = bays.get(drive.identity.usbPortPath)
      return (
        bay?.phase !== "starting" &&
        bay?.phase !== "ripping" &&
        bay?.lastTrayCommand !== "open_bay"
      )
    })

    const target =
      "target" in params.request
        ? params.request.target
        : null

    const candidates = [...probed]
      .sort((a, b) => {
        const aSlot = placementOf(a).bay
        const bSlot = placementOf(b).bay

        if (params.request.kind !== "open_trays") {
          return (aSlot ?? 99) - (bSlot ?? 99)
        }

        // Bulk Open starts at the bottom of the tower so each
        // newly opened drawer has no open drawer above it. Unknown
        // drives follow every numbered bay in a stable identity
        // order; probe order is not a physical ordering contract.
        if (aSlot !== null && bSlot !== null) {
          const byDescendingSlot = bSlot - aSlot
          if (byDescendingSlot !== 0)
            return byDescendingSlot
        } else if (aSlot !== null) {
          return -1
        } else if (bSlot !== null) {
          return 1
        }

        const aDriveId = a.identity.usbPortPath
        const bDriveId = b.identity.usbPortPath
        if (aDriveId < bDriveId) return -1
        if (aDriveId > bDriveId) return 1
        return 0
      })
      .filter((drive) =>
        target === null
          ? true
          : isBayTargeted({
              target,
              driveId: drive.identity.usbPortPath,
              bay: placementOf(drive).bay,
            }),
      )

    if (candidates.length === 0) {
      return buildTrayCommandResponse({
        request: params.request,
        requestId,
        results: [
          {
            driveId: "",
            bay: null,
            label: "that bay",
            resultKind: "skipped_not_present",
            detail:
              "no drive on the bus matches that bay or drive " +
              "id right now",
          },
        ],
        startedAtMs,
        finishedAtMs: deps.now(),
        openScope,
      })
    }

    const results: TrayBayResult[] = []

    for (const drive of candidates) {
      const driveId = drive.identity.usbPortPath
      const placement = placementOf(drive)
      const bay = bays.get(driveId) ?? null

      const base = {
        driveId,
        bay: placement.bay,
        // Already `07 - Example BD-X300`. Re-applying the
        // bay prefix here is what produced
        // "06 - 06 - Example BD-X300" out loud.
        label: placement.name,
      }

      // `stop()` began while an earlier bay was being moved. The
      // bays that are left are reported, and none is touched.
      if (isStopped) {
        results.push({
          ...base,
          resultKind: "failed",
          detail:
            "Rip Deck is shutting down, so this bay was not " +
            "touched",
        })
        continue
      }

      const decision = decideTrayBayAction({
        request: params.request,
        bay,
        observation: observationOf(drive),
        openScope,
        hasOpenableSafeBay,
      })

      if (
        decision.action === "skip" ||
        decision.action === "refuse"
      ) {
        if (decision.action === "refuse") {
          // On the daemon's own log too, not only in the
          // MQTT reply: the operator hears the reply, and
          // whoever reads the log tomorrow needs to see
          // that a button came within one branch of
          // destroying a rip.
          console.warn(
            `[tray] ${base.label}: ${decision.detail}`,
          )
        }

        results.push({
          ...base,
          resultKind: decision.resultKind,
          detail: decision.detail,
        })
        continue
      }

      if (decision.action === "rip") {
        results.push(
          await startOperatorRip({
            drive,
            base,
            bay,
            observation: observationOf(drive),
            name:
              params.request.kind === "rip_bay"
                ? params.request.name
                : null,
          }),
        )
        continue
      }

      const result = await moveTray({
        driveId,
        action: decision.action,
        devPath: drive.address.devPath,
      })

      if (!result.isSuccessful) {
        results.push({
          ...base,
          resultKind: "failed",
          detail: result.detail,
        })
        continue
      }

      rememberTrayCommand({
        driveId,
        action: decision.action,
      })

      results.push({
        ...base,
        resultKind:
          decision.action === "close"
            ? "closed"
            : isRipCompleted(bay)
              ? "opened"
              : "opened_not_ripped",
        detail: result.detail,
      })
    }

    return buildTrayCommandResponse({
      request: params.request,
      requestId,
      results,
      startedAtMs,
      finishedAtMs: deps.now(),
      openScope,
    })
  }

  const runBayAction = async (params: {
    driveId: string
    action: BayAction
  }): Promise<{ ok: boolean; msg: string }> => {
    const bay = bays.get(params.driveId)

    if (bay === undefined) {
      return {
        ok: false,
        msg: "That bay is not known to this watcher yet.",
      }
    }

    if (params.action === "clear_quarantine") {
      if (bay.phase !== "quarantined") {
        return {
          ok: false,
          msg: "This bay is not quarantined.",
        }
      }

      bays.set(params.driveId, {
        ...bay,
        phase: "idle",
        outcome: null,
        jobUuid: null,
        startCount: 0,
        isKeepTryingRequested: false,
        updatedAtMs: deps.now(),
      })
      persistLedger()
      handlers.onBayTableChanged?.()

      return {
        ok: true,
        msg: "Quarantine cleared. Rip Deck will inspect this bay on its next poll.",
      }
    }

    if (params.action === "reset_bay") {
      // ⚠️ Not after `stop()` began. The API stays open until the
      // watcher has stopped, and `stop()` does not wait for this
      // reset: it would be a drive taken off the bus by a process
      // that is on its way out.
      if (isStopped) {
        return {
          ok: false,
          msg: "Rip Deck is shutting down. It did not reset this bay.",
        }
      }

      if (
        bay.phase === "starting" ||
        bay.phase === "ripping"
      ) {
        return {
          ok: false,
          msg: "This bay is ripping. Rip Deck did not reset it.",
        }
      }

      const sighting = sightings.get(params.driveId)
      if (
        sighting?.isDrivePresent !== true ||
        sighting.devPath === null
      ) {
        return {
          ok: false,
          msg: "This drive is not present, so Rip Deck cannot reset it.",
        }
      }

      // The guarded reset of a stuck tray command may be running
      // on this drive already (`resetStuckDrive`). A second
      // disconnect on top of it would fail half way and report a
      // fault that is not there.
      if (resettingDriveIds.has(params.driveId)) {
        return {
          ok: false,
          msg: overdueResetDriveIds.has(params.driveId)
            ? "Rip Deck started to reset this drive's USB connection, and that reset has not finished. Turn the drive off and on again."
            : "Rip Deck is already resetting this drive's USB connection. Try again in a few seconds.",
        }
      }

      const resetDrive = deps.resetDrive ?? resetUsbDrive

      // Marked for as long as this reset runs. The mark is what
      // stops the guarded reset starting on top of this one, and
      // what stops a tray command or a rip being sent to a drive
      // that is off the bus (`isTrayBlocked`).
      resettingDriveIds.add(params.driveId)

      try {
        await resetDrive({
          driveId: params.driveId,
          kernelName: basename(sighting.devPath),
        })
        noteOwnResetEnded(params.driveId)
      } finally {
        resettingDriveIds.delete(params.driveId)
      }

      bays.set(
        params.driveId,
        createBayState({
          driveId: params.driveId,
          atMs: deps.now(),
        }),
      )
      persistLedger()
      handlers.onBayTableChanged?.()

      return {
        ok: true,
        msg: "This bay was reset. Rip Deck will inspect it again on the next poll.",
      }
    }

    if (params.action === "retry_in_another_drive") {
      return {
        ok: false,
        msg: "Move the disc to another bay, then press Rip there. Rip Deck cannot move a disc between drives.",
      }
    }

    const controller = controllers.get(params.driveId)

    if (controller === undefined) {
      return {
        ok: false,
        msg: "This bay has no running rip to control.",
      }
    }

    if (params.action === "keep_trying") {
      if (bay.stall?.isAbandoning === true) {
        return {
          ok: false,
          msg: "The stall watchdog is already stopping this rip. It cannot be kept going.",
        }
      }

      bays.set(params.driveId, {
        ...bay,
        isKeepTryingRequested: true,
        updatedAtMs: deps.now(),
      })
      persistLedger()
      handlers.onBayTableChanged?.()

      return {
        ok: true,
        msg: "Rip Deck will keep trying until you cancel it or the rip finishes.",
      }
    }

    const settlement = settlements.get(
      params.driveId,
    )?.promise
    controller.abort()

    if (settlement !== undefined) await settlement

    if (params.action === "give_up") {
      return {
        ok: true,
        msg: "Rip cancelled. Its partial output was kept for you to review or remove.",
      }
    }

    // Cancel is also an explicit operator request to get the disc back. The
    // tray move occurs only AFTER the rip's abort path has landed, so it uses
    // the normal tray command and never opens a drive a job still owns.
    const report = await runTrayCommandForRequest({
      request: {
        kind: "open_bay",
        target: { driveId: params.driveId },
      },
    })

    const isOpened =
      report.counts.opened +
        report.counts.opened_not_ripped >
      0

    return {
      ok: isOpened,
      msg: isOpened
        ? "Rip cancelled and tray opened."
        : `Rip cancelled, but the tray did not open: ${report.message}`,
    }
  }

  return {
    tickNow,
    runTrayCommand: runTrayCommandForRequest,
    runBayAction,

    stop: async () => {
      isStopped = true
      pollSubscription.unsubscribe()

      // ⚠️ Before anything is awaited. A tray command in flight
      // would otherwise hold its caller for the rest of a
      // 20-second watchdog, and a container runtime sends
      // SIGKILL after ten.
      shutdown.abort()

      // Cancel rather than abandon: E5 says no orphaned rippers,
      // and `runRipJob` escalates SIGTERM to SIGKILL on its own.
      for (const controller of controllers.values()) {
        controller.abort()
      }

      // Completing the subject is what lets `mergeMap` finish:
      // it waits for every rip already in flight, which is the
      // "and wait for them to land" half of the contract.
      dispatches.complete()

      // Each tray move lets go within its kill grace, and resets
      // a stuck drive itself on the way out (`moveTray`). Bounded
      // all the same: a tray child is never allowed to be the
      // reason this function does not return.
      await firstValueFrom(
        from(
          Promise.allSettled([...trayMovesInFlight]),
        ).pipe(
          map(() => undefined),
          raceWith(
            unrefTimeout<undefined>({
              delayMs:
                input.stuckTray?.stopWaitMs ??
                TRAY_TUNING.killGraceMs +
                  WATCHER_TUNING.stuckTrayResetTimeoutMs +
                  WATCHER_TUNING.stuckTrayExitGraceMs,
              value: undefined,
            }),
          ),
        ),
      )

      // NOW, and not after the rips: a rip may take its whole
      // termination grace to land, and a drive that is still
      // stuck when the runtime's SIGKILL arrives leaves a
      // container that cannot stop. A bay that a rip owns is
      // refused here and handled below.
      const refused = await releaseStuckTrays()

      await dispatchesSettled

      // And the verdicts of rips cancelled earlier, whose waits
      // the shutdown above has ended.
      await waitForDetachedSeals()

      // The rips have landed, so no bay is `ripping` any more.
      if (refused.size > 0) await releaseStuckTrays(refused)
    },

    getBays: () =>
      [...bays.values()].sort((a, b) =>
        a.driveId.localeCompare(b.driveId),
      ),

    getBaySightings: () =>
      [...sightings.values()].sort((a, b) =>
        a.driveId.localeCompare(b.driveId),
      ),

    getUsbStability: () => usbStability,

    getLoadedDiscs: () => loadedDiscsNow(),
  }
}
