import {
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Navigate, Route, Routes } from "react-router"
import {
  afterEach,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest"
import { page } from "vitest/browser"
import { mockDataSource } from "../api/mockDataSource"
import { renderWithProviders } from "../testing/renderWithProviders"
import {
  buildTrayCommandReport,
  createStubDataSource,
} from "../testing/stubDataSource"
import { Kiosk } from "./Kiosk"
// The kiosk's real layout, so a bounds check means what the
// 480×320 screen shows.
import "../styles/tailwind.css"

const routes = (
  <Routes>
    <Route
      path="/"
      element={<Navigate to="/kiosk" replace />}
    />
    <Route path="/kiosk" element={<Kiosk />} />
    <Route
      path="/kiosk/bays/:driveId"
      element={<Kiosk />}
    />
  </Routes>
)

afterEach(() => {
  vi.unstubAllGlobals()
})

test("shows disc artwork and targeted controls on a direct detail route", async () => {
  const fixture =
    await mockDataSource.fetchState("nine-rips")
  const tower = fixture.ripDeck
  const bay = tower?.bays[0]
  if (!tower || !bay?.state.title)
    throw new Error("Fixture needs a named bay")
  const poster =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
  const state = {
    ...fixture,
    hosts: fixture.hosts.map((host) => ({
      ...host,
      rips: host.rips.map((rip) =>
        rip.drive_id === bay.drive_id
          ? { ...rip, poster }
          : rip,
      ),
    })),
    ripDeck: {
      ...tower,
      is_fake: false,
      bays: tower.bays.map((entry) =>
        entry.drive_id === bay.drive_id
          ? {
              ...entry,
              actions: [
                "open_bay" as const,
                "close_bay" as const,
              ],
              state: {
                ...entry.state,
                state: "completed" as const,
                progress_percent: 0,
              },
            }
          : entry,
      ),
    },
  }
  const runTrayCommand = vi.fn(async () =>
    buildTrayCommandReport(),
  )
  const detailRoutes = (
    <Routes>
      <Route
        path="/"
        element={
          <Navigate
            to={`/kiosk/bays/${bay.drive_id}`}
            replace
          />
        }
      />
      <Route path="/kiosk" element={<Kiosk />} />
      <Route
        path="/kiosk/bays/:driveId"
        element={<Kiosk />}
      />
    </Routes>
  )
  renderWithProviders(
    detailRoutes,
    createStubDataSource({
      fetchState: async () => state,
      runTrayCommand,
    }),
  )
  const heading = await screen.findByRole("heading", {
    name: new RegExp(`^1\\s*${bay.state.title}$`),
  })
  expect(heading).toBeVisible()
  expect(heading).not.toHaveTextContent("Bay")
  expect(screen.getByText("Success · 100%")).toBeVisible()
  expect(
    screen.getByRole("img", {
      name: `Poster for ${bay.state.title}`,
    }),
  ).toHaveAttribute("src", poster)
  expect(
    screen.getByRole("button", {
      name: "Open",
    }),
  ).toBeEnabled()
  expect(
    screen.getByRole("button", {
      name: "Close",
    }),
  ).toBeEnabled()
  await userEvent.click(
    screen.getByRole("button", { name: "Disc removed" }),
  )
  await waitFor(() =>
    expect(runTrayCommand).toHaveBeenCalledWith({
      command: "clear_loaded",
      driveId: bay.drive_id,
      name: undefined,
    }),
  )
  await userEvent.click(
    screen.getByRole("link", { name: "Back" }),
  )
  expect(
    await screen.findAllByRole("link", {
      name: /^Bay \d:/,
    }),
  ).toHaveLength(8)
})

test("hides idle and finished bays so active rips fill the kiosk", async () => {
  const fixture =
    await mockDataSource.fetchState("showcase")
  renderWithProviders(
    routes,
    createStubDataSource({
      fetchState: async () => fixture,
    }),
  )

  const rows = await screen.findAllByRole("link", {
    name: /^Bay \d:/,
  })
  expect(rows).toHaveLength(4)
  expect(rows[0]).toHaveTextContent(/^1/)
  expect(
    within(rows[0]).queryByText(/Bay/, {
      ignore: ".sr-only",
    }),
  ).toBeNull()
  expect(
    rows.map((row) => row.getAttribute("aria-label")),
  ).toEqual([
    expect.stringMatching(/^Bay 1:/),
    expect.stringMatching(/^Bay 2:/),
    expect.stringMatching(/^Bay 3:/),
    expect.stringMatching(/^Bay 4:/),
  ])
  expect(
    screen.getByRole("region", {
      name: "Active drive bays",
    }),
  ).toHaveAttribute("data-row-density", "roomy")
})

test("shows a calm idle message instead of nine empty rows", async () => {
  const fixture = await mockDataSource.fetchState(
    "held-at-startup",
  )
  const tower = fixture.ripDeck
  if (!tower) throw new Error("Fixture needs a tower")

  renderWithProviders(
    routes,
    createStubDataSource({
      fetchState: async () => ({
        ...fixture,
        ripDeck: {
          ...tower,
          bays: tower.bays.map((bay) => ({
            ...bay,
            state: {
              ...bay.state,
              state: "idle" as const,
              job_id: null,
              title: null,
            },
          })),
        },
      }),
    }),
  )

  expect(
    await screen.findByRole("heading", {
      name: "No rips running",
    }),
  ).toBeVisible()
  expect(screen.queryByRole("link")).toBeNull()
})

test.each([false, true])(
  "idle shutdown uses the guarded command and disables preview controls (preview: %s)",
  async (isFake) => {
    const fixture = await mockDataSource.fetchState(
      "held-at-startup",
    )
    const tower = fixture.ripDeck
    if (!tower) throw new Error("Fixture needs a tower")
    const runTrayCommand = vi.fn(async () =>
      buildTrayCommandReport({
        message: "Shutdown refused: a rip started.",
      }),
    )
    renderWithProviders(
      routes,
      createStubDataSource({
        fetchState: async () => ({
          ...fixture,
          ripDeck: {
            ...tower,
            is_fake: isFake,
            is_tower_present: true,
            active_count: 0,
            bays: tower.bays.map((bay) => ({
              ...bay,
              state: {
                ...bay.state,
                state: "idle" as const,
              },
            })),
          },
        }),
        runTrayCommand,
      }),
    )
    const button = await screen.findByRole("button", {
      name: "Turn Off Ripper",
    })
    expect(button).toHaveAttribute(
      "data-castkit-target",
      "kiosk-power-off:idle",
    )
    if (isFake) {
      expect(button).toBeDisabled()
      expect(runTrayCommand).not.toHaveBeenCalled()
    } else {
      await userEvent.click(button)
      await waitFor(() =>
        expect(runTrayCommand).toHaveBeenCalledWith({
          command: "power_off",
          driveId: undefined,
          name: undefined,
        }),
      )
      expect(
        await screen.findByText(
          "Shutdown refused: a rip started.",
        ),
      ).toBeVisible()
    }
  },
)

test("briefly includes an inactive bay after its tray changes", async () => {
  const fixture =
    await mockDataSource.fetchState("showcase")
  const initialTower = fixture.ripDeck
  const target = initialTower?.bays.find(
    (bay) => bay.bay === 5,
  )
  if (!initialTower || !target)
    throw new Error("Fixture needs a completed bay 5")

  let current = {
    ...fixture,
    ripDeck: { ...initialTower, is_fake: false },
  }
  const runTrayCommand = vi.fn(async () => {
    const tower = current.ripDeck
    current = {
      ...current,
      ripDeck: {
        ...tower,
        bays: tower.bays.map((bay) =>
          bay.drive_id === target.drive_id
            ? {
                ...bay,
                last_tray_command: "open_bay" as const,
              }
            : bay,
        ),
      },
    }
    return buildTrayCommandReport({
      bays: [
        {
          drive_id: target.drive_id,
          bay: target.bay,
          label: target.label,
          result: "opened",
          detail: "Bay 5 opened.",
        },
      ],
    })
  })
  const detailRoutes = (
    <Routes>
      <Route
        path="/"
        element={
          <Navigate
            to={`/kiosk/bays/${target.drive_id}`}
            replace
          />
        }
      />
      <Route path="/kiosk" element={<Kiosk />} />
      <Route
        path="/kiosk/bays/:driveId"
        element={<Kiosk />}
      />
    </Routes>
  )

  renderWithProviders(
    detailRoutes,
    createStubDataSource({
      fetchState: async () => current,
      runTrayCommand,
    }),
  )

  await userEvent.click(
    await screen.findByRole("button", { name: "Open" }),
  )
  await waitFor(() =>
    expect(runTrayCommand).toHaveBeenCalledOnce(),
  )
  await userEvent.click(
    screen.getByRole("link", { name: "Back" }),
  )

  expect(
    await screen.findByRole("link", { name: /^Bay 5:/ }),
  ).toBeVisible()
  expect(
    screen.getAllByRole("link", { name: /^Bay \d:/ }),
  ).toHaveLength(5)
})

test("disables all physical controls for preview data and an active rip", async () => {
  const fixture =
    await mockDataSource.fetchState("nine-rips")
  const runTrayCommand = vi.fn()
  renderWithProviders(
    routes,
    createStubDataSource({
      fetchState: async () => fixture,
      runTrayCommand,
    }),
  )
  await userEvent.click(
    await screen.findByRole("link", { name: /^Bay 1:/ }),
  )
  expect(
    screen.getByRole("button", {
      name: "Open",
    }),
  ).toBeDisabled()
  expect(
    screen.getByRole("button", {
      name: "Close",
    }),
  ).toBeDisabled()
  expect(
    screen.getByRole("button", { name: "Disc removed" }),
  ).toBeDisabled()
  expect(
    screen.getByRole("button", { name: "Cancel rip" }),
  ).toBeDisabled()
  expect(runTrayCommand).not.toHaveBeenCalled()
})

test("confirms and cancels one live rip without a browser dialog", async () => {
  const fixture =
    await mockDataSource.fetchState("nine-rips")
  const tower = fixture.ripDeck
  const bay = tower?.bays[0]
  if (!tower || !bay?.state.title)
    throw new Error("Fixture needs an active named bay")

  const state = {
    ...fixture,
    ripDeck: { ...tower, is_fake: false },
  }
  const runBayAction = vi.fn(async () => ({
    ok: true,
    msg: `Cancelled ${bay.state.title} and opened its tray.`,
  }))
  const browserConfirm = vi.fn(() => {
    throw new Error(
      "The remote kiosk cannot answer this dialog",
    )
  })
  vi.stubGlobal("confirm", browserConfirm)

  renderWithProviders(
    routes,
    createStubDataSource({
      fetchState: async () => state,
      runBayAction,
    }),
  )

  await userEvent.click(
    await screen.findByRole("link", { name: /^Bay 1:/ }),
  )
  expect(
    screen.getByText(
      "Cancel stops the rip, keeps its partial output, and opens its tray after the ripper exits.",
    ),
  ).toBeVisible()

  await userEvent.click(
    screen.getByRole("button", { name: "Cancel rip" }),
  )
  let dialog = screen.getByRole("alertdialog", {
    name: "Cancel this rip?",
  })
  expect(dialog).toHaveTextContent(bay.state.title)
  await userEvent.click(
    within(dialog).getByRole("button", {
      name: "Keep ripping",
    }),
  )
  expect(runBayAction).not.toHaveBeenCalled()

  await userEvent.click(
    screen.getByRole("button", { name: "Cancel rip" }),
  )
  dialog = screen.getByRole("alertdialog", {
    name: "Cancel this rip?",
  })
  await userEvent.click(
    within(dialog).getByRole("button", {
      name: "Cancel rip",
    }),
  )

  await waitFor(() =>
    expect(runBayAction).toHaveBeenCalledWith({
      driveId: bay.drive_id,
      action: "cancel",
    }),
  )
  expect(browserConfirm).not.toHaveBeenCalled()
  expect(
    await screen.findByText(
      `Cancelled ${bay.state.title} and opened its tray.`,
    ),
  ).toBeVisible()
})

test("says the tower is off when no drive answered", async () => {
  const fixture = await mockDataSource.fetchState("empty")
  renderWithProviders(
    routes,
    createStubDataSource({
      fetchState: async () => fixture,
    }),
  )
  expect(
    await screen.findByRole("heading", {
      name: "Tower is off",
    }),
  ).toBeVisible()
  expect(screen.queryByRole("link")).toBeNull()
})

const HUB_KEY_MESSAGE =
  "Several drives on the same USB hub left the USB bus " +
  "together — this is the hub or its power, not your discs. " +
  "MakeMKV's key has also expired: refresh it first, then " +
  "follow each bay's card to rip its disc again."

const KEY_SENTENCE =
  "MakeMKV does not have this disc's decryption key"

const missingKeyAlerts = {
  published: {
    verdict: "volume_key_unknown",
    message: `${KEY_SENTENCE}, so it could not decrypt the video. The disc is not at fault. Update the key database, then press Reset bay.`,
    evidence: [],
  },
  gateShut: {
    verdict: "unknown",
    message:
      "Not enough information to judge this rip yet.",
    evidence: [
      `${KEY_SENTENCE}, so it could not decrypt the video. The disc is not at fault. Update the key database, then press Reset bay`,
    ],
  },
  sharedBothKeys: {
    verdict: "hub_fault",
    message: HUB_KEY_MESSAGE,
    evidence: [
      "4 drives under hub 6-3.1.2 left the USB bus within 30s",
      "The common parent is the tower's shared USB extension and hub",
      `${KEY_SENTENCE}, so it could not decrypt the video, and the drive left the USB bus. The disc is not at fault. MakeMKV's key has expired: refresh it first, then update the key database, then press Reset bay when the drive is back. Partial output KEPT at /made-up/incomplete`,
    ],
  },
  // A stall timeout won the reason and MakeMKV exited 0, so the
  // bay's line starts with the exit details.
  sharedTimeout: {
    verdict: "hub_fault",
    message: HUB_KEY_MESSAGE,
    evidence: [
      "4 drives under hub 6-3.1.2 left the USB bus within 30s",
      "The common parent is the tower's shared USB extension and hub",
      `stall_timeout (makemkvcon exited 0 — the silent-success case ARM reports as a completed rip). ${KEY_SENTENCE}, so it could not decrypt the video, and the drive left the USB bus. The disc is not at fault. MakeMKV's key has expired: refresh it first, then update the key database, then press Reset bay when the drive is back. Partial output KEPT at /made-up/incomplete`,
    ],
  },
  // Both key failures in one bay, which lost its drive, with
  // MakeMKV exiting 0.
  bothKeysLost: {
    verdict: "key_expired",
    message:
      "MakeMKV's key has expired. Every rip will fail until it is refreshed.",
    evidence: [
      "key_expired (makemkvcon exited 0 — the silent-success case ARM reports as a completed rip). The drive left the USB bus during the rip, so the rip stopped. The disc is not at fault. MakeMKV also does not have this disc's decryption key. MakeMKV's key has expired: refresh it first, then update the key database, then press Reset bay when the drive is back. Partial output KEPT at /made-up/incomplete",
    ],
  },
} as const

const KEY_FIRST_ALERTS: ReadonlySet<string> = new Set([
  "sharedBothKeys",
  "sharedTimeout",
  "bothKeysLost",
])

test.each([
  ["published", "published", false, 0],
  ["with the gate shut", "gateShut", true, 0],
  ["with a read error too", "published", false, 2],
  [
    "in a shared disconnect with both keys",
    "sharedBothKeys",
    true,
    3,
  ],
  [
    "after a timeout that exited 0 in a shared disconnect",
    "sharedTimeout",
    true,
    0,
  ],
  [
    "with both key failures and a lost drive",
    "bothKeysLost",
    true,
    0,
  ],
] as const)(
  "says why a disc MakeMKV could not decrypt failed, %s",
  async (_when, alertName, hasRipFact, readErrorCount) => {
    const alert = missingKeyAlerts[alertName]
    // The kiosk's own screen, then this window's own size back.
    const windowSize = [
      window.innerWidth,
      window.innerHeight,
    ]
    await page.viewport(480, 320)
    onTestFinished(async () => {
      await page.viewport(windowSize[0], windowSize[1])
    })
    const fixture =
      await mockDataSource.fetchState("nine-rips")
    const tower = fixture.ripDeck
    const bay = tower?.bays[0]
    if (!tower || !bay)
      throw new Error("Fixture needs a bay")
    const state = {
      ...fixture,
      hosts: fixture.hosts.map((host) => ({
        ...host,
        rips: host.rips.map((rip) =>
          rip.drive_id === bay.drive_id
            ? { ...rip, has_volume_key_unknown: hasRipFact }
            : rip,
        ),
      })),
      ripDeck: {
        ...tower,
        bays: tower.bays.map((entry) =>
          entry.drive_id === bay.drive_id
            ? {
                ...entry,
                state: {
                  ...entry.state,
                  state: "failed" as const,
                  read_error_count: readErrorCount,
                },
                alert: {
                  drive: entry.drive_id,
                  bay: 1,
                  verdict: alert.verdict,
                  action: "update_key_database" as const,
                  message: alert.message,
                  evidence: [...alert.evidence],
                  is_keep_trying_sensible: false,
                },
              }
            : entry,
        ),
      },
    }
    const detailRoutes = (
      <Routes>
        <Route
          path="/"
          element={
            <Navigate
              to={`/kiosk/bays/${bay.drive_id}`}
              replace
            />
          }
        />
        <Route
          path="/kiosk/bays/:driveId"
          element={<Kiosk />}
        />
      </Routes>
    )
    renderWithProviders(
      detailRoutes,
      createStubDataSource({
        fetchState: async () => state,
      }),
    )

    const recovery = await screen.findByRole("note")

    // The short cause, then the one instruction, which names the
    // dashboard for Reset bay.
    expect(recovery).toHaveTextContent(
      `MakeMKV does not have this disc's decryption key. The disc is not at fault. ${
        KEY_FIRST_ALERTS.has(alertName)
          ? "MakeMKV's key has expired: refresh it first, then update the key database, then press Reset bay on the dashboard when the drive is back."
          : "Update the key database, then press Reset bay on the dashboard."
      }`,
    )
    // Inside the 480×320 screen, whatever sits above it. The
    // stylesheet is the kiosk's own, so this is the real layout.
    expect(
      recovery.getBoundingClientRect().bottom,
    ).toBeLessThanOrEqual(320)
    // The full lines follow in the disc box, where a small screen
    // may clip their tail.
    expect(
      screen.getAllByText(/decryption key/),
    ).toHaveLength(2)
    expect(
      screen.queryByText(/Not enough information/),
    ).toBeNull()
  },
)
