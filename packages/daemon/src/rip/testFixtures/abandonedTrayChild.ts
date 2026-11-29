import {
  defaultTrayDeps,
  runTrayCommand,
} from "../tray.ts"

/**
 * A process that abandons a tray child and then has nothing left
 * to do. Run by `tray.test.ts` as its own process, never imported.
 *
 * The child is a real process, started through the real
 * `defaultTrayDeps`, that writes its pid to the file named in
 * `argv[2]` and then sleeps for a minute. The only fake is `kill`,
 * which does nothing: that is what SIGKILL does to a process the
 * kernel holds in an uninterruptible wait, and it is the one part
 * of the failure a test cannot produce for real.
 *
 * ⚠️ This file ends without `process.exit()`, on purpose. Node
 * exits only when no referenced handle is left, so this process
 * ending by itself is the proof that the abandoned child no
 * longer holds it open.
 */

const pidFilePath = process.argv[2]

const result = await runTrayCommand(
  {
    action: "open",
    devPath: "/dev/null",
    eject: {
      command: process.execPath,
      // Everything after `--` is the child's own argv, so the
      // tray arguments that follow are accepted and ignored.
      prefixArgs: [
        "-e",
        "require('node:fs').writeFileSync(" +
          "process.argv[1], String(process.pid)); " +
          "setTimeout(() => {}, 60_000)",
        "--",
        pidFilePath,
      ],
    },
    timeoutMs: 1_500,
    killGraceMs: 200,
  },
  {
    startProcess: (params) => ({
      ...defaultTrayDeps.startProcess(params),
      kill: () => {},
    }),
  },
)

console.log(
  JSON.stringify({
    isStuck: result.stuckChild !== undefined,
    isTimedOut: result.isTimedOut,
  }),
)
