import type { ColorSchemeIcons } from "@charcuterie/ui"
import { ColorSchemeSwitcher } from "@charcuterie/ui"
import { Monitor, Moon, Sun } from "lucide-react"
import type { ReactNode } from "react"

/**
 * The colour-scheme control in the header: one cycling button,
 * light → dark → **system**, that follows the OS by default and
 * remembers the operator's pick.
 *
 * `@charcuterie/ui`'s `ColorSchemeSwitcher` is the whole engine —
 * it wires `useColorScheme` to the three browser defaults from
 * `@charcuterie/logic/browser` (`matchMedia` + `localStorage` +
 * `data-scheme` on `<html>`), so this file only hands it its
 * Lucide glyphs. The persisted key is the shared default
 * (`charcuterie-scheme`), which is the same key
 * `index.html`'s first-paint script reads — the two must agree or
 * the page flashes the wrong theme for a frame.
 */

const SCHEME_ICONS: ColorSchemeIcons = {
  dark: (
    <Moon
      aria-hidden="true"
      className="size-[1.15em] shrink-0"
    />
  ),
  light: (
    <Sun
      aria-hidden="true"
      className="size-[1.15em] shrink-0"
    />
  ),
  system: (
    <Monitor
      aria-hidden="true"
      className="size-[1.15em] shrink-0"
    />
  ),
}

export function SchemeSwitcher(): ReactNode {
  return (
    <ColorSchemeSwitcher
      icons={SCHEME_ICONS}
      intent="neutral"
    />
  )
}
