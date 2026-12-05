import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { TowerAlert } from "../types"
import {
  getIsCardDeferredToBanner,
  TowerAlerts,
} from "./TowerAlerts"
import { VerdictBadge } from "./VerdictBadge"

const buildAlert = (
  overrides: Partial<TowerAlert> = {},
): TowerAlert => ({
  verdict: "hub_fault",
  subject: "hub",
  action: "check_hub",
  message:
    "Several drives on the same USB hub stopped responding " +
    "together — this is the hub or its power, not your discs.",
  confidence: "confirmed",
  is_announceable: true,
  drive_ids: ["usb-a", "usb-b", "usb-c", "usb-d"],
  labels: [
    "04 - Pioneer BDR-211M",
    "05 - Pioneer BDR-211M",
    "06 - Pioneer BDR-211M",
    "07 - Pioneer BDR-211M",
  ],
  ...overrides,
})

describe("TowerAlerts", () => {
  it("states a hub fault once, naming every bay it touched", () => {
    render(<TowerAlerts alerts={[buildAlert()]} />)

    expect(
      screen.getByText(/not your discs/),
    ).toBeInTheDocument()
    expect(screen.getByText(/4 bays/)).toBeInTheDocument()
  })

  // A trouble confined to one bay is already fully told by that
  // bay's card. Repeating it here would make the banner a second
  // copy of the page, and then the hub fault it exists for gets
  // skimmed past.
  it("stays silent about a single-bay trouble", () => {
    const { container } = render(
      <TowerAlerts
        alerts={[
          buildAlert({
            verdict: "disc_dirty",
            drive_ids: ["usb-a"],
            labels: ["02 - Pioneer BDR-211M"],
          }),
        ]}
      />,
    )

    expect(container).toBeEmptyDOMElement()
  })

  it("says when MQTT has not announced a shared trouble", () => {
    // Only `confirmed` verdicts announce. A `suspected` one
    // showing up here for the first time is not a missed
    // notification, and saying so answers the question before it
    // is asked.
    render(
      <TowerAlerts
        alerts={[
          buildAlert({
            confidence: "suspected",
            is_announceable: false,
          }),
        ]}
      />,
    )

    expect(
      screen.getByText(/not announced/),
    ).toBeInTheDocument()
  })

  it("renders nothing at all when the tower is healthy", () => {
    const { container } = render(
      <TowerAlerts alerts={[]} />,
    )

    expect(container).toBeEmptyDOMElement()
  })
})

describe("drives that left the bus together", () => {
  const eventAlert = (driveIds: string[]): TowerAlert =>
    buildAlert({
      id: "disconnect:job-1-1000000",
      is_shared_event: true,
      message:
        "Several drives on the same USB hub left the USB bus " +
        "together — this is the hub or its power, not your " +
        "discs. Press Reset bay on each of them to rip its disc " +
        "again.",
      is_announceable: false,
      drive_ids: driveIds,
      labels: driveIds.map((driveId) => `bay ${driveId}`),
    })

  it("keeps the event's banner with one bay left, until it is reset", () => {
    // Two bays, then one after a reset, then none.
    const { container, rerender } = render(
      <TowerAlerts
        alerts={[eventAlert(["usb-a", "usb-b"])]}
      />,
    )

    expect(screen.getByText(/2 bays/)).toBeInTheDocument()

    rerender(
      <TowerAlerts alerts={[eventAlert(["usb-a"])]} />,
    )

    expect(screen.getByText(/1 bay ·/)).toBeInTheDocument()
    expect(
      screen.getByText(/Press Reset bay/),
    ).toBeInTheDocument()

    rerender(<TowerAlerts alerts={[]} />)

    expect(container).toBeEmptyDOMElement()
  })

  it("has a card defer only for the trouble the banner states", () => {
    const alerts = [eventAlert(["usb-a", "usb-b"])]

    for (const verdict of [
      "hub_fault",
      "drive_disappeared",
      "unknown",
    ] as const) {
      expect(
        getIsCardDeferredToBanner({
          alerts,
          driveId: "usb-a",
          verdict,
        }),
      ).toBe(true)
    }

    // An expired key is this bay's own blocker. The banner says
    // to press Reset bay, which cannot work until the key is
    // refreshed, so the card keeps saying it.
    expect(
      getIsCardDeferredToBanner({
        alerts,
        driveId: "usb-a",
        verdict: "key_expired",
      }),
    ).toBe(false)
    // A drive the banner does not show never defers to it.
    expect(
      getIsCardDeferredToBanner({
        alerts,
        driveId: "usb-z",
        verdict: "hub_fault",
      }),
    ).toBe(false)
  })

  it("never has a card defer when its disc had no decryption key", () => {
    // Its card says to update the key database before Reset bay,
    // with the publish gate open (`hub_fault`) or shut
    // (`unknown`), and also when a stall timeout won its reason,
    // so it must not shrink to a pointer.
    const alerts = [eventAlert(["usb-a", "usb-b"])]

    for (const verdict of [
      "hub_fault",
      "unknown",
    ] as const) {
      expect(
        getIsCardDeferredToBanner({
          alerts,
          driveId: "usb-a",
          verdict,
          hasVolumeKeyUnknown: true,
        }),
      ).toBe(false)
      expect(
        getIsCardDeferredToBanner({
          alerts,
          driveId: "usb-b",
          verdict,
          hasVolumeKeyUnknown: false,
        }),
      ).toBe(true)
    }
  })

  it("never tells a key-expired card in the event to retry in another drive", () => {
    // The bay keeps its own key verdict beside the banner. An
    // expired key fails every rip in every drive, so another drive
    // has nothing to confirm.
    render(
      <VerdictBadge
        confidence="suspected"
        evidence={[
          "MakeMKV reported an expired or invalid key.",
        ]}
        message="MakeMKV's key has expired. Every rip will fail until it is refreshed."
        verdict="key_expired"
      />,
    )

    expect(
      screen.getByText(/Every rip will fail/),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/retry in another drive/),
    ).not.toBeInTheDocument()
  })

  it("never tells a disc with no decryption key to retry in another drive", () => {
    // The key database has no key for this disc, so every drive
    // fails it the same way.
    render(
      <VerdictBadge
        confidence="suspected"
        evidence={[]}
        message="MakeMKV does not have this disc's decryption key, so it could not decrypt the video. The disc is not at fault. Update the key database, then press Reset bay."
        verdict="volume_key_unknown"
      />,
    )

    expect(
      screen.getByText(/Update the key database/),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/retry in another drive/),
    ).not.toBeInTheDocument()
  })

  it("never tells a published hub fault to retry in another drive", () => {
    // After a restart the banner is gone, and the bay shows its
    // saved hub verdict alone, marked suspected by the gate. The
    // hub is the suspect: another drive confirms nothing.
    render(
      <VerdictBadge
        confidence="suspected"
        evidence={[]}
        message="Several drives on the same USB hub left the USB bus together."
        verdict="hub_fault"
      />,
    )

    expect(
      screen.queryByText(/retry in another drive/),
    ).not.toBeInTheDocument()
  })

  it("keeps a closed gate's key sentence on a card that defers", () => {
    // The gate is shut, so the card's verdict is `unknown` and its
    // evidence is the rip's own outcome sentence, which names the
    // expired key. Deferring must not hide it.
    render(
      <VerdictBadge
        confidence="suspected"
        evidence={[
          "stall_timeout (exit 143). MakeMKV also reported an " +
            "expired or invalid key. Every rip will fail until " +
            "the key is refreshed",
        ]}
        isShared
        message="Not enough information to judge this rip yet."
        verdict="unknown"
      />,
    )

    expect(
      screen.getByText(/Part of the tower-wide problem/),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/expired or invalid key/),
    ).toBeInTheDocument()
  })

  it("keeps a published hub card's own lines when it defers", () => {
    // The banner names the hub. Only the card can say this bay's
    // way back and where its partial copy was kept.
    render(
      <VerdictBadge
        confidence="suspected"
        evidence={[
          "2 drives under 6-3.1.2 left the USB bus during their rips.",
          "The drive left the USB bus during the rip, so the rip " +
            "stopped. The disc is not at fault. MakeMKV's key has " +
            "expired: refresh it first, then press Reset bay to rip " +
            "it again. Partial output KEPT at /made-up/incomplete",
        ]}
        isShared
        message="Several drives on the same USB hub left the USB bus together."
        verdict="hub_fault"
      />,
    )

    expect(
      screen.getByText(/Part of the tower-wide problem/),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /refresh it first, then press Reset bay/,
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/\/made-up\/incomplete/),
    ).toBeInTheDocument()
  })
})
