import { describe, expect, it } from "vitest"
import {
  isConfidentMatch,
  normaliseForComparison,
  parseDiscLabel,
} from "./discQuery.ts"

/**
 * Where a wrong poster would be born.
 *
 * Every card that ever shows the wrong film gets there through
 * this file: either the normaliser turned a label into somebody
 * else's title, or the confidence check let a near-miss
 * through. Both are pure functions, so all of it is testable
 * without a disc, a key or a network.
 *
 * `KITE - BONUS DISC` is a synthetic reproduction of the format
 * of a real `CINFO:2` string that `identifyDisc` read off the
 * tower on 2026-07-26.
 */

describe("parseDiscLabel", () => {
  it("keeps the raw label exactly as it was read", () => {
    // The only way to explain a wrong poster after the fact, so
    // it is never normalised in place.
    expect(parseDiscLabel("KITE_BONUS_DISC").rawLabel).toBe(
      "KITE_BONUS_DISC",
    )
  })

  it("turns a real volume label into a film title", () => {
    expect(parseDiscLabel("KITE - BONUS DISC")).toEqual({
      rawLabel: "KITE - BONUS DISC",
      title: "kite",
      year: null,
      discNumber: null,
      discTotal: null,
    })
  })

  it("reads underscores as spaces", () => {
    expect(parseDiscLabel("THE_LATTICE").title).toBe(
      "the lattice",
    )
  })

  it.each([
    ["THE_LATTICE_D1", "the lattice", 1, null],
    ["THE LATTICE DISC 2", "the lattice", 2, null],
    ["THE LATTICE DISC 2 OF 3", "the lattice", 2, 3],
    ["THE LATTICE CD2", "the lattice", 2, null],
  ])(
    "%s numbers itself disc %s",
    (label, title, discNumber, discTotal) => {
      // The disc number exists only in the label — no lookup
      // knows which disc of a set is in this tray.
      expect(parseDiscLabel(label)).toMatchObject({
        title,
        discNumber,
        discTotal,
      })
    },
  )

  it.each([
    "KITE THEATRICAL CUT",
    "KITE DIRECTORS CUT",
    "KITE DIRECTORS EDITION",
    "KITE DIRECTOR'S EDITION",
    "KITE DIRECTOR EDITION",
    "KITE EXTENDED EDITION",
    "KITE SPECIAL FEATURES",
    "KITE WIDESCREEN",
    "KITE BLU RAY",
    "KITE 4K",
  ])("strips the edition noise from %s", (label) => {
    expect(parseDiscLabel(label).title).toBe("kite")
  })

  it("strips DIRECTOR_EDITION off a tower-style label", () => {
    // A made-up label in the shape the tower reported on
    // 2026-09-08, when such a label had no poster. Underscores
    // were never the problem — they normalise away correctly.
    // The label kept `director edition`, because only the `cut`
    // spellings of that family were listed as noise.
    expect(
      parseDiscLabel("SKY_HARBOR_TMP_DIRECTOR_EDITION")
        .title,
    ).toBe("sky harbor tmp")
  })

  it("strips a disc number and an edition together", () => {
    expect(parseDiscLabel("KITE_BONUS_D2")).toMatchObject({
      title: "kite",
      discNumber: 2,
    })
  })

  it("takes a year out of the title and reports it", () => {
    expect(parseDiscLabel("SEQUEL_2_2018")).toMatchObject({
      title: "sequel 2",
      year: 2018,
    })
  })

  it("does not read a title that IS a year as a year", () => {
    // A digits-only label is a date or a serial far more often
    // than it is the film *2012*, so it is refused outright —
    // but it is refused as a LABEL, never mistaken for a year
    // and turned into an empty query with `y=2012`, which
    // would match whatever OMDb felt like.
    expect(parseDiscLabel("2012")).toMatchObject({
      title: null,
      year: null,
    })
  })

  it.each([
    "DVD_VIDEO",
    "AUDIO_CD",
    "NEW VOLUME",
    "UNTITLED",
    "VIDEO_TS",
    "",
    "  ",
    "01",
  ])("refuses to query the generic label %s", (label) => {
    // A generic label identifies no work, and OMDb will happily
    // answer *something* for most of them. A card with no
    // thumbnail beats a card showing the wrong film.
    expect(parseDiscLabel(label).title).toBeNull()
  })

  it("never strips a label away to nothing", () => {
    // `BONUS` is in the noise table, but a disc genuinely
    // called that has nothing else to ask about.
    expect(parseDiscLabel("BONUS").title).toBe("bonus")
  })

  it("keeps a volume number, which names a work", () => {
    // *Kill Bill Vol. 1* and *Vol. 2* are different films with
    // different posters, so `vol` is deliberately not noise.
    expect(parseDiscLabel("KILL_BILL_VOL_1").title).toBe(
      "kill bill vol 1",
    )
  })
})

describe("isConfidentMatch", () => {
  it.each([
    [
      "star wars episode iv a new hope",
      "Star Wars: Episode IV - A New Hope",
    ],
    ["the lattice", "The Lattice"],
    ["fast and furious", "Fast & Furious"],
  ])("accepts %s answered by %s", (query, candidate) => {
    expect(isConfidentMatch({ query, candidate })).toBe(
      true,
    )
  })

  it.each([
    ["rocky iv", "Rocky"],
    ["kite", "Kite: Director's Cut"],
    ["the lattice", "The Lattice Reloaded"],
  ])("refuses %s answered by %s", (query, candidate) => {
    // Strict on purpose, and it will say no to matches a human
    // would accept. The error is pushed towards "no poster".
    expect(isConfidentMatch({ query, candidate })).toBe(
      false,
    )
  })

  it("refuses an empty query, whatever comes back", () => {
    expect(
      isConfidentMatch({ query: "", candidate: "" }),
    ).toBe(false)
  })
})

describe("normaliseForComparison", () => {
  it("drops punctuation and folds case", () => {
    expect(
      normaliseForComparison("Spider-Man: No.2!"),
    ).toBe("spider man no 2")
  })
})
