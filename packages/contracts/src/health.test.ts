import { describe, expect, it } from "vitest"
import {
  KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION,
  KEY_FIRST_RESET_INSTRUCTION,
  RESET_BAY_INSTRUCTION,
  withKeyFirstInstructions,
} from "./health.ts"

describe("putting MakeMKV's key first in a saved outcome", () => {
  // A made-up folder whose name repeats both instructions, which
  // an operator's path may do.
  const path = `/made-up/${KEY_DATABASE_RESET_INSTRUCTION}. ${RESET_BAY_INSTRUCTION}/.rip-deck-incomplete-0a1b`

  it.each([
    ["kept", `Partial output KEPT at ${path}`],
    [
      "no longer there",
      `Partial output was kept at ${path}, but that folder is no longer there`,
    ],
    [
      "not checked",
      `Rip Deck could not check whether partial output is at ${path}`,
    ],
  ])(
    "rewrites the instruction and keeps a partial-output clause (%s) as written",
    (_state, clause) => {
      const text = `The disc is not at fault. ${KEY_DATABASE_RESET_INSTRUCTION} when the drive is back. ${clause}`

      expect(withKeyFirstInstructions(text)).toBe(
        `The disc is not at fault. ${KEY_FIRST_KEY_DATABASE_RESET_INSTRUCTION} when the drive is back. ${clause}`,
      )
    },
  )

  it("puts the key first in a lost drive's instruction", () => {
    expect(
      withKeyFirstInstructions(
        `The disc is not at fault. ${RESET_BAY_INSTRUCTION}. Partial output KEPT at ${path}`,
      ),
    ).toBe(
      `The disc is not at fault. ${KEY_FIRST_RESET_INSTRUCTION}. Partial output KEPT at ${path}`,
    )
  })

  it("changes nothing the second time", () => {
    const once = withKeyFirstInstructions(
      `The disc is not at fault. ${KEY_DATABASE_RESET_INSTRUCTION}. Partial output KEPT at ${path}`,
    )

    expect(withKeyFirstInstructions(once)).toBe(once)
  })
})
