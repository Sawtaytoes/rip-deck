import { realpath, writeFile } from "node:fs/promises"

export const USB_UNBIND_PATH = "/run/rip-deck-usb/unbind"
export const USB_BIND_PATH = "/run/rip-deck-usb/bind"

export type UsbResetDeps = {
  resolvePath: (path: string) => Promise<string>
  write: (path: string, value: string) => Promise<void>
  wait: (input: {
    milliseconds: number
    /**
     * The process must not end before this wait does.
     *
     * A timer holds the Node process open unless it is
     * unreferenced. Every other wait in this daemon is
     * unreferenced, so that a finished command can exit
     * (`unrefTimers.ts`). The wait between the unbind and the
     * bind is the exception; see `resetUsbDrive`.
     */
    isHoldingProcessOpen: boolean
  }) => Promise<void>
}

export const defaultUsbResetDeps: UsbResetDeps = {
  resolvePath: realpath,
  write: writeFile,
  wait: async ({ milliseconds, isHoldingProcessOpen }) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, milliseconds)

      if (!isHoldingProcessOpen) timer.unref()
    })
  },
}

/**
 * Disconnect and reconnect one optical drive at its exact USB port.
 * The stable drive id must occur as a USB interface in its sysfs path.
 * This prevents a caller from resetting a parent hub or another bay.
 *
 * ⚠️ **The process stays open from the unbind until the bind.**
 * A drive that is unbound and never bound again is gone from the
 * bus until someone replugs it or turns it off and on. The
 * watcher stops waiting for a slow reset after ten seconds, and
 * the daemon can then finish shutting down while this function
 * is still between its two writes. So the wait between them
 * holds the process open, and only the wait after the bind is
 * unreferenced. A SIGKILL in that window still leaves the drive
 * unbound; nothing in user space can cover that.
 */
export const resetUsbDrive = async (
  input: { driveId: string; kernelName: string },
  deps: UsbResetDeps = defaultUsbResetDeps,
): Promise<void> => {
  if (!/^\d+-\d+(?:\.\d+)*$/.test(input.driveId)) {
    throw new Error("The bay has an invalid USB drive id.")
  }

  const devicePath = await deps.resolvePath(
    `/sys/block/${input.kernelName}/device`,
  )
  const interfaceSegment = devicePath
    .split("/")
    .find((segment) =>
      segment.startsWith(`${input.driveId}:`),
    )

  if (interfaceSegment === undefined) {
    throw new Error(
      "The current device path does not match this bay's stable USB id.",
    )
  }

  await deps.write(USB_UNBIND_PATH, input.driveId)
  await deps.wait({
    milliseconds: 1_500,
    isHoldingProcessOpen: true,
  })
  await deps.write(USB_BIND_PATH, input.driveId)
  await deps.wait({
    milliseconds: 1_500,
    isHoldingProcessOpen: false,
  })
}
