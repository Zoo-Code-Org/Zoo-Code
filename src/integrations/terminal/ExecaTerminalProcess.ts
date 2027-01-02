import { execa, ExecaError } from "execa"
import process from "process"

import type { ExitCodeDetails, RooTerminal } from "./types"
import { BaseTerminal } from "./BaseTerminal"
import { BaseTerminalProcess } from "./BaseTerminalProcess"
import { getShell } from "../../utils/shell"
import { getUtf8LocaleEnv } from "./localeEnv"
import { getChildProcesses } from "../../utils/processTree"
import { getErrorCode } from "../../utils/errorCode"

export class ExecaTerminalProcess extends BaseTerminalProcess {
	private terminalRef: WeakRef<RooTerminal>
	private aborted = false
	private shellStart = 0
	private subprocess?: ReturnType<typeof execa>
	private abortPromise?: Promise<ExitCodeDetails>
	private notifyAbort?: () => void

	constructor(terminal: RooTerminal) {
		super()

		this.terminalRef = new WeakRef(terminal)

		this.once("completed", () => {
			this.terminal.busy = false
		})
	}

	public get terminal(): RooTerminal {
		const terminal = this.terminalRef.deref()

		if (!terminal) {
			throw new Error("Unable to dereference terminal")
		}

		return terminal
	}

	public override async run(command: string) {
		this.command = command

		try {
			this.isHot = true

			this.shellStart = Date.now()
			this.subprocess = execa({
				shell: BaseTerminal.getExecaShellPath() || getShell(),
				cwd: this.terminal.getCurrentWorkingDirectory(),
				all: true,
				// Ignore stdin to ensure non-interactive mode and prevent hanging
				stdin: "ignore",
				env: {
					...process.env,
					// Keep the host locale when it already is UTF-8 (e.g. en_AU.UTF-8), otherwise
					// fall back to en_US.UTF-8 so tools such as Ruby and CocoaPods still emit UTF-8.
					...getUtf8LocaleEnv(),
				},
			})`${command}`

			const pid = this.subprocess.pid
			const rawStream = this.subprocess.iterable({ from: "all", preserveNewlines: true })

			// Wrap the stream to ensure all chunks are strings (execa can return Uint8Array)
			const stream = (async function* () {
				for await (const chunk of rawStream) {
					yield typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
				}
			})()

			const abortRequested = new Promise<void>((resolve) => {
				this.notifyAbort = resolve
			})
			if (this.aborted) this.abort()
			this.terminal.setActiveStream(stream, pid)

			// A descendant can keep stdout open even after the shell is killed.
			await Promise.race([this.consumeOutput(stream), abortRequested])
			const exit = (await this.abortPromise) ?? { exitCode: 0 }
			this.subprocess = undefined
			this.emit("shell_execution_complete", exit)
		} catch (error) {
			// The iterator can fail while the Windows process lookup is still running.
			const exit = await this.abortPromise
			this.subprocess = undefined
			if (exit) {
				this.emit("shell_execution_complete", exit)
			} else if (error instanceof ExecaError) {
				console.error(`[ExecaTerminalProcess#run] shell execution error: ${error.message}`)
				this.emit("shell_execution_complete", { exitCode: error.exitCode, signalName: error.signal })
			} else {
				console.error(
					`[ExecaTerminalProcess#run] shell execution error: ${error instanceof Error ? error.message : String(error)}`,
				)

				this.emit("shell_execution_complete", { exitCode: 1 })
			}
		}

		this.notifyAbort = undefined
		this.terminal.setActiveStream(undefined)
		this.emitRemainingBufferIfListening()
		this.stopHotTimer()
		this.emit("completed", this.fullOutput)
		this.emit("continue")
	}

	public override continue() {
		this.isListening = false
		this.removeAllListeners("line")
		this.emit("continue")
	}

	public override abort() {
		this.aborted = true
		if (this.subprocess && !this.abortPromise) {
			const subprocess = this.subprocess
			this.abortPromise = Promise.all([
				this.killProcessTree(subprocess),
				this.waitForTermination(subprocess),
			]).then(([, exit]) => exit)
		}
		this.notifyAbort?.()
	}

	private async consumeOutput(stream: AsyncIterable<string>): Promise<void> {
		for await (const line of stream) {
			if (this.aborted) {
				break
			}

			this.fullOutput += line

			const now = Date.now()

			if (this.isListening && (now - this.lastEmitTime_ms > 500 || this.lastEmitTime_ms === 0)) {
				this.emitRemainingBufferIfListening()
				this.lastEmitTime_ms = now
			}

			this.startHotTimer(line)
		}
	}

	private async waitForTermination(subprocess: ReturnType<typeof execa>): Promise<ExitCodeDetails> {
		let timeout: NodeJS.Timeout | undefined
		const deadline = new Promise<undefined>((resolve) => {
			timeout = setTimeout(() => {
				// Release the pipe handles even if the subprocess result remains pending.
				subprocess.all?.destroy()
				subprocess.stdout?.destroy()
				subprocess.stderr?.destroy()
				resolve(undefined)
			}, 5_000)
		})

		try {
			const result = await Promise.race([subprocess, deadline])
			return { exitCode: result?.exitCode, signalName: result?.signal }
		} catch (error) {
			return error instanceof ExecaError
				? { exitCode: error.exitCode, signalName: error.signal }
				: { exitCode: undefined }
		} finally {
			clearTimeout(timeout)
		}
	}

	private async killProcessTree(subprocess: ReturnType<typeof execa>): Promise<void> {
		const shellPid = subprocess.pid
		if (!shellPid || shellPid <= 1 || shellPid === process.pid) return

		// Output pipes can remain active after the shell exits. Its numeric PID
		// is no longer a safe root for a new process query in that case.
		if (subprocess.exitCode != null || subprocess.signalCode != null) return

		const signalShell = () => {
			try {
				subprocess.kill("SIGKILL")
			} catch (error) {
				if (getErrorCode(error) !== "ESRCH") {
					console.warn("[ExecaTerminalProcess#abort] Failed to signal subprocess:", error)
				}
			}
		}
		const windows = process.platform === "win32"
		// Leave the Unix shell running so Execa can terminate it on host exit while ps is pending.
		// Windows records the creating PID, so terminate the shell immediately there.
		try {
			const lookup = () =>
				windows ? getChildProcesses(shellPid, "win32", this.shellStart) : getChildProcesses(shellPid)
			const snapshot = lookup()
			if (windows) signalShell()
			const children = await snapshot.catch((error: unknown) => {
				// One transient process-table error must not turn Stop into a shell-only kill.
				if (!windows && (subprocess.exitCode != null || subprocess.signalCode != null)) throw error
				return lookup()
			})
			// A child can keep pipes open after its parent exits. Keep the owned
			// snapshot only if the shell PID has not already been reassigned. Never
			// start a new lookup or signal an exited shell by its old number.
			if (!windows && children.length && (subprocess.exitCode != null || subprocess.signalCode != null)) {
				try {
					process.kill(shellPid, 0)
					return
				} catch (error) {
					if (getErrorCode(error) !== "ESRCH") return
				}
			}
			for (const { pid } of children.reverse()) {
				if (pid === process.pid || pid === shellPid) continue
				try {
					process.kill(pid, "SIGKILL")
				} catch (error) {
					if (getErrorCode(error) !== "ESRCH") {
						console.warn(`[ExecaTerminalProcess#abort] Failed to kill child PID ${pid}:`, error)
					}
				}
			}
		} catch (error) {
			console.warn(`[ExecaTerminalProcess#abort] Failed to get process tree for PID ${shellPid}:`, error)
		} finally {
			if (!windows && subprocess.exitCode == null && subprocess.signalCode == null) signalShell()
		}
	}

	public override hasUnretrievedOutput() {
		return this.lastRetrievedIndex < this.fullOutput.length
	}

	public override getUnretrievedOutput() {
		const output = this.fullOutput.slice(this.lastRetrievedIndex)
		let index = output.lastIndexOf("\n")

		if (index === -1) {
			return ""
		}

		index++
		this.lastRetrievedIndex += index

		// console.log(
		// 	`[ExecaTerminalProcess#getUnretrievedOutput] fullOutput.length=${this.fullOutput.length} lastRetrievedIndex=${this.lastRetrievedIndex}`,
		// 	output.slice(0, index),
		// )

		return output.slice(0, index)
	}

	private emitRemainingBufferIfListening() {
		if (!this.isListening) {
			return
		}

		const output = this.getUnretrievedOutput()

		if (output !== "") {
			this.emit("line", output)
		}
	}
}
