import {
  describeVolumeKeyUnknown,
  VERDICT_TEMPLATES,
} from "@rip-deck/contracts"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { buildBayView, buildRip } from "../testing/buildRip"
import { renderWithProviders } from "../testing/renderWithProviders"
import {
  buildTrayBayReport,
  buildTrayCommandReport,
  createStubDataSource,
} from "../testing/stubDataSource"
import type { RipDeckDataSource } from "../types"
import { RipCard } from "./RipCard"

const NOW = new Date("2026-07-26 12:12:00").getTime()

const noop = () => {
  // intentionally empty
}

/**
 * The card owns a `useTrayCommand`, so it needs a query client
 * and a data source even in the tests that never press ⏏.
 */
const renderCard = (
  ui: ReactElement,
  dataSource: RipDeckDataSource = createStubDataSource(),
) => renderWithProviders(ui, dataSource)

describe("RipCard", () => {
  it("names the current activity before a percentage is available", () => {
    renderCard(
      <RipCard
        rip={buildRip({ active: true, percent: null })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )
    expect(
      screen.getByText("Preparing disc"),
    ).toBeInTheDocument()
    expect(
      screen.getByRole("progressbar"),
    ).not.toHaveAttribute("aria-valuenow")
  })

  it("leads with the bay and the disc, not the drive", () => {
    // §12's ranked list: bay, disc, thumbnail — and the drive
    // name tenth, behind the advanced-info disclosure. It was
    // the headline before.
    renderCard(
      <RipCard
        rip={buildRip()}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(screen.getByText("7")).toBeInTheDocument()
    expect(screen.getByText("Larkham")).toBeInTheDocument()

    // The logo keeps its accessible name without repeating the type below.
    expect(screen.getAllByText("Blu-ray")).toHaveLength(1)
    expect(
      screen.getByRole("img", { name: "Blu-ray" }),
    ).toBeInTheDocument()
  })

  // §3: "the drives are prefixed with their bay number. Do we
  // need that if we're going to say 'bay 9' anyway?"
  it("says the bay once, and never with the drive's prefix", () => {
    renderCard(
      <RipCard
        rip={buildRip({ label: null, volume_label: null })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    // The bare drive model is the fallback title. Drive details live in a modal.
    expect(
      screen.getAllByText("Example BD-X300"),
    ).toHaveLength(1)
    expect(
      screen.queryByText(/07 - Example/),
    ).not.toBeInTheDocument()
  })

  // §5: "It'd be nice to see that 'where did it rip' directory
  // somewhere in the same area the 'bay 8 · completed' is
  // located […] It doesn't make sense to show it in weird
  // information box underneath right?"
  it("puts the destination on the metadata row, not in the evidence box", () => {
    renderCard(
      <RipCard
        rip={buildRip()}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    const path = screen.getByText(/Disc-Rips\/Larkham/)

    expect(path).toBeInTheDocument()
    // The evidence list is a `<ul>` inside `VerdictBadge`. The
    // destination reading as health evidence is exactly the
    // defect §5 describes.
    expect(path.closest("ul")).toBeNull()
  })

  it("shows the measured ETA, never an extrapolation", () => {
    // Extrapolating from elapsed and percent crosses a
    // PRGV reset at every stage boundary and reported a rising
    // ETA on a healthy rip.
    renderCard(
      <RipCard
        rip={buildRip({ eta_seconds: 900 })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(screen.getByText("~15m")).toBeInTheDocument()
    expect(
      screen.getByText(/21.0 MB\/s/),
    ).toBeInTheDocument()
    expect(screen.getByText("Finishes")).toBeInTheDocument()
    expect(
      screen.getByText("12m elapsed"),
    ).toBeInTheDocument()
  })

  it("says nothing about the ETA when the daemon has no rate", () => {
    renderCard(
      <RipCard
        rip={buildRip({ eta_seconds: null })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.queryByText(/left/),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Estimated finish/),
    ).not.toBeInTheDocument()
  })

  it("flags a rising ETA without alarming", () => {
    renderCard(
      <RipCard
        rip={buildRip({ eta_trend: "rising" })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/ETA rising/),
    ).toBeInTheDocument()
    // Not a verdict. A rising ETA on a healthy disc happens.
    expect(
      screen.queryByText(/Clean it/),
    ).not.toBeInTheDocument()
  })

  // Item 6 of the ranked list. MakeMKV emits PRGC (this title)
  // and PRGT (the whole backup); `/json` serialises only the
  // total as `percent`, and the current item's LABEL as `stage`.
  it("omits the ripper stage and keeps the overall percent", () => {
    renderCard(
      <RipCard
        rip={buildRip({ stage: "Saving title 3" })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.queryByText("Saving title 3"),
    ).not.toBeInTheDocument()
    expect(screen.getByText("43.0%")).toBeInTheDocument()
  })

  // The one rule that overrides everything, with one word
  // changed: never let a read-error rip read as a PLAIN success.
  it("never lets a read-error rip read as a plain success", () => {
    renderCard(
      <RipCard
        rip={buildRip({
          status: "success",
          active: false,
          percent: 100,
          read_error_count: 12,
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText("12 read errors"),
    ).toBeInTheDocument()
    expect(screen.getByText("warning")).toBeInTheDocument()
    expect(
      screen.queryByText("done"),
    ).not.toBeInTheDocument()
  })

  // The third state on the card. The count is amber rather than
  // red on a rip that WORKED, and the sentence explaining it is
  // not behind the collapse
  // ([decision](../../../../docs/decisions/2026-08-27-a-read-error-on-a-verified-backup-is-a-warning-not-a-failure.md)).
  it("prints the warning sentence on a rip that still worked", () => {
    renderCard(
      <RipCard
        rip={buildRip({
          status: "success",
          active: false,
          percent: 100,
          read_error_count: 4,
          warnings: [
            "4 read errors at 1.50 GB. The backup finished " +
              "and its structure verified.",
          ],
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/4 read errors at 1\.50 GB/),
    ).toBeInTheDocument()
    expect(
      screen.getByText("4 read errors").className,
    ).toContain("intent-warning")
  })

  it("keeps the read-error count RED on a rip that failed", () => {
    // A failure's read errors are the cause of having nothing,
    // not a note about a copy that exists. Amber there would
    // undo the 2026-08-26 chip fix from the other direction.
    renderCard(
      <RipCard
        rip={buildRip({
          status: "fail",
          active: false,
          read_error_count: 4,
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText("4 read errors").className,
    ).toContain("intent-danger")
  })

  it("gives dirty and scratched their opposite advice", () => {
    const dirty = renderCard(
      <RipCard
        rip={buildRip({
          verdict: "disc_dirty",
          verdict_message:
            "Dirty — errors are scattered across the disc, " +
            "which is what fingerprints and smudges look " +
            "like. Clean it and try again.",
          verdict_confidence: "confirmed",
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      dirty.getByText(/Clean it and try again/),
    ).toBeInTheDocument()

    dirty.unmount()

    renderCard(
      <RipCard
        rip={buildRip({
          verdict: "disc_scratched",
          verdict_message:
            "Scratched — the damage is in one continuous " +
            "band, so cleaning will not help. Source another " +
            "copy.",
          verdict_confidence: "confirmed",
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/Source another copy/),
    ).toBeInTheDocument()
  })

  it("tells a failed bay whose drive left the bus to rip it again", async () => {
    // What the dashboard shows for a lost drive: `towerFeed`
    // hedges every published verdict to `suspected`, and the bay
    // is terminal, so Reset bay is its control.
    const onAction = vi.fn()

    renderCard(
      <RipCard
        rip={buildRip({
          status: "fail",
          active: false,
          read_error_count: 0,
          verdict: "drive_disappeared",
          verdict_message:
            VERDICT_TEMPLATES.drive_disappeared.message,
          verdict_confidence: "suspected",
        })}
        bay={buildBayView({
          actions: ["reset_bay"],
          state: {
            ...buildBayView().state,
            state: "failed",
          },
        })}
        onShowLog={noop}
        onAction={onAction}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/left the USB bus during the rip/),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/The disc is not at fault/),
    ).toBeInTheDocument()
    // A second drive has nothing to confirm about a lost drive,
    // and "read errors" would blame the disc again.
    expect(
      screen.queryByText(
        /retry in another drive to confirm/,
      ),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/read error/),
    ).not.toBeInTheDocument()

    await userEvent.click(
      screen.getByRole("button", { name: "Reset bay" }),
    )

    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: "reset_bay" }),
    )
  })

  it("marks a suspected verdict as wanting a second drive", () => {
    renderCard(
      <RipCard
        rip={buildRip({
          verdict: "disc_dirty",
          verdict_message: "Dirty.",
          verdict_confidence: "suspected",
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/retry in another drive to confirm/),
    ).toBeInTheDocument()
  })

  it("keeps the flap verdict but asks for no second drive when the disc has no key", () => {
    // A USB flap wins the verdict, and MakeMKV also had no
    // decryption key for this disc, which fails in every drive.
    renderCard(
      <RipCard
        rip={buildRip({
          verdict: "enumeration_flap",
          verdict_message: "The drive keeps reconnecting.",
          verdict_confidence: "suspected",
          has_volume_key_unknown: true,
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/The drive keeps reconnecting/),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/retry in another drive/),
    ).not.toBeInTheDocument()
  })

  it("gives the bay alert's key-first instruction, not the rip's older one", () => {
    // Another bay's key expired after this rip ended. The rip
    // payload still has the sealed message; the bay alert has
    // the daemon's corrected one.
    const sealed = `${describeVolumeKeyUnknown({ isDriveLost: true, isKeyExpired: false })}.`
    const keyFirst = `${describeVolumeKeyUnknown({ isDriveLost: true, isKeyExpired: true })}.`
    renderCard(
      <RipCard
        rip={buildRip({
          verdict: "volume_key_unknown",
          verdict_message: sealed,
          verdict_confidence: "suspected",
          has_volume_key_unknown: true,
        })}
        bay={buildBayView({
          alert: {
            drive: "Bay 7",
            bay: 7,
            verdict: "volume_key_unknown",
            action: "update_key_database",
            message: keyFirst,
            evidence: [],
            is_keep_trying_sensible: false,
          },
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/refresh it first/),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(
        /Update the key database, then press Reset bay/,
      ),
    ).not.toBeInTheDocument()
  })

  it("says nothing at all for the ok verdict", () => {
    // `ok` is the default and carries no news; a calm chip on
    // all nine bays is how a real one stops being noticed.
    renderCard(
      <RipCard
        rip={buildRip()}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.queryByText("Reading normally."),
    ).not.toBeInTheDocument()
  })

  it("shows only Cancel for an ordinary live rip even with legacy actions", async () => {
    const onAction = vi.fn()
    renderCard(
      <RipCard
        rip={buildRip({ verdict: "unknown" })}
        bay={buildBayView({
          actions: ["keep_trying", "give_up", "cancel"],
          state: {
            ...buildBayView().state,
            verdict: "unknown",
          },
        })}
        onShowLog={noop}
        onAction={onAction}
        now={NOW}
      />,
    )
    expect(
      screen.queryByRole("button", { name: "Keep trying" }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Give up" }),
    ).not.toBeInTheDocument()
    expect(screen.getByText("Ripping")).toBeInTheDocument()
    expect(
      screen.queryByText(/Cancel stops the rip/),
    ).not.toBeInTheDocument()
    await userEvent.hover(
      screen.getByRole("button", { name: "Cancel" }),
    )
    expect(
      await screen.findByRole("tooltip"),
    ).toHaveTextContent("keeps its partial output")
    await userEvent.click(
      screen.getByRole("button", { name: "Cancel" }),
    )
    expect(onAction).toHaveBeenCalledWith({
      driveId: "usb-7-4-3-4-6-5-7",
      label: "07 - Example BD-X300",
      action: "cancel",
    })
  })

  it("tints the entire card when a live rip has read errors", () => {
    renderCard(
      <RipCard
        rip={buildRip({ read_error_count: 2 })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )
    expect(screen.getByRole("article")).toHaveClass(
      "bg-intent-warning-surface",
    )
    expect(
      screen.getByText("Needs attention"),
    ).toBeInTheDocument()
    expect(screen.getByText("43.0%")).toBeInTheDocument()
  })

  // §2: "This button should also have an eject icon, not 'open
  // tray' because it's an open/close toggle."
  it("offers ONE eject toggle once the rip is over", async () => {
    const runTrayCommand = vi.fn(() =>
      Promise.resolve(buildTrayCommandReport()),
    )

    renderCard(
      <RipCard
        rip={buildRip({ status: "success", active: false })}
        bay={buildBayView({
          actions: [],
          disc_size_sectors: 12_000_000,
          state: {
            ...buildBayView().state,
            state: "completed",
          },
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
      createStubDataSource({
        runTrayCommand,
        fetchState: () => Promise.reject(new Error("no")),
      }),
    )

    const toggle = screen.getByRole("button", {
      name: "Open tray",
    })

    expect(toggle.querySelector("svg")).not.toBeNull()

    await userEvent.click(toggle)

    // A disc was read, so the tray is closed — the one branch
    // of `nextTrayCommandFor` that is a fact rather than an
    // inference. Next press opens it.
    expect(runTrayCommand).toHaveBeenCalledWith({
      command: "open_bay",
      driveId: "usb-7-4-3-4-6-5-7",
    })
  })

  // ⚠️ `is_accepted: true` with a `refused_ripping` bay means
  // "I heard you, and no". Reporting that as success is how a
  // control claims it opened the drive it correctly protected.
  it("shows the bay's own refusal, not the rack-wide message", async () => {
    renderCard(
      <RipCard
        rip={buildRip({ status: "success", active: false })}
        bay={buildBayView({
          actions: [],
          disc_size_sectors: 12_000_000,
          state: {
            ...buildBayView().state,
            state: "completed",
          },
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
      createStubDataSource({
        runTrayCommand: () =>
          Promise.resolve(
            buildTrayCommandReport({
              is_accepted: true,
              message: "Opened 8 trays.",
              bays: [
                buildTrayBayReport({
                  result: "refused_ripping",
                  detail:
                    "Bay 7 is ripping — nothing was touched.",
                }),
              ],
            }),
          ),
        fetchState: () => Promise.reject(new Error("no")),
      }),
    )

    await userEvent.click(
      screen.getByRole("button", { name: "Open tray" }),
    )

    await waitFor(() => {
      expect(
        screen.getByText(
          "Bay 7 is ripping — nothing was touched.",
        ),
      ).toBeInTheDocument()
    })

    expect(
      screen.queryByText("Opened 8 trays."),
    ).not.toBeInTheDocument()
  })

  it("gives a refused action a line of its own", () => {
    // The refusals worth reading are sentences, and the meta
    // row they used to sit in is `break-all`.
    renderCard(
      <RipCard
        rip={buildRip()}
        onShowLog={noop}
        onAction={noop}
        action={{
          action: "cancel",
          status: "fail",
          msg: "no transport for this yet",
        }}
        now={NOW}
      />,
    )

    expect(
      screen.getByText(/no transport for this yet/),
    ).toBeInTheDocument()
  })

  // §7 + §4: the log button, and the collapsed card that is
  // itself a log button.
  it("opens the log from the button and from the whole card", async () => {
    const onShowLog = vi.fn()

    renderCard(
      <RipCard
        rip={buildRip({
          logfile: "fixture-job-7.robot.log",
        })}
        onShowLog={onShowLog}
        onAction={noop}
        now={NOW}
      />,
    )

    await userEvent.click(
      screen.getByRole("button", { name: "Logs" }),
    )
    await userEvent.click(
      screen.getByRole("button", {
        name: "Show the log for bay 7",
      }),
    )

    expect(onShowLog).toHaveBeenCalledTimes(2)
  })

  it("hides the log controls when this job wrote no capture", () => {
    renderCard(
      <RipCard
        rip={buildRip({ logfile: null })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.queryByRole("button", { name: "Logs" }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", {
        name: /Show the log/,
      }),
    ).not.toBeInTheDocument()
  })

  it("does not claim an adopted completed rip has no telemetry", () => {
    renderCard(
      <RipCard
        rip={buildRip({ is_adopted: true })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(
      screen.queryByText(/adopted after a restart/),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/no health telemetry/),
    ).not.toBeInTheDocument()
  })

  // §12 item 3. The fetcher is being built in parallel; every
  // bay's `poster` is null today, and the card has to be
  // correct in that state rather than leaving a grey box.
  it("leaves nothing behind when there is no thumbnail", () => {
    const { container } = renderCard(
      <RipCard
        rip={buildRip({ poster: null })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(container.querySelector("img")).toBeNull()
  })

  it("shows the thumbnail once one exists", () => {
    const { container } = renderCard(
      <RipCard
        rip={buildRip({
          poster: "/posters/larkham.jpg",
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      "/posters/larkham.jpg",
    )
  })

  it("puts the bay above the thumbnail when artwork exists", () => {
    const { container } = renderCard(
      <RipCard
        rip={buildRip({ poster: "/posters/larkham.jpg" })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    const bay = screen.getByText("7")
    const poster = container.querySelector("img")
    const title = container.querySelector(
      "span.break-words.font-semibold",
    )

    expect(poster).not.toBeNull()
    expect(bay.parentElement).toHaveClass("flex-col")
    expect(bay.parentElement).toContainElement(poster)
    expect(title?.parentElement).not.toContainElement(bay)
  })

  it("keeps the bay beside the title when there is no artwork", () => {
    const { container } = renderCard(
      <RipCard
        rip={buildRip({ poster: null })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    const bay = screen.getByText("7")
    const title = container.querySelector(
      "span.break-words.font-semibold",
    )

    expect(title?.parentElement).toContainElement(bay)
  })

  // The owner on a phone: the poster and the title must stay
  // visible under the bay-container narrow threshold, not only
  // once a column clears 28rem. The Lightbox trigger used to be
  // `hidden @md/bay:block`; the title used to `truncate` behind
  // the action buttons.
  it("keeps the poster and the full title on a narrow card", () => {
    const { container } = renderCard(
      <RipCard
        rip={buildRip({
          label: "The Long Northern Crossing Expedition",
          poster: "/posters/long-northern-crossing.jpg",
        })}
        onShowLog={noop}
        onAction={noop}
        now={NOW}
      />,
    )

    const poster = container.querySelector("img")
    expect(poster).not.toBeNull()
    expect(poster).toHaveAttribute(
      "src",
      "/posters/long-northern-crossing.jpg",
    )
    // Always-on trigger: no `hidden` utility on the lightbox
    // wrapper (narrow density only shrinks the image).
    expect(poster?.className).not.toMatch(/\bhidden\b/)
    // The heading span (not the Lightbox caption) wraps the
    // title: `break-words`, never `truncate`.
    const title = container.querySelector(
      "span.break-words.font-semibold",
    )
    expect(title).not.toBeNull()
    expect(title).toHaveTextContent(
      "The Long Northern Crossing Expedition",
    )
    expect(title?.className).not.toMatch(/\btruncate\b/)
  })
})
