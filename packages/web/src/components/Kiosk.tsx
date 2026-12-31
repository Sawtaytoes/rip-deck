import {
  Badge,
  Button,
  ButtonLink,
  Modal,
  ProgressBar,
} from "@charcuterie/ui"
import {
  KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
} from "@rip-deck/contracts"
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeft,
  Check,
  CheckCircle2,
  Circle,
  Disc3,
  Eject,
  Play,
  Power,
  XCircle,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useLocation, useParams } from "react-router"
import { readFixtureName } from "../fixture"
import { trayActionsFor } from "../format"
import { useBayActions } from "../hooks/useBayActions"
import { useRipDeckState } from "../hooks/useRipDeckState"
import { useTrayCommand } from "../hooks/useTrayCommand"
import { kioskBaySummary } from "../kioskFormat"
import type { BayView } from "../types"

function kioskIntentIcon(intent: string, isEmpty = false) {
  if (isEmpty) {
    return (
      <Circle
        aria-hidden="true"
        className="size-4 shrink-0"
      />
    )
  }
  if (intent === "success") {
    return (
      <CheckCircle2
        aria-hidden="true"
        className="size-4 shrink-0"
      />
    )
  }
  if (intent === "warning") {
    return (
      <AlertTriangle
        aria-hidden="true"
        className="size-4 shrink-0"
      />
    )
  }
  if (intent === "danger") {
    return (
      <XCircle
        aria-hidden="true"
        className="size-4 shrink-0"
      />
    )
  }
  return (
    <Disc3 aria-hidden="true" className="size-4 shrink-0" />
  )
}

const bayPath = (bay: BayView) =>
  `/kiosk/bays/${encodeURIComponent(bay.drive_id)}`

const CANCEL_HELP =
  "Cancel stops the rip, keeps its partial output, and opens its tray after the ripper exits."

type CancelTarget = {
  driveId: string
  identity: string
  label: string
  title: string
}

const KIOSK_TRANSIENT_BAY_MS = 12_000

const kioskBayChangeKey = (bay: BayView): string =>
  [
    bay.state.job_id ?? "empty",
    bay.state.state,
    bay.last_tray_command ?? "none",
    bay.disc_size_sectors ?? "none",
    bay.is_present ? "present" : "offline",
  ].join(":")

/**
 * Keep a bay visible briefly after a tray or job transition.
 *
 * The first snapshot deliberately seeds the memory without revealing every
 * idle bay. The kiosk can therefore open on the active work, while a later
 * tray move, completion, or failure still gets a short visible acknowledgement.
 */
const useFocusedKioskBays = (
  bays: BayView[],
): BayView[] => {
  const previousKeys = useRef<Map<string, string> | null>(
    null,
  )
  const [visibleUntil, setVisibleUntil] = useState<
    Map<string, number>
  >(() => new Map())

  useEffect(() => {
    // The query has no tower on its loading render. Do not mistake the first
    // real document for nine simultaneous state changes.
    if (bays.length === 0) {
      previousKeys.current = null
      return
    }

    const nextKeys = new Map(
      bays.map((bay) => [
        bay.drive_id,
        kioskBayChangeKey(bay),
      ]),
    )
    const previous = previousKeys.current
    previousKeys.current = nextKeys

    if (previous === null) return

    const now = Date.now()
    setVisibleUntil((current) => {
      const next = new Map(current)
      let changed = false

      for (const bay of bays) {
        const isActive = kioskBaySummary(bay).isActive
        const didChange =
          previous.get(bay.drive_id) !==
          nextKeys.get(bay.drive_id)

        if (isActive && next.delete(bay.drive_id)) {
          changed = true
        } else if (!isActive && didChange) {
          next.set(
            bay.drive_id,
            now + KIOSK_TRANSIENT_BAY_MS,
          )
          changed = true
        }
      }

      for (const driveId of next.keys()) {
        if (!nextKeys.has(driveId)) {
          next.delete(driveId)
          changed = true
        }
      }

      return changed ? next : current
    })
  }, [bays])

  useEffect(() => {
    if (visibleUntil.size === 0) return

    const now = Date.now()
    const nextExpiry = Math.min(...visibleUntil.values())
    const timeout = window.setTimeout(
      () => {
        const expiryTime = Date.now()
        setVisibleUntil((current) => {
          const next = new Map(
            [...current].filter(
              ([, until]) => until > expiryTime,
            ),
          )
          return next.size === current.size ? current : next
        })
      },
      Math.max(0, nextExpiry - now) + 1,
    )

    return () => window.clearTimeout(timeout)
  }, [visibleUntil])

  const now = Date.now()
  return bays.filter((bay) => {
    if (kioskBaySummary(bay).isActive) return true
    return (visibleUntil.get(bay.drive_id) ?? 0) > now
  })
}

/** Active bays in physical order, with dedicated full-size controls. */
/**
 * The missing-key cause, short enough to sit beside the recovery
 * instruction above everything a small screen can clip. The full
 * lines, with the reason that won and the exit details, follow
 * in the disc box.
 */
const KEY_UNKNOWN_SHORT_CAUSE =
  "MakeMKV does not have this disc's decryption key. The disc is not at fault."

/**
 * A missing-key bay's lines, split into what happened and the
 * one recovery instruction, so the instruction gets its own line
 * that a long hub headline cannot push off a 480×320 screen. The
 * kiosk has no Reset bay button for a failed bay, so the
 * instruction says where that button is. The bay's own line, the
 * one that gives the instruction, leads the cause, so a hub's
 * diagnostics after it are what a small screen clips.
 */
const splitRecovery = (
  lines: string[],
): { cause: string; recovery: string | null } => {
  const instruction = [
    KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
    KEY_DATABASE_RESET_INSTRUCTION,
  ].find((one) => lines.some((line) => line.includes(one)))

  if (instruction === undefined) {
    return { cause: lines.join(" "), recovery: null }
  }

  const text = [
    ...lines.filter((line) => line.includes(instruction)),
    ...lines.filter((line) => !line.includes(instruction)),
  ].join(" ")

  const said = text.includes(
    `${instruction} when the drive is back`,
  )
    ? `${instruction} when the drive is back`
    : instruction

  return {
    cause: text
      .replaceAll(said, "")
      .replace(/\.\s*\./g, ".")
      .trim(),
    recovery: `${said.replace(
      "press Reset bay",
      "press Reset bay on the dashboard",
    )}.`,
  }
}

export const Kiosk = () => {
  const { driveId } = useParams<{ driveId: string }>()
  const { search } = useLocation()
  const fixture = readFixtureName(search)
  const query = useRipDeckState(fixture)
  const {
    run,
    pendingDriveIds,
    isBulkPending,
    lastReport,
    lastError,
  } = useTrayCommand()
  const { runConfirmedAction, actionFor } = useBayActions()
  const [cancelTarget, setCancelTarget] =
    useState<CancelTarget | null>(null)
  const tower = query.data?.ripDeck
  const bays = [...(tower?.bays ?? [])].sort(
    (first, second) =>
      (first.bay ?? 999) - (second.bay ?? 999),
  )
  const focusedBays = useFocusedKioskBays(bays)
  const selected = bays.find(
    (bay) => bay.drive_id === driveId,
  )
  const isOffline =
    query.isError || Boolean(tower?.error) || !tower
  const isReadOnly = isOffline || tower?.is_fake === true
  const summary = selected
    ? kioskBaySummary(selected)
    : null
  const trayActions = selected
    ? [...selected.actions, ...trayActionsFor(selected)]
    : []
  const selectedRip = query.data?.hosts
    .flatMap((host) => host.rips)
    .find(
      (rip) =>
        rip.drive_id === selected?.drive_id &&
        rip.job_uuid === selected?.state.job_id,
    )
  const isTrayPending =
    selected !== undefined &&
    pendingDriveIds.has(selected.drive_id)
  // A disc MakeMKV could not decrypt needs the key database
  // updated first, so the detail says what the card says: the
  // verdict's own words, or, with the publish gate shut, the
  // outcome carried in its evidence.
  const keyUnknown =
    selected?.alert != null &&
    (selected.alert.verdict === "volume_key_unknown" ||
      selectedRip?.has_volume_key_unknown === true)
      ? splitRecovery(
          selected.alert.verdict === "unknown"
            ? selected.alert.evidence
            : [
                selected.alert.message,
                ...selected.alert.evidence,
              ],
        )
      : null
  const targetIdentity = selected
    ? `${selected.drive_id}:${selected.state.job_id ?? "empty"}:${selected.state.state}`
    : ""
  const selectedAction = selected
    ? actionFor(selected.drive_id)
    : undefined
  const isActionPending =
    selectedAction?.status === "pending"
  const isPending = isTrayPending || isActionPending
  const isCancelOffered =
    selected?.actions.includes("cancel") === true
  const reportText =
    selectedAction?.msg ?? lastError ?? lastReport?.message
  const canConfirmCancel =
    cancelTarget !== null &&
    selected !== undefined &&
    cancelTarget.identity === targetIdentity &&
    selected.actions.includes("cancel") &&
    !isReadOnly &&
    !isPending
  // The house label ("4K") is worth a line only when the summary
  // has not already said it — a location never repeats its type.
  const discTypeLabel =
    selectedRip?.disctype_label ?? selected?.state.disctype
  const discTypeLine =
    summary &&
    discTypeLabel &&
    !summary.detail.includes(discTypeLabel)
      ? discTypeLabel
      : null
  const statusMessage = query.isError
    ? "Connection lost — controls unavailable"
    : tower?.error
      ? "Drive state unavailable — controls disabled"
      : !tower
        ? "Connecting to Rip Deck…"
        : tower.is_fake
          ? "Preview — controls disabled"
          : null

  return (
    <main
      className="rip-kiosk"
      data-scheme="dark"
      data-castkit-ready={tower ? "true" : "false"}
    >
      {statusMessage && (
        <div className="rip-kiosk-status" role="status">
          {statusMessage}
        </div>
      )}
      {driveId && !selected && tower && (
        <div className="rip-kiosk-details">
          <p>This bay is no longer available.</p>
          <ButtonLink
            href={`/kiosk${search}`}
            iconStart={
              <ArrowLeft
                aria-hidden="true"
                className="size-4"
              />
            }
            data-castkit-target="kiosk-back"
          >
            Back
          </ButtonLink>
        </div>
      )}
      {selected && summary ? (
        <section
          className="rip-kiosk-details"
          aria-label={`Bay ${selected.bay ?? "?"} controls`}
        >
          <div className="rip-kiosk-heading">
            <h1>
              <Badge
                className="rip-kiosk-number"
                intent={summary.intent}
                appearance="solid"
              >
                {selected.bay ?? "?"}
              </Badge>
              <span className="rip-kiosk-title">
                {summary.title}
              </span>
            </h1>
            <Badge
              className="rip-kiosk-outcome"
              icon={kioskIntentIcon(
                summary.intent,
                summary.isEmpty,
              )}
              intent={summary.intent}
              appearance="soft"
            >
              {summary.status} · {summary.percent}%
            </Badge>
          </div>
          {!summary.isActive && keyUnknown?.recovery && (
            <p className="rip-kiosk-recovery" role="note">
              {KEY_UNKNOWN_SHORT_CAUSE}{" "}
              {keyUnknown.recovery}
            </p>
          )}
          <div className="rip-kiosk-disc">
            {selectedRip?.poster ? (
              <img
                className="rip-kiosk-poster"
                src={selectedRip.poster}
                alt={`Poster for ${selected.state.title ?? "this disc"}`}
              />
            ) : (
              <div className="rip-kiosk-poster rip-kiosk-no-poster">
                No artwork
              </div>
            )}
            <div className="rip-kiosk-disc-info">
              <p className="rip-kiosk-meta">
                {summary.detail || "No disc information"}
              </p>
              {discTypeLine && <p>{discTypeLine}</p>}
              {/* A read error must not hide what happened, so the
                  cause comes first. */}
              {selected.state.read_error_count > 0 &&
                keyUnknown !== null && (
                  <p>{keyUnknown.cause}</p>
                )}
              <p>
                {selected.state.read_error_count > 0
                  ? `${selected.state.read_error_count} read errors`
                  : summary.isActive
                    ? "No read errors"
                    : (selected.outcome_detail ??
                      keyUnknown?.cause)}
              </p>
              <ProgressBar
                label={`Bay ${selected.bay ?? "?"} progress`}
                value={summary.percent}
                intent={summary.intent}
                size="lg"
              />
            </div>
          </div>
          <div
            className="rip-kiosk-actions"
            data-has-cancel={
              isCancelOffered ? "true" : "false"
            }
          >
            <Button
              size="lg"
              iconStart={
                <Eject
                  aria-hidden="true"
                  className="size-5"
                />
              }
              isDisabled={
                isReadOnly ||
                isPending ||
                !trayActions.includes("open_bay")
              }
              data-castkit-target={`open:${targetIdentity}`}
              onClick={() =>
                run({
                  command: "open_bay",
                  driveId: selected.drive_id,
                })
              }
            >
              Open
            </Button>
            <Button
              size="lg"
              iconStart={
                <ArrowDownToLine
                  aria-hidden="true"
                  className="size-5"
                />
              }
              isDisabled={
                isReadOnly ||
                isPending ||
                !trayActions.includes("close_bay")
              }
              data-castkit-target={`close:${targetIdentity}`}
              onClick={() =>
                run({
                  command: "close_bay",
                  driveId: selected.drive_id,
                })
              }
            >
              Close
            </Button>
            <Button
              size="lg"
              iconStart={
                <Check
                  aria-hidden="true"
                  className="size-5"
                />
              }
              isDisabled={
                isReadOnly ||
                isPending ||
                summary.isActive ||
                (selected.state.state === "idle" &&
                  !selected.is_quarantined)
              }
              data-castkit-target={`removed:${targetIdentity}`}
              onClick={() =>
                run({
                  command: "clear_loaded",
                  driveId: selected.drive_id,
                })
              }
            >
              Disc removed
            </Button>
            {isCancelOffered && (
              <Button
                size="lg"
                iconStart={
                  <XCircle
                    aria-hidden="true"
                    className="size-5"
                  />
                }
                intent="danger"
                isDisabled={isReadOnly || isPending}
                data-castkit-target={`cancel:${targetIdentity}`}
                onClick={() =>
                  setCancelTarget({
                    driveId: selected.drive_id,
                    identity: targetIdentity,
                    label: selected.label,
                    title:
                      selected.state.title ?? "this rip",
                  })
                }
              >
                Cancel rip
              </Button>
            )}
            <ButtonLink
              className="rip-kiosk-back"
              href={`/kiosk${search}`}
              iconStart={
                <ArrowLeft
                  aria-hidden="true"
                  className="size-5"
                />
              }
              size="lg"
              data-castkit-target="kiosk-back"
            >
              Back
            </ButtonLink>
          </div>
          <p className="rip-kiosk-report" role="status">
            {isActionPending
              ? "Stopping this rip…"
              : isTrayPending
                ? "Working…"
                : (reportText ??
                  (isCancelOffered
                    ? CANCEL_HELP
                    : summary.isActive
                      ? "Tray controls are unavailable while this bay rips."
                      : selected.outcome_detail))}
          </p>
        </section>
      ) : !driveId && tower && !tower.is_tower_present ? (
        // No drive answered the last probe, which is the daemon's
        // own definition of "tower off". A blank panel here read as
        // a dead display when the owner had simply switched the
        // tower off at the wall.
        <section
          className="rip-kiosk-off"
          aria-label="Tower status"
        >
          <h1>Tower is off</h1>
          <p>
            No drives answered. Power the tower on to see
            its bays.
          </p>
        </section>
      ) : !driveId && tower && focusedBays.length === 0 ? (
        <section
          className="rip-kiosk-idle"
          aria-label="Rip status"
        >
          <h1>No rips running</h1>
          <p>Active bays will appear here automatically.</p>
          <Button
            size="lg"
            iconStart={
              <Power
                aria-hidden="true"
                className="size-5"
              />
            }
            intent="danger"
            isDisabled={
              isReadOnly ||
              isBulkPending ||
              tower.active_count > 0 ||
              bays.some(
                (bay) => kioskBaySummary(bay).isActive,
              )
            }
            data-castkit-target="kiosk-power-off:idle"
            onClick={() => run({ command: "power_off" })}
          >
            {isBulkPending
              ? "Turning off…"
              : "Turn Off Ripper"}
          </Button>
          <p className="rip-kiosk-report" role="status">
            {reportText}
          </p>
        </section>
      ) : (
        !driveId && (
          <section
            className="rip-kiosk-rows"
            aria-label="Active drive bays"
            data-visible-count={focusedBays.length}
            data-row-density={
              focusedBays.length <= 3
                ? "focus"
                : focusedBays.length <= 6
                  ? "roomy"
                  : "compact"
            }
            style={{
              gridTemplateRows: `repeat(${focusedBays.length}, minmax(0, 1fr))`,
            }}
          >
            {focusedBays.map((bay) => {
              const row = kioskBaySummary(bay)
              return (
                <ButtonLink
                  key={bay.drive_id}
                  href={`${bayPath(bay)}${search}`}
                  appearance="soft"
                  intent={row.intent}
                  className="rip-kiosk-row"
                  data-empty={
                    row.isEmpty ? "true" : "false"
                  }
                  data-castkit-loading="disc-details"
                  data-castkit-target={`bay:${bay.drive_id}`}
                  aria-label={`Bay ${bay.bay ?? "?"}: ${row.status}, ${row.percent}%`}
                >
                  <Badge
                    className="rip-kiosk-number"
                    intent={row.intent}
                    appearance="solid"
                  >
                    {bay.bay ?? "?"}
                  </Badge>
                  <span className="rip-kiosk-line">
                    <strong className="rip-kiosk-title">
                      {row.title}
                    </strong>
                    <span className="rip-kiosk-meta inline-flex items-center gap-1.5">
                      {kioskIntentIcon(
                        row.intent,
                        row.isEmpty,
                      )}
                      <span className="truncate">
                        {row.meta}
                      </span>
                    </span>
                  </span>
                  <strong className="rip-kiosk-percent">
                    {row.isEmpty ? "—" : `${row.percent}%`}
                  </strong>
                  {/* The row is its own bar: the fill washes the whole
                      row behind the text (see `.rip-kiosk-fill`). Last
                      in the DOM so the row's text still starts with the
                      bay number, not the bar's hidden label. */}
                  <ProgressBar
                    className="rip-kiosk-fill"
                    label={`Bay ${bay.bay ?? "?"} progress`}
                    value={row.percent}
                    intent={row.intent}
                    size="md"
                  />
                </ButtonLink>
              )
            })}
          </section>
        )
      )}
      <Modal
        aria-labelledby="rip-kiosk-cancel-title"
        className="rip-kiosk-cancel"
        isDismissable={false}
        isVisible={cancelTarget !== null}
        onClose={() => setCancelTarget(null)}
        role="alertdialog"
      >
        <h2 id="rip-kiosk-cancel-title">
          Cancel this rip?
        </h2>
        <p>
          <strong>{cancelTarget?.title}</strong>
          {" — "}
          {CANCEL_HELP}
        </p>
        <div className="rip-kiosk-cancel-actions">
          <Button
            size="lg"
            iconStart={
              <Play aria-hidden="true" className="size-5" />
            }
            data-castkit-target={`keep-ripping:${cancelTarget?.identity ?? "none"}`}
            onClick={() => setCancelTarget(null)}
          >
            Keep ripping
          </Button>
          <Button
            size="lg"
            iconStart={
              <XCircle
                aria-hidden="true"
                className="size-5"
              />
            }
            intent="danger"
            isDisabled={!canConfirmCancel}
            data-castkit-target={`confirm-cancel:${cancelTarget?.identity ?? "none"}`}
            onClick={() => {
              if (!cancelTarget || !canConfirmCancel) return

              const target = cancelTarget
              setCancelTarget(null)
              void runConfirmedAction({
                driveId: target.driveId,
                label: target.label,
                action: "cancel",
              })
            }}
          >
            Cancel rip
          </Button>
        </div>
      </Modal>
    </main>
  )
}
