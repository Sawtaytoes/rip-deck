import type { Meta, StoryObj } from "@storybook/react-vite"

import { VerdictBadge } from "./VerdictBadge"

/**
 * Pure props, no providers — the health engine's verdict as the
 * operator reads it. `ok` renders nothing on purpose (a calm chip
 * on all nine bays is nine chips saying nothing), so there is no
 * `ok` story to look at.
 */
const meta = {
  title: "Rip Deck/VerdictBadge",
  component: VerdictBadge,
  parameters: { layout: "padded" },
  args: {
    confidence: "confirmed",
    evidence: [],
    isShared: false,
  },
} satisfies Meta<typeof VerdictBadge>

export default meta

type Story = StoryObj<typeof meta>

export const Scratched: Story = {
  args: {
    verdict: "disc_scratched",
    message:
      "12 read errors clustered near the disc edge — a scratch, most likely.",
    evidence: [
      "read_error_count = 12",
      "errors clustered at 92–98% of the disc radius",
    ],
  },
}

/** `suspected` reads differently from `confirmed` — only `confirmed` may announce. */
export const SuspectedDirty: Story = {
  args: {
    verdict: "disc_dirty",
    confidence: "suspected",
    message:
      "Throughput keeps dipping — the disc may need a wipe.",
  },
}

export const DriveFailing: Story = {
  args: {
    verdict: "drive_failing",
    message: "The drive stopped responding mid-read.",
    evidence: ["204 read errors", "no progress for 90s"],
  },
}

/**
 * Shared: this bay's trouble is one a tower-wide alert already
 * states in full, so the badge defers rather than repeating it nine
 * times.
 */
export const SharedWithTower: Story = {
  args: {
    verdict: "hub_fault",
    isShared: true,
    message: "Part of the tower-wide problem above.",
  },
}

/**
 * A published hub verdict that defers to the banner. The banner
 * names the hub; the card keeps this bay's own lines: its way
 * back and where its partial copy was kept.
 */
export const SharedHubWithOwnLines: Story = {
  args: {
    verdict: "hub_fault",
    confidence: "suspected",
    isShared: true,
    message:
      "Several drives on the same USB hub left the USB bus together.",
    evidence: [
      "2 drives under 6-3.1.2 left the USB bus during their rips.",
      "The drive left the USB bus during the rip, so the rip " +
        "stopped. The disc is not at fault. Press Reset bay to " +
        "rip it again. Partial output KEPT at /made-up/incomplete",
    ],
  },
}

/**
 * A bay of a shared disconnect whose key had also expired. It does
 * not defer to the banner: the banner is about the hub, and this
 * bay cannot rip again until the key is refreshed.
 */
export const ExpiredKeyInSharedEvent: Story = {
  args: {
    verdict: "key_expired",
    confidence: "suspected",
    message:
      "MakeMKV's key has expired. Every rip will fail until it is refreshed.",
    evidence: [
      "MakeMKV reported an expired or invalid key.",
    ],
  },
}

/**
 * A disc MakeMKV could not decrypt: its key database has no key
 * for it. Not the disc, and not MakeMKV's own key.
 */
export const DiscKeyUnknown: Story = {
  args: {
    verdict: "volume_key_unknown",
    confidence: "confirmed",
    message:
      "MakeMKV does not have this disc's decryption key, so it could not decrypt the video. The disc is not at fault. Update the key database, then press Reset bay.",
    evidence: [
      'MakeMKV reported "The volume key is unknown for this disc" (MSG:3303).',
      "No disc evidence was collected: nothing was decrypted.",
    ],
  },
}

/**
 * The same bay with the publish gate shut. It points at the banner
 * and keeps its own outcome sentence, as the rip writes it: the
 * drive left, and the way back names the key first.
 */
export const SharedWithKeyWhileGateShut: Story = {
  args: {
    verdict: "unknown",
    confidence: "suspected",
    isShared: true,
    message:
      "Not enough information to judge this rip yet.",
    evidence: [
      "stall_timeout (exit 143). The drive left the USB bus " +
        "during the rip, so the rip stopped. The disc is not at " +
        "fault. MakeMKV's key has expired: refresh it first, then " +
        "press Reset bay to rip it again. Partial output KEPT at " +
        "/made-up/incomplete",
    ],
  },
}
