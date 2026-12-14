import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { basename } from "node:path"
import { createInterface } from "node:readline"
import {
  type MakemkvDriveEvent,
  type MakemkvEvent,
  parseMakemkvLine,
} from "@mux-magic/tools"
import type { JobProgress } from "@rip-deck/contracts"
import {
  readPhysicalHubChain,
  readScsiGenericPath,
} from "../drives/sysfs.ts"
import {
  type DisconnectWindow,
  type DriveDisconnect,
  type LostDriveTracker,
  NO_LOST_DRIVE,
  settleDisconnect,
  sharedDisconnectWindow,
  trackLostDrive,
  untilAborted,
} from "../health/disconnectWindow.ts"
import { copyStageIoErrorDelta } from "../health/featureVector.ts"
import { evaluateJobHealth } from "../health/jobVerdict.ts"
import { refreshHealthGate } from "../health/publish.ts"
import { createSampleStore } from "../health/sampleStore.ts"
import {
  checkFreeSpace,
  finaliseDestination,
  type PreparedDestination,
  pathExists,
  prepareDestination,
} from "./destination.ts"
import { verifyDiscIndex } from "./discIndex.ts"
import {
  createNullEventLog,
  type EventLog,
} from "./eventLog.ts"
import {
  countLine,
  createHeartbeat,
  ensureStateDir,
  flushHeartbeat,
} from "./heartbeat.ts"
import {
  type Liveness,
  startLivenessWatchdog,
} from "./liveness.ts"
import { applyMakemkvPrivacySettings } from "./makemkvPrivacySettings.ts"
import { parseProcStartTime } from "./orphan.ts"
import {
  createRipObservations,
  observeOutcomeEvent,
  type RipObservations,
  type RipSummary,
  type RipTermination,
  summariseRip,
} from "./outcome.ts"
import {
  createProgressTracker,
  observeEvent,
} from "./progress.ts"
import {
  buildInnerKillArgs,
  buildRipArgs,
  buildRipInvocation,
  hashArgv,
  type MakemkvCommand,
  type RipIsolation,
  resolveRipIsolation,
} from "./ripCommand.ts"
import { buildRipContext, startSampler } from "./sampler.ts"
import { verifyBackupStructure } from "./verifyBackup.ts"

/**
 * One rip, start to finish.
 *
 * This function IS the per-drive child's whole job. Everything
 * that touches the device happens here and nowhere else, which
 * is the architectural rule the project is built around: a drive
 * wedged in D-state must cost exactly one process, not the
 * monitoring of the other eight drives and the API along with it
 * (E2). One stray synchronous device call in the parent
 * reintroduces precisely the failure this design exists to
 * prevent, so it needs review discipline as much as code.
 */

/** How long a killed child gets to exit before SIGKILL. */
export const TERMINATION_GRACE_MS = 10_000

/**
 * How much of makemkvcon's stderr a result keeps, in characters.
 *
 * The TAIL is kept, as ddrescue's and cyanrip's are: the last
 * words say why it stopped.
 */
export const STDERR_TAIL_CHARS = 16384

export type RipJobInput = {
  driveId: string
  /** Ephemeral, resolved immediately before the spawn. */
  devPath: string
  /**
   * MakeMKV's disc index for `devPath`, because `backup` takes
   * no device-scoped source. Checked against MakeMKV's own DRV
   * table once the rip starts — see `verifyDiscIndex`.
   *
   * Ignored when the rip is isolated: an index resolved against
   * the whole bus means nothing inside a container that can see
   * one drive.
   */
  discIndex: number
  /** Unique per job; also names the incomplete directory. */
  jobUuid: string
  /** Capacity of the disc, from sysfs. Drives ETA and preflight. */
  discBytes: number
  /** Dataset the finished rip lands in, as WE see it. */
  destinationRoot: string
  /**
   * The same dataset as makemkvcon sees it, when its filesystem
   * view differs from ours. Omit when they share one.
   */
  innerDestinationRoot?: string
  /** Final folder name, per requirement B2. */
  folderName: string
  /** Where heartbeats and job state live. */
  stateDir: string
  makemkv: MakemkvCommand
  /** MakeMKV read cache for this independent rip, in MiB. */
  cacheMb?: number
  /**
   * Run this rip in a container that can see only `devPath`.
   *
   * Optional, and resolved from the environment when omitted —
   * deliberately, so that turning isolation on is a deployment
   * change rather than a code change, and so the callers that
   * predate it keep working untouched. A daemon that grows real
   * config should pass it explicitly; the parameter is already
   * here for that.
   *
   * Pass `null` to force isolation off regardless of the
   * environment.
   */
  isolation?: RipIsolation | null
  /**
   * Raw robot-mode capture.
   *
   * Optional and off by default, but the first real rip proved
   * why it should usually be on: the answer to "why did this
   * fail" had gone to a closed pipe, and recovering it cost a
   * second full rip.
   */
  eventLog?: EventLog
  /** Operator has answered "keep trying" (D4). */
  isKeepTryingRequested?: () => boolean
  /** Cancels the rip cleanly (E5). */
  signal?: AbortSignal
  /**
   * Fires when the daemon stops. A cancel alone lets a lost
   * drive's verdict wait for its event to close; this ends that
   * wait, so no timer keeps the daemon running.
   */
  shutdownSignal?: AbortSignal
  /**
   * Where lost drives are remembered across rips, so one hub
   * event is judged as one. Defaults to the daemon's shared one.
   */
  disconnectWindow?: DisconnectWindow
  /**
   * Reads the drive's hubs as physical hubs. Defaults to sysfs;
   * a test passes its own.
   */
  readPhysicalHubChain?: (
    usbPortPath: string,
  ) => Promise<string[]>
}

export type RipJobHandlers = {
  onSpawn?: (claim: {
    pid: number
    startTimeTicks: number | null
    argvHash: string
    incompletePath: string
  }) => void
  onProgress?: (progress: JobProgress) => void
  onLiveness?: (liveness: Liveness) => void
  onEvent?: (event: MakemkvEvent) => void
}

export type RipJobResult = RipSummary & {
  termination: RipTermination
  exitCode: number | null
  /**
   * Another drive of this rip's disconnect event reported an
   * expired MakeMKV key, as the event said when this job was
   * sealed. MakeMKV has one key, so this bay's way back is the
   * key first too, and the bay's own outcome says so after a
   * restart, when the live alert is gone. Absent when unknown.
   */
  hasPeerKeyExpired?: boolean
  observations: RipObservations
  /** Kernel I/O errors counted while disc data was copied. */
  kernelIoErrorCount: number
  progress: JobProgress
  /** Where the rip ended up, on success. */
  destinationPath: string | null
  /**
   * Partial output that was KEPT, on failure.
   *
   * Deliberately not deleted. A rip that failed at 90% is worth
   * far more than the disk space it occupies, and requirement D4
   * says to offer "keep trying" rather than only auto-abort —
   * which is impossible if we have already thrown the bytes
   * away. Cleanup is the operator's "give up", not ours.
   */
  incompletePath: string | null
  /** The intended name was taken; a human must reconcile. */
  hasCollision: boolean
  /**
   * The device MakeMKV actually opened, when it was not ours.
   *
   * Non-null only alongside `failureReason: "wrong_drive"`. Kept
   * because "the index moved" is unactionable on its own — what
   * the operator needs is which bay it moved to.
   */
  wrongDriveDevPath: string | null
  /**
   * Why the structural check failed, in plain language.
   *
   * Null when the check passed, or when it never ran (a
   * non-zero exit, a termination we caused).
   *
   * ⚠️ **This used to be computed and thrown away**, and the
   * cost was measured: `empty_output` on its own says a backup
   * produced nothing, which is the same sentence for "the
   * destination is not there", "the output is a file with no
   * ISO9660 signature in it" and "only part of the disc
   * landed". Those want three different actions, and once
   * the bare reason cost a full investigation before
   * anybody could say which of them had happened.
   * `verifyBackupStructure` already writes the sentence.
   */
  verificationFailure: string | null
  /**
   * The last `STDERR_TAIL_CHARS` of the child's stderr.
   *
   * Robot mode puts everything useful on stdout, so stderr is
   * usually empty — which is exactly why it is worth keeping.
   * When makemkvcon fails to start at all (missing key, missing
   * binary, no permission on the device) the reason appears
   * here and nowhere else.
   */
  stderr: string
}

export const runRipJob = async (
  input: RipJobInput,
  handlers: RipJobHandlers = {},
): Promise<RipJobResult> => {
  // --- Preflight, before anything is spawned. --------------
  // MakeMKV's update check and dump submission go off before
  // anything else, and a failure to turn them off stops the rip
  // here, before a folder is made or a drive is touched.
  await applyMakemkvPrivacySettings()

  // Running out of room mid-rip wastes the entire read, and the
  // disc's size is known up front, so there is no excuse.
  const space = await checkFreeSpace({
    rootPath: input.destinationRoot,
    discBytes: input.discBytes,
  })

  // A cancel during the check wins over its answer. Either way
  // the rip ends here, so its log is closed here.
  if (
    input.signal?.aborted === true ||
    !space.hasEnoughSpace
  ) {
    await input.eventLog?.close().catch(() => {})

    return withoutChild(
      input,
      input.signal?.aborted === true
        ? "cancelled_by_operator"
        : "insufficient_space",
    )
  }

  await ensureStateDir(input.stateDir)

  const prepared = prepareDestination({
    rootPath: input.destinationRoot,
    folderName: input.folderName,
    jobUuid: input.jobUuid,
    innerRootPath: input.innerDestinationRoot,
  })

  return await superviseChild(input, handlers, prepared)
}

/**
 * Seals of cancelled lost-drive rips that wait for their event to
 * close after the rip has returned.
 */
const detachedSeals = new Set<Promise<unknown>>()

/**
 * Wait for every seal a cancel left running. The daemon calls it
 * on stop, after the shutdown signal has ended their waits, so a
 * job's verdict is written before the process exits.
 */
export const waitForDetachedSeals =
  async (): Promise<void> => {
    await Promise.allSettled([...detachedSeals])
  }

/** A rip that ended before makemkvcon was spawned. */
const withoutChild = (
  input: RipJobInput,
  termination:
    | "insufficient_space"
    | "cancelled_by_operator",
): RipJobResult => {
  const observations = createRipObservations()

  return {
    ...summariseRip({
      observations,
      exitCode: null,
      termination,
    }),
    termination,
    exitCode: null,
    observations,
    kernelIoErrorCount: 0,
    progress: createProgressTracker({
      discBytes: input.discBytes,
      startedAtMs: Date.now(),
    }).progress,
    destinationPath: null,
    incompletePath: null,
    hasCollision: false,
    wrongDriveDevPath: null,
    verificationFailure: null,
    stderr: "",
  }
}

const superviseChild = async (
  input: RipJobInput,
  handlers: RipJobHandlers,
  prepared: PreparedDestination,
): Promise<RipJobResult> => {
  const startedAtMs = Date.now()
  // The same moment on the monotonic clock: a disconnect event
  // that began before this job started cannot include it.
  const startedAtMonoMs = performance.now()

  // Per-rip device isolation, when the deployment supplies it.
  // `backup` re-enumerates the whole bus no matter what we ask
  // of it, so the only way to stop a wedged sibling delaying this
  // rip is to make the sibling structurally invisible.
  // Resolved fresh, immediately before the spawn, for the same
  // reason the disc index is: sgN renumbers on USB
  // re-enumeration exactly like srN.
  const scsiGenericPath = await readScsiGenericPath(
    basename(input.devPath),
  )

  // Read now, while the drive and its hubs are present: a hub
  // that drops takes its ports out of sysfs, and a lost drive is
  // grouped with its siblings by this chain.
  const physicalHubChain = await (
    input.readPhysicalHubChain ?? readPhysicalHubChain
  )(input.driveId).catch(() => undefined)

  const invocation = buildRipInvocation({
    scsiGenericPath,
    makemkv: input.makemkv,
    isolation:
      input.isolation === undefined
        ? resolveRipIsolation(process.env)
        : input.isolation,
    devPath: input.devPath,
    jobUuid: input.jobUuid,
    discIndex: input.discIndex,
  })

  const ripArgs = buildRipArgs({
    discIndex: invocation.discIndex,
    outputPath: prepared.incompleteInnerPath,
    cacheMb: input.cacheMb,
  })

  const argv = [
    ...invocation.makemkv.prefixArgs,
    ...ripArgs,
  ]

  let tracker = createProgressTracker({
    discBytes: input.discBytes,
    startedAtMs,
  })
  let observations = createRipObservations()
  let heartbeat = createHeartbeat({
    stateDir: input.stateDir,
    jobUuid: input.jobUuid,
  })

  // Feed the health engine while the rip runs.
  //
  // On by default, for the same reason raw capture is: when
  // this was written every HEALTH_THRESHOLDS value was
  // still invented, because nothing had produced the data
  // that would let anyone tune them. An opt-in corpus is a corpus
  // nobody has.
  //
  // `readRipContext` is a PULL closure over the `let tracker`
  // binding rather than a push from the progress path, so the rip
  // loop never has to know a sampler exists — and a sampler fault
  // cannot wedge the rip.
  const sampleStore = await createSampleStore({
    stateDir: input.stateDir,
    jobUuid: input.jobUuid,
  })

  // Cancelled while this rip was still starting, before its abort
  // listener exists: the cancel would never reach the child. No
  // await from here to the spawn, so none can be missed after it.
  if (input.signal?.aborted === true) {
    await sampleStore.close().catch(() => {})
    await input.eventLog?.close().catch(() => {})

    return withoutChild(input, "cancelled_by_operator")
  }

  const sampler = startSampler({
    driveId: input.driveId,
    kernelName: basename(input.devPath),
    jobId: input.jobUuid,
    discBytes: input.discBytes,
    startedAtMs,
    store: sampleStore,
    readRipContext: () =>
      buildRipContext({
        tracker,
        nowMs: Date.now(),
        readErrorCount: observations.readErrorCount,
      }),
  })

  // Set as soon as we decide to stop it ourselves, so the exit
  // is attributed to the real cause rather than the exit code
  // the kill produces.
  let termination: RipTermination = "exited"

  const child = spawn(invocation.makemkv.command, argv, {
    // stdin is CLOSED, not inherited. A makemkvcon that decides
    // to ask a question must fail fast rather than inherit a
    // terminal and block forever holding the drive.
    stdio: ["ignore", "pipe", "pipe"],
  })

  const argvHash = hashArgv([
    invocation.makemkv.command,
    ...argv,
  ])

  child.once("spawn", () => {
    void readStartTimeTicks(child.pid).then(
      (startTimeTicks) =>
        handlers.onSpawn?.({
          pid: child.pid ?? -1,
          startTimeTicks,
          argvHash,
          incompletePath: prepared.incompletePath,
        }),
    )
  })

  let isStopping = false

  /**
   * Stop the child once, attributing the real cause.
   *
   * `reason: "exited"` means "kill it, but let the event stream
   * explain why" — used for the interactive-prompt case, where
   * the prompt itself is a more precise failure than any
   * termination label.
   */
  const stop = (reason: RipTermination) => {
    if (isStopping) return
    isStopping = true

    if (reason !== "exited") termination = reason

    signalRip({
      child,
      invocation,
      jobUuid: input.jobUuid,
      signal: "TERM",
    })

    // SIGTERM is the polite ask. A makemkvcon blocked in a
    // device read will not answer it, and E5 says no orphaned
    // processes — so the escalation is not optional.
    const killTimer = setTimeout(() => {
      signalRip({
        child,
        invocation,
        jobUuid: input.jobUuid,
        signal: "KILL",
      })
    }, TERMINATION_GRACE_MS)

    killTimer.unref()
  }

  const onAbort = () => stop("cancelled_by_operator")
  input.signal?.addEventListener("abort", onAbort, {
    once: true,
  })

  // --- Liveness, on wall clock, independent of messages. ---
  // Requirement D3: the `sr` layer retries long before MakeMKV's
  // error counter moves, so a timer is the only honest detector.
  const stopWatchdog = startLivenessWatchdog({
    startedAtMs,
    readActivity: () => ({
      lastForwardProgressAtMs:
        tracker.lastForwardProgressAtMs,
      lastEventAtMs: tracker.lastEventAtMs,
    }),
    isKeepTryingRequested: input.isKeepTryingRequested,
    onLiveness: handlers.onLiveness,
    onAbandon: () => stop("stall_timeout"),
  })

  // --- Parse stdout. ---------------------------------------
  const stdout = createInterface({ input: child.stdout })

  // `backup` re-scans the bus and re-emits the whole DRV table
  // before reading a byte, so the drive it actually opened is
  // knowable while it is still free to abort. Collected here and
  // checked once, because a stale disc index would otherwise rip
  // the wrong bay silently.
  //
  // Under isolation the table has one row and the check is very
  // nearly tautological. **It stays anyway**, for three reasons:
  // it costs nothing on a stream we are already parsing; it is
  // the only thing that catches a wrong `--device` or an
  // enumeration that does not number a lone drive 0 (assumed, not
  // measured — see ISOLATED_DISC_INDEX); and the error it guards
  // against is unrecoverable by inspection. A rip of the wrong
  // bay into the right folder name looks exactly like a good rip
  // forever after.
  const drvRows: MakemkvDriveEvent[] = []
  let isDriveVerified = false
  let wrongDriveDevPath: string | null = null
  // When this rip first saw its drive gone, and whether the
  // window knows its key expired. Recorded at once, not when the
  // rip ends (`trackLostDrive`).
  let lostDrive: LostDriveTracker = NO_LOST_DRIVE
  const disconnectWindow =
    input.disconnectWindow ?? sharedDisconnectWindow
  const toDisconnect = (
    atMs: number,
    atMonoMs: number,
  ): DriveDisconnect => ({
    driveId: input.driveId,
    usbPortPath: input.driveId,
    atMs,
    atMonoMs,
    jobId: input.jobUuid,
    jobStartedAtMonoMs: startedAtMonoMs,
    ...(physicalHubChain === undefined
      ? {}
      : { physicalHubChain }),
  })

  const eventLog = input.eventLog ?? createNullEventLog()

  stdout.on("line", (line) => {
    if (line.trim() === "") return

    // Raw, before parsing — a capture that has already been
    // through our parser cannot prove our parser right.
    eventLog.write(line)

    const atMs = Date.now()
    const event = parseMakemkvLine(line)

    if (event.type === "DRV" && !isDriveVerified) {
      drvRows.push(event)

      const verdict = verifyDiscIndex({
        drives: drvRows,
        discIndex: invocation.discIndex,
        expectedDevPath: input.devPath,
      })

      if (verdict !== null) {
        isDriveVerified = true

        if (!verdict.isMatch) {
          wrongDriveDevPath = verdict.actualDevPath
          stop("wrong_drive")
        }
      }
    }

    tracker = observeEvent({ tracker, event, atMs })

    // Once MakeMKV is known to have opened another drive, what it
    // says next is about that drive's disc, not this bay's. The
    // raw log above keeps it; the outcome must not.
    if (wrongDriveDevPath === null) {
      observations = observeOutcomeEvent({
        observations,
        event,
      })

      lostDrive = trackLostDrive({
        tracker: lostDrive,
        window: disconnectWindow,
        toDisconnect,
        isDriveGone:
          observations.driveDisappearedErrorCount > 0,
        hasKeyExpired: observations.hasKeyExpired,
        hasVolumeKeyUnknown:
          observations.hasVolumeKeyUnknown,
        atMs,
        monoMs: performance.now(),
      })
    }

    const counted = countLine({ heartbeat, atMs })
    heartbeat = counted.heartbeat

    if (counted.isFlushDue) {
      // Never let a diagnostic write abort a running rip.
      void flushHeartbeat(heartbeat, atMs).catch(() => {})
    }

    handlers.onEvent?.(event)
    handlers.onProgress?.(tracker.progress)

    // BOXYESNO: makemkvcon is waiting for an answer that a robot
    // pipe will never supply. It will sit there holding the
    // drive forever, so this is a hang by another name — kill it
    // and keep the question, which is the one piece of
    // information that explains an otherwise silent wedge.
    if (observations.interactivePrompt !== null)
      stop("exited")
  })

  let stderr = ""
  // A decoder across chunks, so a character split between two
  // reads is not mangled.
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    // Bounded: a broken makemkvcon can emit stderr indefinitely
    // and this must not become the reason a long rip runs a host
    // out of memory. And keeping the TAIL: the head of a chatty
    // run is noise, and its final error is the reason it failed.
    stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS)
  })

  const exitCode = await new Promise<number | null>(
    (resolve) => {
      child.once("error", () => resolve(null))
      child.once("close", (code) => resolve(code))
    },
  )

  stopWatchdog()
  // The child is gone, so the drive is no longer being read.
  // Samples taken during the structure check or a settle wait
  // would describe nothing this job did.
  sampler.freeze()
  input.signal?.removeEventListener("abort", onAbort)
  stdout.close()

  await flushHeartbeat(heartbeat, Date.now()).catch(
    () => {},
  )

  // Backup mode has no title count, so completion is proven by
  // the dataset rather than by anything makemkvcon said. Only
  // worth the tree walk when the run otherwise looks clean: a
  // lost drive, or a disc MakeMKV could not decrypt, fails the
  // rip whatever the walk finds, and the card must not add that
  // nothing was written.
  const verification =
    termination === "exited" &&
    exitCode === 0 &&
    observations.driveDisappearedErrorCount === 0 &&
    !observations.hasVolumeKeyUnknown
      ? await verifyBackupStructure({
          path: prepared.incompletePath,
          discBytes: input.discBytes,
        }).catch(() => null)
      : null

  const summary = summariseRip({
    observations,
    exitCode,
    termination,
    mode: "backup",
    hasVerifiedStructure: verification?.isVerified ?? false,
  })

  // Only when the check ran AND said no. A `null` verification
  // means it never ran, and reporting "nothing was written" for
  // a rip we killed ourselves would be a claim about a dataset
  // nobody looked at.
  const verificationFailure =
    verification === null || verification.isVerified
      ? null
      : verification.reason

  // Close the feature vector BEFORE the success branch, so a
  // FAILED rip is sampled too. A rip that went badly is the more
  // valuable row of the two — every assertion in the current
  // corpus is about a healthy disc.
  //
  // The engine runs here, on the real path, for every job. What
  // it does NOT do is decide anything: its answer is written to
  // `<uuid>.verdict.json` beside the vector it judged, and is
  // stamped onto `outcome.verdictKind` only once the gate in
  // `health/publish.ts` has counted enough corpus to open. That
  // gate counts `*.features.json` in the state directory, so it
  // needs no flag flipped by hand and cannot go stale. Running
  // the engine before it opens is the point: the wiring is
  // already proven on the day the corpus arrives, and every
  // historical job can be asked "what would the engine have
  // said" without a re-rip.
  //
  // `verdictKind: null` is the caller's own answer — `runRipJob`
  // computes no verdict of its own, and never one that could
  // upgrade a rip `isRipSuccessful` already failed.
  //
  // Seal the job: its feature vector and verdict, its log's
  // result line, and the gate's count.
  const seal = async (
    placement: ReturnType<DisconnectWindow["placementOf"]>,
  ) => {
    const disconnectPeers = placement.peers
    // The chain the alert grouped this drive by, so a replay
    // groups it the same way; the one read at start otherwise.
    const savedHubChain =
      placement.physicalHubChain ?? physicalHubChain

    const featureVector = await sampler.stop(
      {
        isSuccessful: summary.isSuccessful,
        failureReason: summary.failureReason,
        exitCode,
        verdictKind: null,
        hasDriveDisappeared: summary.hasDriveDisappeared,
        hasKeyExpired: summary.hasKeyExpired,
        hasVolumeKeyUnknown: summary.hasVolumeKeyUnknown,
        // Saved with the job, so a replay of this vector reaches
        // the same hub verdict the live rip does.
        ...(disconnectPeers.length > 0
          ? { disconnectPeers }
          : {}),
        ...(summary.hasDriveDisappeared &&
        savedHubChain !== undefined
          ? { physicalHubChain: savedHubChain }
          : {}),
      },
      (vector) =>
        evaluateJobHealth({
          vector,
          evidence: {
            // The one thing the vector cannot carry: it keeps a
            // read-error count, and scratch-vs-dirt is a question
            // about WHERE the errors were.
            errorLbas: observations.errorLbas,
            // A lost drive, an expired key, and the drives that
            // left with this one need no field here: the vector's
            // outcome carries them, and the engine reads them from
            // there, as a replay of the saved vector does.
            usbPortPath: input.driveId,
          },
        }),
      // The samples stopped when the child closed, and the last one
      // may predate MakeMKV's last read error.
      { readErrorCount: observations.readErrorCount },
    )

    eventLog.write(
      "[rip-deck] " +
        `result=${summary.isSuccessful ? "completed" : "failed"} ` +
        `reason=${summary.failureReason ?? "none"} ` +
        `termination=${termination} ` +
        `exit=${String(exitCode)} ` +
        `kernel_io_errors=${String(featureVector.ioErrorTotalDelta)} ` +
        `makemkv_read_errors=${String(observations.readErrorCount)} ` +
        `makemkv_drive_disappeared_errors=${String(observations.driveDisappearedErrorCount)}`,
    )
    await eventLog.close()

    // This rip just added a row to the corpus, which is the only
    // event that can move the gate. Re-count now rather than on a
    // timer: the count changes once per rip and never otherwise,
    // and the dashboard reads the answer synchronously.
    //
    // Swallowed for the same reason every other write on this path
    // is. A `readdir` that fails must cost the gate one refresh,
    // never a finished rip its result.
    await refreshHealthGate({
      stateDir: input.stateDir,
    }).catch(() => null)

    return featureVector
  }

  // A lost drive waits for its siblings: the other drives under
  // a hub that reset are still logging their first "No such
  // device" line, and the verdict should see them. It waits
  // until its event can take no more drives, so it is judged
  // with the drives the alert names. A cancel does not cut that
  // wait short: the rip ends at once, and the job is sealed and
  // judged when its event closes. A daemon shutdown does: the job
  // is then judged with the drives recorded so far.
  const sealing = summary.hasDriveDisappeared
    ? settleDisconnect({
        window: disconnectWindow,
        disconnect: {
          ...toDisconnect(
            lostDrive.lostAtMs ?? Date.now(),
            lostDrive.lostAtMonoMs ?? performance.now(),
          ),
          // So the tower alert does not tell this bay to rip again
          // before the key is refreshed, or before the key
          // database is updated.
          hasKeyExpired: summary.hasKeyExpired,
          hasVolumeKeyUnknown: summary.hasVolumeKeyUnknown,
        },
        lostAtMonoMs: lostDrive.lostAtMonoMs,
        signal: input.shutdownSignal,
      }).then(seal)
    : seal({ physicalHubChain: undefined, peers: [] })
  // A shutdown ends the wait, so the seal is awaited then, and
  // the daemon stops only once the job is judged.
  const featureVector = summary.hasDriveDisappeared
    ? await untilAborted(sealing, input.signal).then(
        (vector) =>
          vector === null &&
          input.shutdownSignal?.aborted === true
            ? sealing
            : vector,
      )
    : await sealing

  // Cancelled while it waited: still sealing, and tracked so a
  // daemon stop can wait for it. A failure there costs the
  // verdict, never the rip.
  if (featureVector === null) {
    const detached = sealing
      .catch(() => null)
      .finally(() => detachedSeals.delete(detached))

    detachedSeals.add(detached)
  }
  // Not sealed yet only for a lost drive, whose card leaves out
  // the kernel's count anyway.
  const kernelIoErrorCount =
    featureVector === null
      ? 0
      : copyStageIoErrorDelta(featureVector.stages)

  // --- Land it, or keep the partial output. ----------------
  if (!summary.isSuccessful) {
    // Only claim partial output when there IS some. `makemkvcon`
    // owns the creation of this directory now, so a rip that
    // failed before the backup began leaves no trace — and D4's
    // promise ("a killed rip keeps what it wrote") must not turn
    // into a path the operator cannot find.
    const hasPartialOutput = await pathExists(
      prepared.incompletePath,
    )

    return {
      ...summary,
      termination,
      exitCode,
      // What the seal saw, or what the event knows now: a peer
      // can report it after this job was placed, while the seal
      // still writes, or before a cancel returns unsealed.
      hasPeerKeyExpired:
        featureVector?.outcome.disconnectPeers?.some(
          (peer) => peer.hasKeyExpired === true,
        ) === true ||
        (summary.hasDriveDisappeared &&
          disconnectWindow
            .listEvents()
            .some(
              (event) =>
                event.drives.some(
                  (drive) => drive.jobId === input.jobUuid,
                ) &&
                event.drives.some(
                  (drive) =>
                    drive.jobId !== input.jobUuid &&
                    drive.hasKeyExpired === true,
                ),
            )),
      observations,
      kernelIoErrorCount,
      progress: tracker.progress,
      destinationPath: null,
      incompletePath: hasPartialOutput
        ? prepared.incompletePath
        : null,
      hasCollision: false,
      wrongDriveDevPath,
      verificationFailure,
      stderr,
    }
  }

  const finalised = await finaliseDestination(prepared)

  return {
    ...summary,
    termination,
    exitCode,
    observations,
    kernelIoErrorCount,
    progress: tracker.progress,
    destinationPath: finalised.path,
    incompletePath: null,
    hasCollision: finalised.hasCollision,
    wrongDriveDevPath: null,
    verificationFailure: null,
    stderr,
  }
}

/**
 * Reach into the container and kill the real makemkvcon.
 *
 * A no-op unless makemkvcon is being run through `docker exec`,
 * which does not proxy signals — killing our child there kills
 * only the client and leaves a makemkvcon holding the drive
 * forever (E5). Verified on real hardware.
 *
 * Under per-rip isolation the outer `docker run` client *does*
 * proxy signals, and `--init` gives them somewhere to land, so
 * this becomes a backstop rather than the mechanism. It is still
 * worth sending: a `docker run` client that has already died
 * (OOM, restarted daemon) leaves a container ripping happily on
 * its own, and `docker exec … pkill -f <uuid>` reaches it.
 *
 * Fire-and-forget: this is a best-effort backstop on top of the
 * signal we already sent, and failing to spawn `docker` must not
 * throw out of a `stop()` that is already handling a problem.
 */
const killInsideContainer = (
  makemkv: MakemkvCommand,
  jobUuid: string,
  signal: "TERM" | "KILL",
): void => {
  if (makemkv.wrapperArgs === null) return

  try {
    spawn(
      makemkv.command,
      buildInnerKillArgs({
        wrapperArgs: makemkv.wrapperArgs,
        jobUuid,
        signal,
      }),
      { stdio: "ignore" },
    ).on("error", () => {})
  } catch {
    // Nothing useful to do — the outer signal has already gone.
  }
}

/**
 * Signal one rip, including the exact per-rip container.
 *
 * `pkill -f <uuid>` matched both MakeMKV and docker-init. On real
 * hardware that left docker-init alive with a zombie child, and
 * Docker could not remove the container because no exit event ever
 * arrived. An isolated job has a stronger identity: its container
 * name. `docker kill --signal … <name>` makes the runtime deliver
 * the signal and account for the container exit. The older wrapper
 * path keeps the UUID-scoped `pkill` because it has no container
 * identity of its own.
 */
const signalRip = (input: {
  child: ReturnType<typeof spawn>
  invocation: ReturnType<typeof buildRipInvocation>
  jobUuid: string
  signal: "TERM" | "KILL"
}): void => {
  input.child.kill(`SIG${input.signal}`)

  const control = input.invocation.containerControl

  if (control === null) {
    killInsideContainer(
      input.invocation.makemkv,
      input.jobUuid,
      input.signal,
    )
    return
  }

  try {
    spawn(
      control.command,
      [
        ...control.args,
        "kill",
        "--signal",
        input.signal,
        control.containerName,
      ],
      { stdio: "ignore" },
    ).on("error", () => {})
  } catch {
    // The outer child signal has already been sent.
  }
}

/**
 * Read the child's start time for the orphan-adoption record.
 *
 * Best effort by design: failing to read it only means this job
 * cannot be adopted after a restart, which is a far better
 * outcome than refusing to start the rip at all.
 */
const readStartTimeTicks = async (
  pid: number | undefined,
): Promise<number | null> => {
  if (pid === undefined) return null

  try {
    return parseProcStartTime(
      await readFile(`/proc/${pid}/stat`, "utf8"),
    )
  } catch {
    return null
  }
}
