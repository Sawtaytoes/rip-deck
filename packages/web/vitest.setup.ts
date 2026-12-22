import "@testing-library/jest-dom/vitest"
import { applyCiAsyncUtilTimeout } from "@charcuterie/vitest-config/testingLibrarySetup.js"
import { cleanup, configure } from "@testing-library/react"
import { afterEach } from "vitest"

// `findBy*` and `waitFor` keep Testing Library's own 1000ms clock
// and do not read Vitest's `testTimeout`. Raise it on CI via the
// shared setup helper so starved shared-runner runs do not flake.
applyCiAsyncUtilTimeout(configure)

// Unmount between tests, explicitly. Testing Library registers
// this itself only when vitest runs with `globals: true`, and
// this repo does not — so without it every render in a file
// stacks up in one document and the second test's query finds
// the first test's card. That failure reads as a duplicate-text
// bug in the component, which is a long way from the truth.
afterEach(cleanup)
