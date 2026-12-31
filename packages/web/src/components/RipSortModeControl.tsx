import type { SegmentedItem } from "@charcuterie/ui"
import { SegmentedControl } from "@charcuterie/ui"
import { Clock, Hash } from "lucide-react"

import type { RipSortMode } from "../ripSort"

const GROUP_LABEL = "order"

const SORT_MODES: readonly SegmentedItem[] = [
  {
    value: "bay",
    label: (
      <span className="inline-flex items-center gap-1">
        <Hash
          aria-hidden="true"
          className="size-3.5 shrink-0"
        />
        <span>bay number</span>
      </span>
    ),
  },
  {
    value: "finishing-soonest",
    label: (
      <span className="inline-flex items-center gap-1">
        <Clock
          aria-hidden="true"
          className="size-3.5 shrink-0"
        />
        <span>finishing soonest</span>
      </span>
    ),
  },
]

/** A compact, mutually-exclusive choice from the shared UI. */
export function RipSortModeControl({
  mode,
  onChoose,
}: {
  mode: RipSortMode
  onChoose: (mode: RipSortMode) => void
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-content-muted text-sm">
        {GROUP_LABEL}
      </span>

      <SegmentedControl
        items={SORT_MODES}
        label={GROUP_LABEL}
        onChange={(value) => {
          if (
            value === "bay" ||
            value === "finishing-soonest"
          ) {
            onChoose(value)
          }
        }}
        selectedValue={mode}
        size="sm"
      />
    </div>
  )
}
