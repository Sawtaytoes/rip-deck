import { createVitestConfig } from "@charcuterie/vitest-config"

export default createVitestConfig({
  test: {
    browser: { enabled: false },
    globals: false,
    name: "daemon",
    include: ["src/**/*.test.ts"],
    // Every makemkvcon spawn first writes MakeMKV's privacy
    // settings into `$HOME/.MakeMKV/settings.conf`. Each test
    // file gets its own empty HOME, so no test writes to the
    // real one.
    setupFiles: ["./src/isolateHomeForTests.ts"],
  },
})
