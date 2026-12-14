import { describe, expect, it } from "vitest"

// `?raw` inlines the daemon's source as a string, so this test
// reads the daemon's list without importing `@rip-deck/daemon`,
// which must stay out of the browser bundle (see `src/types.ts`),
// and without `node:fs`, which the browser suite does not have.
import daemonFixturesSource from "../../daemon/src/api/fixtures.ts?raw"
import {
  DEFAULT_FIXTURE,
  FIXTURE_NAMES,
  isFixtureName,
  readFixtureName,
} from "./fixture"

/**
 * The names in the daemon's `FIXTURE_NAMES` literal, in order.
 *
 * Line comments are removed first, so a quoted word in a comment
 * inside the list is not read as a name.
 */
const readDaemonFixtureNames = (
  source: string,
): string[] => {
  const list = source.match(
    /export const FIXTURE_NAMES = \[([^\]]*)\] as const/,
  )?.[1]

  if (list === undefined) {
    throw new Error(
      "FIXTURE_NAMES not found in the daemon's fixtures.ts",
    )
  }

  return Array.from(
    list.replace(/\/\/.*$/gm, "").matchAll(/"([^"]+)"/g),
    (match) => match[1],
  )
}

describe("readFixtureName", () => {
  it("asks for the RACK when no fake is named", () => {
    // The whole point. The daemon serves this page and `/json`
    // on one origin, so a bare `/` is somebody standing at the
    // tower asking what it is doing — answering with nine
    // invented rips is the failure this project keeps having.
    expect(readFixtureName("")).toBeNull()
    expect(readFixtureName("?poll=1")).toBeNull()

    // The default did not disappear, it moved to the only place
    // it is true: with no backend there is nothing else to draw.
    expect(DEFAULT_FIXTURE).toBe("nine-rips")
  })

  it("returns a named scenario", () => {
    expect(readFixtureName("?fake=hub-fault")).toBe(
      "hub-fault",
    )
    expect(readFixtureName("?fake=empty")).toBe("empty")
  })

  // A mistyped URL should show the dashboard, not a stack
  // trace — the person typing it is standing at the rack. And
  // the rack is exactly what it should fall back to.
  it("falls back rather than throwing on an unknown name", () => {
    expect(readFixtureName("?fake=nonsense")).toBeNull()
  })

  it("recognises exactly the daemon's fixture names", () => {
    // Read from the daemon's own source, not spelled out here.
    // A hard-coded copy went red when THIS list changed and
    // stayed silent when the daemon's did, which is how
    // `three-outcomes` came to exist on the daemon and nowhere
    // here: `?fake=three-outcomes` quietly showed the real rack.
    // Comparing the two lists makes an addition on either side
    // a red test.
    const daemonNames = readDaemonFixtureNames(
      daemonFixturesSource,
    )

    expect([...FIXTURE_NAMES]).toEqual(daemonNames)
    expect(isFixtureName("verdicts")).toBe(true)
    expect(isFixtureName("Verdicts")).toBe(false)
  })

  it("reads the daemon's list rather than finding nothing", () => {
    // The comparison above is only as good as the parse. A
    // reformat that hid the list from the pattern would compare
    // nothing to nothing, so pin the parse to names that must be
    // there and to a list of real length.
    const daemonNames = readDaemonFixtureNames(
      daemonFixturesSource,
    )

    expect(daemonNames.length).toBeGreaterThanOrEqual(13)
    expect(daemonNames).toContain("empty")
    expect(daemonNames).toContain("three-outcomes")
    expect(new Set(daemonNames).size).toBe(
      daemonNames.length,
    )
  })
})
