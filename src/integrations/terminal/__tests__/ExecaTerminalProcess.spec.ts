// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.spec.ts

const mockPid = 12345
const streamControl = vi.hoisted(() => ({
	wait: undefined as Promise<void> | undefined,
	result: undefined as Promise<void> | undefined,
	pid: 12345,
	exitCode: null as number | null,
	signalCode: null as NodeJS.Signals | null,
	iteratorError: undefined as Error | undefined,
	kill: vi.fn(),
	destroyAll: vi.fn(),
	destroyStdout: vi.fn(),
	destroyStderr: vi.fn(),
}))

vitest.mock("execa", () => {
	const execa = vitest.fn(function (_options: Record<string, unknown>) {
		return (_template: TemplateStringsArray, ..._args: unknown[]) => ({
			pid: streamControl.pid,
			get exitCode() {
				return streamControl.exitCode
			},
			get signalCode() {
				return streamControl.signalCode
			},
			iterable: (_opts: Record<string, unknown>) =>
				(async function* () {
					yield "test output\n"
					await streamControl.wait
					if (streamControl.iteratorError) throw streamControl.iteratorError
				})(),
			kill: streamControl.kill,
			then: streamControl.result?.then.bind(streamControl.result),
			all: { destroy: streamControl.destroyAll },
			stdout: { destroy: streamControl.destroyStdout },
			stderr: { destroy: streamControl.destroyStderr },
		})
	})
	return { execa, ExecaError: class extends Error {} }
})

vitest.mock("../../../utils/processTree", () => ({
	getChildProcesses: vitest.fn().mockResolvedValue([]),
}))

import { execa, ExecaError } from "execa"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import * as shellUtils from "../../../utils/shell"
import { BaseTerminal } from "../BaseTerminal"
import type { RooTerminal } from "../types"

import { clearAllMocks } from "../../../test-utils/reset"
import { getChildProcesses } from "../../../utils/processTree"

describe("ExecaTerminalProcess", () => {
	let mockTerminal: RooTerminal
	let terminalProcess: ExecaTerminalProcess
	let originalEnv: NodeJS.ProcessEnv
	const originalPlatform = process.platform

	beforeEach(() => {
		streamControl.wait = undefined
		streamControl.result = undefined
		streamControl.exitCode = null
		streamControl.signalCode = null
		streamControl.iteratorError = undefined
		streamControl.pid = mockPid
		originalEnv = { ...process.env }
		BaseTerminal.setExecaShellPath(undefined)
		mockTerminal = {
			provider: "execa",
			id: 1,
			busy: false,
			running: false,
			getCurrentWorkingDirectory: vitest.fn().mockReturnValue("/test/cwd"),
			isClosed: vitest.fn().mockReturnValue(false),
			runCommand: vitest.fn(),
			setActiveStream: vitest.fn(),
			shellExecutionComplete: vitest.fn(),
			getProcessesWithOutput: vitest.fn().mockReturnValue([]),
			getUnretrievedOutput: vitest.fn().mockReturnValue(""),
			getLastCommand: vitest.fn().mockReturnValue(""),
			cleanCompletedProcessQueue: vitest.fn(),
		} as unknown as RooTerminal
		terminalProcess = new ExecaTerminalProcess(mockTerminal)
	})

	afterEach(() => {
		vi.restoreAllMocks()
		process.env = originalEnv
		Object.defineProperty(process, "platform", { value: originalPlatform })
		clearAllMocks()
	})

	describe("UTF-8 encoding fix", () => {
		/**
		 * Clears the locale variables so the assertion does not depend on the locale of the
		 * machine (or CI runner) that executes the test.
		 */
		const clearLocaleVariables = () => {
			delete process.env.LANG
			delete process.env.LC_ALL
			delete process.env.LC_CTYPE
		}

		it("should set LANG and LC_ALL to en_US.UTF-8", async () => {
			// Deterministic shell so the assertion focuses solely on LANG/LC_ALL.
			vi.spyOn(shellUtils, "getShell").mockReturnValue("/bin/zsh")
			clearLocaleVariables()
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: "/bin/zsh",
					cwd: "/test/cwd",
					all: true,
					env: expect.objectContaining({
						LANG: "en_US.UTF-8",
						LC_ALL: "en_US.UTF-8",
					}),
				}),
			)
		})

		it("preserves an inherited UTF-8 locale instead of forcing en_US.UTF-8 (#1084)", async () => {
			process.env.LANG = "en_AU.UTF-8"
			delete process.env.LC_ALL
			delete process.env.LC_CTYPE
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as unknown as { env: NodeJS.ProcessEnv }
			expect(calledOptions.env.LANG).toBe("en_AU.UTF-8")
			expect(calledOptions.env.LC_ALL).toBeUndefined()
		})

		it("should preserve existing environment variables", async () => {
			process.env.EXISTING_VAR = "existing"
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as unknown as { env: NodeJS.ProcessEnv }
			expect(calledOptions.env.EXISTING_VAR).toBe("existing")
		})

		it("should override existing LANG and LC_ALL values", async () => {
			// "C" and "POSIX" select ASCII, not UTF-8, so the UTF-8 fallback still applies.
			process.env.LANG = "C"
			process.env.LC_ALL = "POSIX"
			terminalProcess = new ExecaTerminalProcess(mockTerminal)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			const calledOptions = execaMock.mock.calls[0][0] as unknown as { env: NodeJS.ProcessEnv }
			expect(calledOptions.env.LANG).toBe("en_US.UTF-8")
			expect(calledOptions.env.LC_ALL).toBe("en_US.UTF-8")
		})

		it("should use execaShellPath when set", async () => {
			BaseTerminal.setExecaShellPath("/bin/bash")
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: "/bin/bash",
				}),
			)
		})

		it("when execaShellPath is unset, Execa resolves through getShell() (never shell:true)", async () => {
			BaseTerminal.setExecaShellPath(undefined)
			const resolved = "/resolved/pwsh.exe"
			const getShellSpy = vi.spyOn(shellUtils, "getShell").mockReturnValue(resolved)
			await terminalProcess.run("echo test")
			const execaMock = vitest.mocked(execa)
			expect(getShellSpy).toHaveBeenCalledTimes(1)
			expect(execaMock).toHaveBeenCalledWith(
				expect.objectContaining({
					shell: resolved,
				}),
			)
			expect(execaMock).not.toHaveBeenCalledWith(expect.objectContaining({ shell: true }))
		})
	})

	describe("basic functionality", () => {
		it("should create instance with terminal reference", () => {
			expect(terminalProcess).toBeInstanceOf(ExecaTerminalProcess)
			expect(terminalProcess.terminal).toBe(mockTerminal)
		})

		it("should emit shell_execution_complete with exitCode 0", async () => {
			const spy = vitest.fn()
			terminalProcess.on("shell_execution_complete", spy)
			await terminalProcess.run("echo test")
			expect(spy).toHaveBeenCalledWith({ exitCode: 0 })
		})

		it("should emit completed event with full output", async () => {
			const spy = vitest.fn()
			terminalProcess.on("completed", spy)
			await terminalProcess.run("echo test")
			expect(spy).toHaveBeenCalledWith("test output\n")
		})

		it("should set and clear active stream", async () => {
			await terminalProcess.run("echo test")
			expect(mockTerminal.setActiveStream).toHaveBeenCalledWith(expect.any(Object), mockPid)
			expect(mockTerminal.setActiveStream).toHaveBeenLastCalledWith(undefined)
		})

		it.each([undefined, 17])("preserves stream failure with exit code %s without abort", async (exitCode) => {
			streamControl.iteratorError = Object.assign(new ExecaError(), { message: "iterator failed", exitCode })
			const exit = vi.fn()
			terminalProcess.on("shell_execution_complete", exit)
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await terminalProcess.run("failed command")
				expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode, signalName: undefined })
				expect(streamControl.kill).not.toHaveBeenCalled()
			} finally {
				log.mockRestore()
			}
		})
		it.each(["exit", "signal"])(
			"skips a shell that already ended via %s with inherited output open",
			async (reason) => {
				let release!: () => void
				streamControl.wait = new Promise<void>((resolve) => {
					release = resolve
				})
				const running = terminalProcess.run("descendant owns output")
				try {
					if (reason === "exit") streamControl.exitCode = 0
					else streamControl.signalCode = "SIGTERM"
					terminalProcess.abort()
					expect(getChildProcesses).not.toHaveBeenCalled()
					expect(streamControl.kill).not.toHaveBeenCalled()
				} finally {
					release()
					await running
				}
			},
		)
		it("skips process enumeration for commands that already finished", async () => {
			vi.useFakeTimers()
			try {
				await terminalProcess.run("echo test")
				await vi.advanceTimersByTimeAsync(100)
				expect(getChildProcesses).not.toHaveBeenCalled()
				terminalProcess.abort()
				expect(getChildProcesses).not.toHaveBeenCalled()
				expect(streamControl.kill).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it.each(["ESRCH", "EPERM"])("signals every Windows child even after %s", async (code) => {
			Object.defineProperty(process, "platform", { value: "win32" })
			let finish!: () => void
			streamControl.wait = new Promise<void>((resolve) => {
				finish = resolve
			})
			let resolveLookup!: (children: Array<{ pid: number; parentPid: number }>) => void
			vi.mocked(getChildProcesses).mockReturnValueOnce(
				new Promise((resolve) => {
					resolveLookup = resolve
				}),
			)
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const failure = Object.assign(new Error("child disappeared or was denied"), { code })
			const kill = vi
				.spyOn(process, "kill")
				.mockReturnValue(true)
				.mockImplementationOnce(() => {
					throw failure
				})
			const running = terminalProcess.run("long command")
			try {
				expect(getChildProcesses).not.toHaveBeenCalled()
				terminalProcess.abort()
				terminalProcess.abort()
				expect(getChildProcesses).toHaveBeenCalledExactlyOnceWith(mockPid, "win32", expect.any(Number))
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
				expect(kill).not.toHaveBeenCalled()

				resolveLookup([
					{ pid: mockPid + 1, parentPid: mockPid },
					{ pid: mockPid + 2, parentPid: mockPid + 1 },
					{ pid: process.pid, parentPid: mockPid },
				])
				await terminalProcess["abortPromise"]

				expect(kill.mock.calls).toEqual([
					[mockPid + 2, "SIGKILL"],
					[mockPid + 1, "SIGKILL"],
				])
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
				if (code === "ESRCH") expect(warn).not.toHaveBeenCalled()
				else expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(String(mockPid + 2)), failure)
				expect(streamControl.kill.mock.invocationCallOrder[0]).toBeLessThan(kill.mock.invocationCallOrder[0])
			} finally {
				kill.mockRestore()
				warn.mockRestore()
				resolveLookup([])
				finish()
				await running
			}
		})

		it("kills the owned shell even if the bounded lookup rejects", async () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			let finish!: () => void
			streamControl.wait = new Promise<void>((resolve) => {
				finish = resolve
			})
			vi.mocked(getChildProcesses)
				.mockRejectedValueOnce(new Error("lookup failed"))
				.mockRejectedValueOnce(new Error("retry failed"))
			const running = terminalProcess.run("long command")
			try {
				terminalProcess.abort()
				await terminalProcess["abortPromise"]
				expect(getChildProcesses).toHaveBeenCalledTimes(2)
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
			} finally {
				finish()
				await running
			}
		})

		it.each([false, true])(
			"keeps the terminal busy until abort cleanup finishes (output error: %s)",
			async (fails) => {
				Object.defineProperty(process, "platform", { value: "win32" })
				let finishOutput!: () => void
				streamControl.wait = new Promise<void>((resolve, reject) => {
					finishOutput = fails ? () => reject(new Error("output stream failed")) : resolve
				})
				let finishLookup!: (children: []) => void
				vi.mocked(getChildProcesses).mockReturnValueOnce(
					new Promise((resolve) => {
						finishLookup = resolve
					}),
				)
				const log = vi.spyOn(console, "error").mockImplementation(() => {})
				const completed = vi.fn()
				terminalProcess.on("completed", completed)
				mockTerminal.busy = true
				const running = terminalProcess.run("long command")

				try {
					await new Promise<void>((resolve) => setImmediate(resolve))
					terminalProcess.abort()
					finishOutput()
					// Let the iterator settle before releasing the lookup.
					await new Promise<void>((resolve) => setImmediate(resolve))
					expect(mockTerminal.busy).toBe(true)
					expect(completed).not.toHaveBeenCalled()
				} finally {
					finishLookup([])
					await running
					log.mockRestore()
				}
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
				expect(completed).toHaveBeenCalledOnce()
				expect(mockTerminal.busy).toBe(false)
			},
		)

		it.each(["live", "gone", "reused", "denied"])(
			"signals only verified Unix descendants when the shell is %s after lookup",
			async (state) => {
				const exited = state !== "live"
				Object.defineProperty(process, "platform", { value: "linux" })
				let finishLookup!: (children: Array<{ pid: number; parentPid: number }>) => void
				vi.mocked(getChildProcesses).mockReturnValueOnce(
					new Promise((resolve) => {
						finishLookup = resolve
					}),
				)
				const kill = vi.spyOn(process, "kill").mockReturnValue(true)
				const running = terminalProcess.run("long command")
				try {
					terminalProcess.abort()
					expect(getChildProcesses).toHaveBeenCalledExactlyOnceWith(mockPid)
					expect(streamControl.kill).not.toHaveBeenCalled()
					expect(kill).not.toHaveBeenCalled()
					if (exited) {
						streamControl.exitCode = 0
						if (state !== "reused")
							kill.mockImplementationOnce(() => {
								throw Object.assign(new Error(state), { code: state === "gone" ? "ESRCH" : "EPERM" })
							})
					}
				} finally {
					finishLookup([{ pid: mockPid + 1, parentPid: mockPid }])
					await running
					expect(streamControl.kill.mock.calls).toEqual(exited ? [] : [["SIGKILL"]])
					expect(kill.mock.calls).toEqual([
						...(exited ? [[mockPid, 0]] : []),
						...(state === "live" || state === "gone" ? [[mockPid + 1, "SIGKILL"]] : []),
					])
				}
			},
		)

		it.each([false, true])(
			"preserves Execa cleanup and signals only known Unix children (lookup fails: %s)",
			async (lookupFails) => {
				Object.defineProperty(process, "platform", { value: "linux" })
				const child = mockPid + 1
				if (lookupFails) vi.mocked(getChildProcesses).mockRejectedValueOnce(new Error("lookup failed"))
				vi.mocked(getChildProcesses).mockResolvedValueOnce([{ pid: child, parentPid: mockPid }])
				const kill = vi.spyOn(process, "kill").mockReturnValue(true)
				const running = terminalProcess.run("long command")
				terminalProcess.abort()
				await running
				expect(execa).toHaveBeenCalledWith(expect.not.objectContaining({ detached: true }))
				expect(getChildProcesses).toHaveBeenCalledTimes(lookupFails ? 2 : 1)
				expect(kill.mock.calls).toEqual([[child, "SIGKILL"]])
				expect(streamControl.kill.mock.calls).toEqual([["SIGKILL"]])
				expect(kill.mock.invocationCallOrder[0]).toBeLessThan(streamControl.kill.mock.invocationCallOrder[0])
			},
		)

		it("releases the terminal at the shutdown deadline even when output and the result stay open", async () => {
			vi.useFakeTimers()
			Object.defineProperty(process, "platform", { value: "win32" })
			let finishOutput!: () => void
			let finishResult!: () => void
			streamControl.wait = new Promise<void>((resolve) => {
				finishOutput = resolve
			})
			streamControl.result = new Promise<void>((resolve) => {
				finishResult = resolve
			})
			let finishLookup!: (children: []) => void
			vi.mocked(getChildProcesses).mockReturnValueOnce(
				new Promise((resolve) => {
					finishLookup = resolve
				}),
			)
			const completed = vi.fn()
			terminalProcess.on("completed", completed)
			const exit = vi.fn()
			terminalProcess.on("shell_execution_complete", exit)
			mockTerminal.busy = true
			const running = terminalProcess.run("long command")
			try {
				await vi.advanceTimersByTimeAsync(0)
				terminalProcess.abort()
				await vi.advanceTimersByTimeAsync(4_999)
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
				expect(mockTerminal.busy).toBe(true)
				expect(completed).not.toHaveBeenCalled()
				await vi.advanceTimersByTimeAsync(1)
				expect(streamControl.destroyAll).toHaveBeenCalledOnce()
				expect(streamControl.destroyStdout).toHaveBeenCalledOnce()
				expect(streamControl.destroyStderr).toHaveBeenCalledOnce()
				expect(completed).not.toHaveBeenCalled()
				finishLookup([])
				await running
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
				expect(completed).toHaveBeenCalledExactlyOnceWith("test output\n")
				expect(mockTerminal.busy).toBe(false)
				expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: undefined })

				finishOutput()
				finishResult()
				await vi.advanceTimersByTimeAsync(0)
				expect(completed).toHaveBeenCalledOnce()
			} finally {
				finishLookup([])
				finishOutput()
				finishResult()
				await running
				vi.useRealTimers()
			}
		})

		it("does not look up the old shell if a completion callback aborts", async () => {
			terminalProcess.once("shell_execution_complete", () => terminalProcess.abort())
			await terminalProcess.run("finished command")
			expect(getChildProcesses).not.toHaveBeenCalled()
			expect(streamControl.kill).not.toHaveBeenCalled()
		})

		it("never sends a kill to the extension host PID", async () => {
			streamControl.pid = process.pid
			const running = terminalProcess.run("test")
			terminalProcess.abort()
			await running
			expect(streamControl.kill).not.toHaveBeenCalled()
			expect(getChildProcesses).not.toHaveBeenCalled()
		})
	})

	describe("termination reporting during abort", () => {
		it("reports the signal of a subprocess result that rejects with an ExecaError", async () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			let finishOutput!: () => void
			streamControl.wait = new Promise<void>((resolve) => {
				finishOutput = resolve
			})
			streamControl.result = Promise.reject(
				Object.assign(new ExecaError(), {
					message: "subprocess result rejected",
					exitCode: undefined,
					signal: "SIGKILL",
				}),
			)
			const exit = vi.fn()
			terminalProcess.on("shell_execution_complete", exit)
			const running = terminalProcess.run("long command")
			terminalProcess.abort()
			try {
				await running
				expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: undefined, signalName: "SIGKILL" })
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
			} finally {
				finishOutput()
				await running
			}
		})

		it("reports an unknown subprocess failure without an exit code", async () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			let finishOutput!: () => void
			streamControl.wait = new Promise<void>((resolve) => {
				finishOutput = resolve
			})
			streamControl.result = Promise.reject(new Error("subprocess result unavailable"))
			const exit = vi.fn()
			terminalProcess.on("shell_execution_complete", exit)
			const running = terminalProcess.run("long command")
			terminalProcess.abort()
			try {
				await running
				expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: undefined })
				expect(streamControl.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
			} finally {
				finishOutput()
				await running
			}
		})

		it("reports the signal carried by an iterator failure", async () => {
			streamControl.iteratorError = Object.assign(new ExecaError(), {
				message: "iterator failed",
				exitCode: undefined,
				signal: "SIGTERM",
			})
			const exit = vi.fn()
			terminalProcess.on("shell_execution_complete", exit)
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await terminalProcess.run("failed command")
				expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: undefined, signalName: "SIGTERM" })
				expect(streamControl.kill).not.toHaveBeenCalled()
			} finally {
				log.mockRestore()
			}
		})

		it("reports exit code 1 for a non-Execa iterator failure", async () => {
			streamControl.iteratorError = new Error("iterator failed")
			const exit = vi.fn()
			terminalProcess.on("shell_execution_complete", exit)
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await terminalProcess.run("failed command")
				expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 1 })
				expect(streamControl.kill).not.toHaveBeenCalled()
			} finally {
				log.mockRestore()
			}
		})

		it("signals nothing on Unix when the lookup fails after the shell exited", async () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			let finishOutput!: () => void
			streamControl.wait = new Promise<void>((resolve) => {
				finishOutput = resolve
			})
			let rejectLookup!: (error: Error) => void
			vi.mocked(getChildProcesses).mockReturnValueOnce(
				new Promise((_resolve, reject) => {
					rejectLookup = reject
				}),
			)
			const kill = vi.spyOn(process, "kill").mockReturnValue(true)
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const completed = vi.fn()
			terminalProcess.on("completed", completed)
			const running = terminalProcess.run("long command")
			try {
				terminalProcess.abort()
				expect(getChildProcesses).toHaveBeenCalledExactlyOnceWith(mockPid)
				streamControl.exitCode = 0
				rejectLookup(new Error("process table unavailable"))
				await running
				// The exited shell is not re-looked-up and never signalled by its old PID.
				expect(getChildProcesses).toHaveBeenCalledOnce()
				expect(streamControl.kill).not.toHaveBeenCalled()
				expect(kill).not.toHaveBeenCalled()
				expect(warn).toHaveBeenCalledOnce()
				expect(completed).toHaveBeenCalledOnce()
			} finally {
				finishOutput()
				await running
				kill.mockRestore()
				warn.mockRestore()
			}
		})
	})

	describe("trimRetrievedOutput", () => {
		it("clears buffer when all output has been retrieved", () => {
			// Set up a scenario where all output has been retrieved
			terminalProcess["fullOutput"] = "test output data"
			terminalProcess["lastRetrievedIndex"] = 16 // Same as fullOutput.length

			// Access the protected method through type casting
			terminalProcess["trimRetrievedOutput"]()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})

		it("does not clear buffer when there is unretrieved output", () => {
			// Set up a scenario where not all output has been retrieved
			terminalProcess["fullOutput"] = "test output data"
			terminalProcess["lastRetrievedIndex"] = 5 // Less than fullOutput.length
			terminalProcess["trimRetrievedOutput"]()

			// Buffer should NOT be cleared - there's still unretrieved content
			expect(terminalProcess["fullOutput"]).toBe("test output data")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(5)
		})

		it("does nothing when buffer is already empty", () => {
			terminalProcess["fullOutput"] = ""
			terminalProcess["lastRetrievedIndex"] = 0
			terminalProcess["trimRetrievedOutput"]()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})

		it("clears buffer when lastRetrievedIndex exceeds fullOutput length", () => {
			// Edge case: index is greater than current length (could happen if output was modified)
			terminalProcess["fullOutput"] = "short"
			terminalProcess["lastRetrievedIndex"] = 100
			terminalProcess["trimRetrievedOutput"]()

			expect(terminalProcess["fullOutput"]).toBe("")
			expect(terminalProcess["lastRetrievedIndex"]).toBe(0)
		})
	})

	describe("cross-path shell invariant (#705 regression)", () => {
		// Bridge through unknown: the mock records the raw options object, whose
		// declared type under execa's overloads is string|URL, not a plain record.
		const capturedShellOption = (): Record<string, string | boolean> =>
			vitest.mocked(execa).mock.calls[0][0] as unknown as Record<string, string | boolean>

		beforeEach(() => {
			BaseTerminal.setExecaShellPath(undefined)
		})

		it("system-prompt resolved shell == Execa execution shell when no explicit execaShellPath", async () => {
			const getShellSpy = vi.spyOn(shellUtils, "getShell").mockReturnValue("/bin/zsh")
			await terminalProcess.run("echo test")
			expect(getShellSpy).toHaveBeenCalledTimes(1)
			expect(capturedShellOption().shell).toBe("/bin/zsh")
		})

		it("keeps the Execa shell equal to getShell() when a Zoo profile override is set", async () => {
			BaseTerminal.setExecaShellPath(undefined)
			const getShellSpy = vi.spyOn(shellUtils, "getShell").mockReturnValue("C:\\Windows\\System32\\pwsh.exe")
			await terminalProcess.run("echo test")
			expect(getShellSpy).toHaveBeenCalledTimes(1)
			expect(capturedShellOption().shell).toBe("C:\\Windows\\System32\\pwsh.exe")
		})

		it("uses PowerShell when VS Code resolves PowerShell and execaShellPath is unset", async () => {
			const getShellSpy = vi.spyOn(shellUtils, "getShell").mockReturnValue("powershell.exe")
			await terminalProcess.run("echo test")
			expect(getShellSpy).toHaveBeenCalledTimes(1)
			expect(capturedShellOption().shell).toBe("powershell.exe")
		})

		it("preserves a deliberately selected Command Prompt profile when execaShellPath is unset", async () => {
			const getShellSpy = vi.spyOn(shellUtils, "getShell").mockReturnValue("cmd.exe")
			await terminalProcess.run("echo test")
			expect(getShellSpy).toHaveBeenCalledTimes(1)
			expect(capturedShellOption().shell).toBe("cmd.exe")
		})

		it("does NOT delegate to shell:true even when getShell() returns an unusual path", async () => {
			const getShellSpy = vi.spyOn(shellUtils, "getShell").mockReturnValue("/opt/custom/fish")
			await terminalProcess.run("echo test")
			expect(getShellSpy).toHaveBeenCalledTimes(1)
			expect(capturedShellOption().shell).not.toBe(true)
			expect(capturedShellOption().shell).toBe("/opt/custom/fish")
		})
	})
})
