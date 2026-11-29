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
  { driveId: "2-2.3.4.1", kernelName: "sr3" },
  {
    resolvePath: () =>
      Promise.resolve(
        "/sys/devices/pci/usb2/2-2/2-2.3/2-2.3.4/2-2.3.4.1/2-2.3.4.1:1.0/host25/target25:0:0/25:0:0:0/block/sr3",
      ),
    write: async (path) => {
      await appendFile(writeLogPath, `${path}\n`)
    },
    wait: defaultUsbResetDeps.wait,
  },
)
