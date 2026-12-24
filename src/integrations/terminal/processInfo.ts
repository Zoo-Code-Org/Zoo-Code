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
 * Mirrors how procps renders a command line (probed on Linux): each LF
 * inside an argument becomes one space, a CR or a tab renders as "?", and
 * `getProcessArgs()` trims the output. Interior spacing stays significant.
 * A ps implementation that renders CR or tab differently rejects the wrapper
 * for such commands and keeps the shell pid.
 */
const normalizeArgs = (value: string) =>
	value
		.replace(/\n/g, " ")
		.replace(/[\r\t]/g, "?")
		.trim()

/**
 * Decides whether a root command line is still the original wrapper shell
 * running the spawned command: `<shell> -c <command>` with OUR command text.
 * Both sides are compared in their lookup representation (whitespace
 * normalized), so a command with trailing spaces or a newline still matches
 * its `ps` rendering. The comparison accepts the configured shell path
 * verbatim first, so a path with spaces (`/tmp/My Shell/bash`) still matches;
 * the base-name compare over the head before the first ` -c ` separator
 * covers shells the OS resolved to a different path and keeps spaces intact.
 * The command text must match in both branches: a replacement root can
 * reproduce the shell shape (`exec /bin/bash -c '...'` leaves the root at
 * `/bin/bash -c ...`), but it runs a different script, so its pid already
 * names the command.
 */
export function isWrapperShellArgs(rootArgs: string, shellPath: string, command: string): boolean {
	const expected = normalizeArgs(`${shellPath} -c ${command}`)
	const actual = normalizeArgs(rootArgs)

	if (actual === expected) {
		return true
	}

	const separator = actual.indexOf(" -c ")

	return (
		separator > 0 &&
		lastSegment(actual.slice(0, separator)) === lastSegment(shellPath) &&
		actual.slice(separator + 4) === normalizeArgs(command)
	)
}
