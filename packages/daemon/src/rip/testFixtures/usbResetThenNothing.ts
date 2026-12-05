import { appendFile } from "node:fs/promises"
import {
  defaultUsbResetDeps,
  resetUsbDrive,
} from "../usbReset.ts"

/**
 * A process that starts a USB reset and then has nothing left to
 * do. Run by `usbReset.test.ts` as its own process, never
 * imported.
 *
 * The two writes go to the file named in `argv[2]` instead of to
 * the kernel, one line each. The waits are the real ones, from
 * `defaultUsbResetDeps`, because they are what is under test.
 *
 * ⚠️ The reset is NOT awaited and this file ends without
 * `process.exit()`, on purpose. That is the daemon after
 * `stop()` gave up on a slow reset: nothing else holds the
 * process open, so whether the bind is written depends only on
 * the wait between the two writes.
 */

const writeLogPath = process.argv[2]

void resetUsbDrive(
  { driveId: "7-5.6.8.1", kernelName: "sr3" },
  {
    resolvePath: () =>
      Promise.resolve(
        "/sys/devices/pci/usb7/7-5/7-5.6/7-5.6.8/7-5.6.8.1/7-5.6.8.1:1.0/host9/target9:0:0/9:0:0:0/block/sr3",
      ),
    write: async (path) => {
      await appendFile(writeLogPath, `${path}\n`)
    },
    wait: defaultUsbResetDeps.wait,
  },
)
