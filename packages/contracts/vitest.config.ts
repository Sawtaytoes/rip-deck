import { createVitestConfig } from "@charcuterie/vitest-config"

export default createVitestConfig({
  test: {
    browser: { enabled: false },
    globals: false,
    name: "contracts",
    include: ["src/**/*.test.ts"],
  },
})
