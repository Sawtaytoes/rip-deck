import type { Meta, StoryObj } from "@storybook/react-vite"

import type { TowerAlert } from "../types"
import { TowerAlerts } from "./TowerAlerts"

/**
 * The tower banner for drives that left the USB bus together. Fixture
 * data only: the bay labels, drive names, and port paths are made up.
 */
const meta = {
  title: "Rip Deck/TowerAlerts",
  component: TowerAlerts,
  parameters: { layout: "padded" },
} satisfies Meta<typeof TowerAlerts>

export default meta

type Story = StoryObj<typeof meta>

const disconnectAlert = (
  bays: number[],
  message: string,
): TowerAlert => ({
  id: "disconnect:job-1-1000000",
  is_shared_event: true,
  verdict: "hub_fault",
  subject: "hub",
  action: "check_hub",
  message,
  confidence: "confirmed",
  is_announceable: false,
  drive_ids: bays.map((bay) => `6-3.1.2.${String(bay)}`),
  labels: bays.map(
    (bay) => `Bay ${String(bay)} - Example drive`,
  ),
})

const DISCONNECT_MESSAGE =
  "Several drives on the same USB hub left the USB bus together — " +
  "this is the hub or its power, not your discs. Press Reset bay on " +
  "each of them to rip its disc again."

const DISCONNECT_KEY_MESSAGE =
  "Several drives on the same USB hub left the USB bus together — " +
  "this is the hub or its power, not your discs. MakeMKV's key has " +
  "also expired: refresh it first, then press Reset bay on each of " +
  "them to rip its disc again."

/** One event, three bays: one alert naming all of them. */
export const SharedDisconnect: Story = {
  args: {
    alerts: [
      disconnectAlert([2, 3, 4], DISCONNECT_MESSAGE),
    ],
  },
}

/** Two bays were reset. The banner stays until the last one is. */
export const SharedDisconnectOneBayLeft: Story = {
  args: {
    alerts: [disconnectAlert([4], DISCONNECT_MESSAGE)],
  },
}

/** A bay of the event also reported an expired key. */
export const SharedDisconnectWithExpiredKey: Story = {
  args: {
    alerts: [
      disconnectAlert([2, 3, 4], DISCONNECT_KEY_MESSAGE),
    ],
  },
}
