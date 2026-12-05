import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { renderWithProviders } from "../testing/renderWithProviders"
import { createStubDataSource } from "../testing/stubDataSource"
import type { Leftover } from "../types"
import { LeftoverRips } from "./LeftoverRips"

/**
 * ⚠️ What this pins: the panel is INVISIBLE when there is nothing
 * to clear, an unfinished rip and a finished duplicate are told
 * apart on sight, the daemon's own sentence is what gets rendered,
 * and a REFUSAL stays on screen instead of being thrown away. That
 * last one is the failure `ClearLoadedButton` was built to stop
 * repeating: a button that looks dead because the daemon's answer
 * went into a variable nobody rendered.
 *
 * ⚠️ And for rename: the form starts from the name WITHOUT the
 * `(rip-deck-duplicate-…)` marker, the daemon is sent exactly
 * what was typed, and a refused rename leaves the folder listed
 * under its old name. That last one is the clobber guard seen
 * from the panel's side.
 */

const buildLeftover = (
  overrides: Partial<Leftover> = {},
): Leftover => ({
  path: "/media/Disc-Rips/.rip-deck-incomplete-abc-123",
  name: ".rip-deck-incomplete-abc-123",
  kind: "incomplete",
  occupied_name: null,
  size_bytes: 0,
  disc_structure: null,
  modified_at_ms: 1_787_700_000_000,
  detail: "An EMPTY rip folder.",
  is_safe_to_delete: true,
  is_locked: false,
  lock_reason: null,
  ...overrides,
})

describe("LeftoverRips", () => {
  it("⚠️ renders NOTHING when there is nothing to clear", async () => {
    // A chore that is usually already done. An empty panel every
    // day teaches the eye to skip the place the real one appears.
    const { container } = renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () => Promise.resolve([]),
      }),
    )

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement()
    })
  })

  it("tells an unfinished rip from a finished duplicate", async () => {
    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([
            buildLeftover(),
            buildLeftover({
              path: "/media/Disc-Rips/Larkham (rip-deck-duplicate-01234567)",
              name: "Larkham (rip-deck-duplicate-01234567)",
              kind: "duplicate",
              occupied_name: "Larkham",
              size_bytes: 22_000_000_000,
              disc_structure: "BDMV",
              detail: "A FINISHED rip that landed beside…",
              is_safe_to_delete: false,
            }),
          ]),
      }),
    )

    expect(
      await screen.findByText("Unfinished"),
    ).toBeInTheDocument()
    expect(
      screen.getByText("Finished — duplicate"),
    ).toBeInTheDocument()

    // The daemon's words, not ours.
    expect(
      screen.getByText("An EMPTY rip folder."),
    ).toBeInTheDocument()

    // 0 bytes reads as "empty", never "0.0 GB" — that exact
    // number is the MSG:5068 signature an operator acts on.
    expect(screen.getByText("empty")).toBeInTheDocument()
    expect(screen.getByText("22.0 GB")).toBeInTheDocument()
  })

  /**
   * ⚠️ **A rip that is RUNNING is the data-loss case.** Its folder
   * has the same name shape as an abandoned one, so it was listed
   * as deletable with its bytes still arriving. The daemon
   * refuses now — and a refusal the operator only meets by
   * pressing Delete is worse than a disabled button, because by
   * then he has already decided to delete it.
   */
  it("⚠️ disables BOTH controls on a rip that is running", async () => {
    const deleteLeftover = vi.fn()
    const renameLeftover = vi.fn()

    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        deleteLeftover,
        fetchLeftovers: () =>
          Promise.resolve([
            buildLeftover({
              detail:
                "A rip is writing into this folder right now — " +
                "job 40000007 is live.",
              is_locked: true,
              is_safe_to_delete: false,
              lock_reason:
                "a rip is writing into this folder right now",
              size_bytes: 30_000_000_000,
            }),
          ]),
        renameLeftover,
      }),
    )

    expect(
      await screen.findByText("Ripping now"),
    ).toBeInTheDocument()

    // Said in plain words, beside the buttons it explains. A
    // disabled control with no reason reads as a broken page.
    expect(
      screen.getByText(
        "Rip Deck will not delete or rename this folder while the rip is running.",
      ),
    ).toBeInTheDocument()

    const clear = screen.getByRole("button", {
      name: "Delete",
    })
    const rename = screen.getByRole("button", {
      name: "Rename",
    })

    expect(clear).toBeDisabled()
    // ⚠️ Rename too. Moving a directory out from under a running
    // `makemkvcon` strands the rip exactly as deleting it does.
    expect(rename).toBeDisabled()

    await userEvent.click(clear)
    await userEvent.click(rename)

    expect(deleteLeftover).not.toHaveBeenCalled()
    expect(renameLeftover).not.toHaveBeenCalled()
  })

  it("⚠️ still LISTS the running rip rather than hiding it", async () => {
    // Hiding it would make this panel disagree with the bay grid
    // about what is on disk, and an operator who cannot see the
    // folder cannot tell "no leftover" from "the panel is not
    // listing one".
    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([
            buildLeftover({
              is_locked: true,
              is_safe_to_delete: false,
              lock_reason: "a rip is writing into it",
            }),
          ]),
      }),
    )

    expect(
      await screen.findByText(
        ".rip-deck-incomplete-abc-123",
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText("Leftover rip folders (1)"),
    ).toBeInTheDocument()
  })

  it("clears one by its exact path", async () => {
    const deleteLeftover = vi.fn(() =>
      Promise.resolve({
        ok: true,
        msg: "Cleared .rip-deck-incomplete-abc-123.",
        leftovers: [],
      }),
    )

    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([buildLeftover()]),
        deleteLeftover,
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Delete" }),
    )

    await waitFor(() => {
      expect(deleteLeftover).toHaveBeenCalledWith({
        path: "/media/Disc-Rips/.rip-deck-incomplete-abc-123",
      })
    })
  })

  it("⚠️ RENDERS a refusal rather than swallowing it", async () => {
    // "That is a finished rip, not a leftover" is the most useful
    // sentence this endpoint produces. It must reach the screen.
    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([buildLeftover()]),
        deleteLeftover: () =>
          Promise.resolve({
            ok: false,
            msg: "Refused to delete: that is a finished rip.",
            leftovers: [buildLeftover()],
          }),
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Delete" }),
    )

    expect(
      await screen.findByText(
        "Refused to delete: that is a finished rip.",
      ),
    ).toBeInTheDocument()

    // Still listed, because nothing was removed.
    expect(
      screen.getByText(".rip-deck-incomplete-abc-123"),
    ).toBeInTheDocument()
  })

  it("⚠️ starts the rename from the name WITHOUT the duplicate marker", async () => {
    // Dropping `(rip-deck-duplicate-…)` is the main reason to
    // rename, so the operator should not have to delete it by
    // hand from a 70-character name.
    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([
            buildLeftover({
              path: "/media/Disc-Rips/Sample Cartoon Hero Squadron - DVD (rip-deck-duplicate-60000008).iso",
              name: "Sample Cartoon Hero Squadron - DVD (rip-deck-duplicate-60000008).iso",
              kind: "duplicate",
              occupied_name:
                "Sample Cartoon Hero Squadron - DVD.iso",
              size_bytes: 8_000_000_000,
              disc_structure: "ISO",
              detail: "A FINISHED rip that landed beside…",
              is_safe_to_delete: false,
            }),
          ]),
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Rename" }),
    )

    expect(
      screen.getByRole("textbox", { name: /New name/ }),
    ).toHaveValue("Sample Cartoon Hero Squadron - DVD.iso")
  })

  it("sends the daemon exactly the name that was typed", async () => {
    const renameLeftover = vi.fn(() =>
      Promise.resolve({
        ok: true,
        msg: "Renamed to Sample Cartoon Hero Squadron Season 2 Disc 2 - DVD.iso.",
        leftovers: [],
      }),
    )

    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([buildLeftover()]),
        renameLeftover,
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Rename" }),
    )

    const field = screen.getByRole("textbox", {
      name: /New name/,
    })
    await userEvent.clear(field)
    await userEvent.type(
      field,
      "Sample Cartoon Hero Squadron Season 2 Disc 2 - DVD",
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Save name" }),
    )

    await waitFor(() => {
      expect(renameLeftover).toHaveBeenCalledWith({
        newName:
          "Sample Cartoon Hero Squadron Season 2 Disc 2 - DVD",
        path: "/media/Disc-Rips/.rip-deck-incomplete-abc-123",
      })
    })
  })

  it("⚠️ RENDERS a refused rename and keeps the old name listed", async () => {
    // "That name is already taken" is the sentence the whole
    // feature exists to be able to say. Nothing moved, so the
    // folder must still be on screen under its old name.
    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([buildLeftover()]),
        renameLeftover: () =>
          Promise.resolve({
            ok: false,
            msg: 'Refused to rename: "Sample Cartoon Hero Squadron - DVD.iso" is already taken.',
            leftovers: [buildLeftover()],
          }),
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Rename" }),
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Save name" }),
    )

    expect(
      await screen.findByText(
        'Refused to rename: "Sample Cartoon Hero Squadron - DVD.iso" is already taken.',
      ),
    ).toBeInTheDocument()

    // ⚠️ Headed for the verb. "Not cleared" over a refused
    // rename contradicts the sentence under it.
    expect(
      screen.getByText("Not renamed"),
    ).toBeInTheDocument()

    expect(
      screen.getByText(".rip-deck-incomplete-abc-123"),
    ).toBeInTheDocument()
  })

  it("closes the form on Cancel without calling the daemon", async () => {
    const renameLeftover = vi.fn(() =>
      Promise.resolve({ ok: true, msg: "", leftovers: [] }),
    )

    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([buildLeftover()]),
        renameLeftover,
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Rename" }),
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Cancel" }),
    )

    expect(
      screen.queryByRole("textbox", { name: /New name/ }),
    ).not.toBeInTheDocument()
    expect(renameLeftover).not.toHaveBeenCalled()
  })

  it("⚠️ disables Delete while the rename form is open", async () => {
    // Deleting the folder you are in the middle of renaming is
    // not a press anybody means to make.
    renderWithProviders(
      <LeftoverRips />,
      createStubDataSource({
        fetchLeftovers: () =>
          Promise.resolve([buildLeftover()]),
      }),
    )

    await userEvent.click(
      await screen.findByRole("button", { name: "Rename" }),
    )

    expect(
      screen.getByRole("button", { name: "Delete" }),
    ).toBeDisabled()
  })
})
