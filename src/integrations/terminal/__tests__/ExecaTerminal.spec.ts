// npx vitest run src/integrations/terminal/__tests__/ExecaTerminal.spec.ts

import { RooTerminalCallbacks } from "../types"
import { ExecaTerminal } from "../ExecaTerminal"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"

describe("ExecaTerminal", () => {
	it("rejects the command promise when process startup rejects", async () => {
		const startupError = new Error("execa startup failed")
		const runSpy = vi.spyOn(ExecaTerminalProcess.prototype, "run").mockRejectedValueOnce(startupError)
		const terminal = new ExecaTerminal(1, "/tmp")

		const commandPromise = terminal.runCommand("echo test", {
			onLine: vi.fn(),
			onCompleted: vi.fn(),
			onShellExecutionStarted: vi.fn(),
			onShellExecutionComplete: vi.fn(),
		})

		await expect(commandPromise).rejects.toThrow("execa startup failed")
		expect(runSpy).toHaveBeenCalledWith("echo test")
		runSpy.mockRestore()
	})

	it("should run terminal commands and collect output", async () => {
		// TODO: Run the equivalent test for Windows.
		if (process.platform === "win32") {
			return
		}

		const terminal = new ExecaTerminal(1, "/tmp")
		let result

		const callbacks: RooTerminalCallbacks = {
			onLine: vi.fn(),
			onCompleted: (output) => {
				result = output
			},
			onShellExecutionStarted: vi.fn(),
			onShellExecutionComplete: vi.fn(),
		}

		const subprocess = terminal.runCommand("ls -al", callbacks)
		await subprocess

		expect(callbacks.onLine).toHaveBeenCalled()
		expect(callbacks.onShellExecutionStarted).toHaveBeenCalled()
		expect(callbacks.onShellExecutionComplete).toHaveBeenCalled()

		expect(result).toBeTypeOf("string")
		expect(result).toContain("total")
	})

	it.skipIf(process.platform === "win32")(
		"forwards command_handed_off to the onCommandHandedOff callback once",
		async () => {
			const terminal = new ExecaTerminal(1, "/tmp")
			const onHandedOff = vi.fn()

			const callbacks: RooTerminalCallbacks = {
				onLine: vi.fn(),
				onCompleted: vi.fn(),
				onShellExecutionStarted: vi.fn(),
				onShellExecutionComplete: vi.fn(),
				onCommandHandedOff: onHandedOff,
			}

			// Keep the process pending: forwarding the callback from completion
			// would also satisfy end-state assertions, so check the count and the
			// process identity while the command is still running.
			const finishers: { complete?: () => void } = {}
			const runSpy = vi.spyOn(ExecaTerminalProcess.prototype, "run").mockImplementation(function (
				this: ExecaTerminalProcess,
				_command: string,
			) {
				return new Promise<void>((resolve) => {
					finishers.complete = () => {
						this.emit("completed", "")
						this.emit("continue")
						resolve()
					}
				})
			})

			// The spy restore must survive failed expects, so it lives in finally.
			try {
				const subprocess = terminal.runCommand("echo handoff", callbacks)
				const process = terminal.process

				if (!process) {
					throw new Error("runCommand did not register its process")
				}

				// Before completion: exactly one forward, with the live process identity.
				process.emit("command_handed_off")
				expect(onHandedOff).toHaveBeenCalledTimes(1)
				expect(onHandedOff).toHaveBeenCalledWith(process)

				// Completion must not forward again.
				if (!finishers.complete) {
					throw new Error("run spy never stored its completion")
				}

				finishers.complete()
				await subprocess
				expect(onHandedOff).toHaveBeenCalledTimes(1)
			} finally {
				runSpy.mockRestore()
			}
		},
	)
})
