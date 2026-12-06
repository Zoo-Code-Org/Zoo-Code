import { spawn } from "child_process"

/**
 * A clipboard write command resolved for one platform.
 */
export interface ClipboardCommand {
	command: string
	args: string[]
}

/**
 * Resolve the platform clipboard command.
 *
 * Returns null when the platform has no supported clipboard tool, so callers
 * can treat the copy as failed instead of crashing.
 */
export function getClipboardCommand(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv = process.env,
): ClipboardCommand | null {
	switch (platform) {
		case "darwin":
			return { command: "pbcopy", args: [] }
		case "win32":
			return { command: "clip", args: [] }
		case "linux":
			// Wayland sessions provide wl-copy; X11 sessions provide xclip.
			return env.WAYLAND_DISPLAY
				? { command: "wl-copy", args: [] }
				: { command: "xclip", args: ["-selection", "clipboard"] }
		default:
			return null
	}
}

/**
 * Write text to the system clipboard.
 *
 * Resolves false when the platform has no clipboard tool, the tool cannot be
 * spawned, or the tool exits non-zero, so callers can show a failure toast.
 */
export async function copyTextToClipboard(
	text: string,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	const cmd = getClipboardCommand(platform)
	if (!cmd) {
		return false
	}

	return new Promise<boolean>((resolve) => {
		try {
			const child = spawn(cmd.command, cmd.args, { stdio: ["pipe", "ignore", "ignore"] })
			// The first resolve wins; later events are ignored by the promise.
			child.on("error", () => resolve(false))
			child.on("close", (code) => resolve(code === 0))
			child.stdin?.on("error", () => resolve(false))
			child.stdin?.end(text)
		} catch {
			resolve(false)
		}
	})
}
