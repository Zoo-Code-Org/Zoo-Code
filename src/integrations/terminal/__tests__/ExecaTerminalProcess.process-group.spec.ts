import { getErrorCode } from "../../../utils/errorCode"
import { BaseTerminal } from "../BaseTerminal"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { ExecaTerminal } from "../ExecaTerminal"

it.skipIf(process.platform === "win32")(
	"cancels a command whose shell already exited but whose child keeps output open",
	async () => {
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
		const running = command.run("sleep 6 & printf '%s\\n' \"$!\"")
		try {
			await receivedChildPid
			const shellPid = setActiveStream.mock.calls[0]?.[1]
			expect(shellPid).toBeTypeOf("number")
			if (shellPid === undefined) throw new Error("Shell PID missing")
			await vi.waitFor(() => {
				let errorCode: string | undefined
				try {
					process.kill(shellPid, 0)
				} catch (error) {
					errorCode = getErrorCode(error)
				}
				expect(errorCode).toBe("ESRCH")
			})
			expect(terminal.busy).toBe(true)
			command.abort()
			let completed = false
			void running.then(() => {
				completed = true
			})
			await vi.waitFor(() => expect(completed).toBe(true), { timeout: 1_000 })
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
