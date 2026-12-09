import { execFile } from "child_process"
import { promisify } from "util"

const execFileAsync = promisify(execFile)

/**
 * Reads the full command line of one process (`ps -o args`).
 *
 * Returns undefined when the lookup is unavailable (for example on Windows,
 * or for a process that is already gone). The caller keeps its previous
 * behavior then, so a failed lookup never changes what the caller reports.
 */
export async function getProcessArgs(pid: number): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "args="], {
			timeout: 2_000,
		})
		const args = stdout.trim()

		return args === "" ? undefined : args
	} catch {
		return undefined
	}
}

/** Last path segment of a value, for both separator styles. */
const lastSegment = (value: string) => value.split(/[\\/]/).pop() ?? ""

/**
 * Decides whether a root command line still looks like the spawned wrapper
 * shell (`<shell> -c <command>`). The comparison uses the base name of the
 * first token, because the resolved process path can differ from the shell
 * path the extension configured. A root that lost that shape replaced itself
 * with the command (explicit `exec`, or the shell's single-command
 * optimization), so its pid already names the command.
 */
export function isWrapperShellArgs(rootArgs: string, shellPath: string): boolean {
	const tokens = rootArgs.split(" ")

	return lastSegment(tokens[0] ?? "") === lastSegment(shellPath) && tokens[1] === "-c"
}
