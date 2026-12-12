import { execFileSync } from "node:child_process"

import { getErrorCode } from "../../../utils/errorCode"
import { BaseTerminal } from "../BaseTerminal"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { ExecaTerminal } from "../ExecaTerminal"

describe.skipIf(process.platform === "win32")("Unix terminal cancellation", () => {
	const cases = [
		{ description: "its shell has already exited", newSession: false },
		...(process.platform === "linux" ? [{ description: "its child started a new session", newSession: true }] : []),
	]

	it.each(cases)(
		"cancels a command when $description",
		async ({ newSession }) => {
			const terminal = new ExecaTerminal(1, process.cwd())
			terminal.busy = true
			const setActiveStream = vi.spyOn(terminal, "setActiveStream")
			const command = new ExecaTerminalProcess(terminal)
			terminal.process = command
			const previousShell = BaseTerminal.getExecaShellPath()
			BaseTerminal.setExecaShellPath("/bin/sh")
			let childPid: number | undefined
			const receivedChildPid = new Promise<void>((resolve) => {
				command.on("line", (line) => {
					const pid = Number(line.trim())
					if (Number.isSafeInteger(pid) && pid > 0) {
						childPid = pid
						resolve()
					}
				})
			})
			const prefix = newSession ? "setsid " : ""
			const wait = newSession ? "; wait" : ""
			const running = command.run(prefix + "sleep 6 & printf '%s\\n' \"$!\"" + wait)
			try {
				await receivedChildPid
				const shellPid = setActiveStream.mock.calls[0]?.[1]
				expect(shellPid).toBeTypeOf("number")
				if (shellPid === undefined) throw new Error("Shell PID missing")
				if (newSession) {
					const observedPid = childPid
					if (observedPid === undefined) throw new Error("Child PID missing")
					await vi.waitFor(() => {
						const group = execFileSync("ps", ["-o", "pgid=", "-p", String(observedPid)], {
							encoding: "utf8",
						})
						expect(Number(group.trim())).toBe(observedPid)
					})
				} else {
					await vi.waitFor(() => {
						let errorCode: string | undefined
						try {
							process.kill(shellPid, 0)
						} catch (error) {
							errorCode = getErrorCode(error)
						}
						expect(errorCode).toBe("ESRCH")
					})
				}
				expect(terminal.busy).toBe(true)
				command.abort()
				let completed = false
				void running.then(() => {
					completed = true
				})
				await vi.waitFor(() => expect(completed).toBe(true), { timeout: 2_000 })
				expect(terminal.busy).toBe(false)
			} finally {
				if (terminal.busy && childPid !== undefined) {
					try {
						process.kill(childPid, "SIGKILL")
					} catch (error) {
						if (getErrorCode(error) !== "ESRCH") console.error("Failed to stop the test child:", error)
					}
				}
				await running
				BaseTerminal.setExecaShellPath(previousShell)
			}
		},
		8_000,
	)
})
