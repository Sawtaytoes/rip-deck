import {
  Ban,
  Disc3,
  RotateCcw,
  RotateCw,
  ShieldCheck,
  XCircle,
} from "lucide-react"
import type { ReactNode } from "react"

import type { BayAction } from "../types"

/** Decorative Lucide glyph for each bay/job action button. */
export function bayActionIcon(
  action: BayAction,
): ReactNode {
  switch (action) {
    case "clear_quarantine":
      return (
        <ShieldCheck
          aria-hidden="true"
          className="size-4"
        />
      )
    case "keep_trying":
      return (
        <RotateCw aria-hidden="true" className="size-4" />
      )
    case "give_up":
      return <Ban aria-hidden="true" className="size-4" />
    case "retry_in_another_drive":
      return <Disc3 aria-hidden="true" className="size-4" />
    case "cancel":
      return (
        <XCircle aria-hidden="true" className="size-4" />
      )
    case "reset_bay":
      return (
        <RotateCcw aria-hidden="true" className="size-4" />
      )
  }
}
