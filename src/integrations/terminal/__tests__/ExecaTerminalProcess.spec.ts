// npx vitest run src/integrations/terminal/__tests__/ExecaTerminalProcess.spec.ts

import type { EventEmitter } from "node:events"

const mockPid = 12345

vitest.mock("execa", async () => {
	const { EventEmitter } = await import("node:events")

	const mockKill = vitest.fn()

	class MockExecaError extends Error {
		exitCode?: number
	}

	const execa = vitest.fn(function (_options: Record<string, unknown>) {
		return (_template: TemplateStringsArray, ..._args: unknown[]) => {
			const subprocess = Object.assign(new EventEmitter(), {
				pid: mockPid,
				kill: mockKill,
				iterable: (_opts: Record<string, unknown>) =>
					(async function* () {
						// Stream behavior is test-controlled via a globalThis slot shared
						// with the hoisted factory. Default: one output chunk.
						const behavior = (globalThis as Record<string, unknown>).__execaStreamBehavior ?? "output"
						if (behavior === "output") {
							yield "test output\n"
						} else if (behavior === "execa-error") {
							// The shell started but the command failed: execa surfaces a
							// non-zero exit as an ExecaError thrown from the iterable.
							const error = new MockExecaError("exited with code 2")
							error.exitCode = 2
							throw error
						} else if (behavior === "execa-error-3") {
							// Same path with a second explicit code, for the round 3
							// preservation assertion: the default must not overwrite it.
							const error = new MockExecaError("exited with code 3")
							error.exitCode = 3
							throw error
						}
					})(),
			}) as unknown as Record<string, unknown> & EventEmitter

			// Node emits `spawn` once the child started and `error` when the child
			// could not be spawned. The slot mirrors both so tests can drive a
			// failed spawn; default is a successful spawn.
			const spawnBehavior = (globalThis as Record<string, unknown>).__execaSpawnBehavior ?? "spawn"

			if (spawnBehavior === "early-error") {
				// execa 9 reports some pre-spawn failures (E2BIG validation) only
				// through the rejected subprocess promise: the dummy child it returns
				// emits neither spawn nor error (execa lib/return/early-error.js).
				const earlyError = new MockExecaError("spawn E2BIG: command too long")
				Object.assign(subprocess, {
					then: (onFulfilled: undefined, onRejected: (error: Error) => unknown) =>
						Promise.reject(earlyError).then(onFulfilled, onRejected),
				})
				return subprocess
			}

			// execa merges its result promise onto the returned child, so every
			// subprocess is thenable. The promise settles with the spawn outcome in
			// the same tick as the event, so a rejected settle never preempts the
			// event-path settle of the spawn wait.
			let settlePromise!: (value: { exitCode: number }) => void
			let settleReject!: (error: Error) => void
			const subprocessPromise = new Promise<{ exitCode: number }>((resolve, reject) => {
				settlePromise = resolve
				settleReject = reject
			})
			Object.assign(subprocess, {
				then: (onFulfilled: undefined, onRejected: (error: Error) => unknown) =>
					subprocessPromise.then(onFulfilled, onRejected),
			})

			queueMicrotask(() => {
				if (spawnBehavior === "spawn") {
					subprocess.emit("spawn")
					settlePromise({ exitCode: 0 })
				} else {
					const spawnError = new Error("spawn ENOENT")
					subprocess.emit("error", spawnError)
					settleReject(spawnError)
				}
			})

			return subprocess
		}
	})
	return { execa, ExecaError: MockExecaError }
})

vitest.mock("ps-tree", () => ({
	default: vitest.fn(function (_: number, cb: (error: Error | null, children: readonly { PID: string }[]) => void) {
		return cb(null, [])
	}),
}))

import { execa } from "execa"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import * as shellUtils from "../../../utils/shell"
import { BaseTerminal } from "../BaseTerminal"
import type { RooTerminal } from "../types"

import { clearAllMocks } from "../../../test-utils/reset"

describe("ExecaTerminalProcess", () => {
	let mockTerminal: RooTerminal
	let terminalProcess: ExecaTerminalProcess
	let originalEnv: NodeJS.ProcessEnv

	beforeEach(() => {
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
		process.env = originalEnv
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

	describe("command handoff signal", () => {
		const streamBehaviors = ["output", "silent"] as const

		afterEach(() => {
			delete (globalThis as Record<string, unknown>).__execaStreamBehavior
			delete (globalThis as Record<string, unknown>).__execaSpawnBehavior
		})

		it.each(streamBehaviors)(
			"emits command_handed_off once before every downstream observation (%s stream)",
			async (behavior) => {
				;(globalThis as Record<string, unknown>).__execaStreamBehavior = behavior

				const order: string[] = []
				let handoffCount = 0
				terminalProcess.on("command_handed_off", () => {
					handoffCount++
					order.push("handoff")
				})
				mockTerminal.setActiveStream = vi.fn(() => {
					order.push("stream")
				})
				terminalProcess.once("completed", () => order.push("completed"))

				await terminalProcess.run("echo test")

				expect(handoffCount).toBe(1)
				expect(order[0]).toBe("handoff")
				expect(order.indexOf("stream")).toBeGreaterThan(order.indexOf("handoff"))
				expect(order.indexOf("completed")).toBeGreaterThan(order.indexOf("stream"))
			},
		)

		it("does not emit command_handed_off when the spawn fails (CR 2905 thread PRRT_kwDOSK-bwM7BKkKi)", async () => {
			// Execa returns the subprocess before an async spawn failure settles, so
			// the handoff must wait for the spawn event: a missing shell must not
			// report a handoff that never happened.
			;(globalThis as Record<string, unknown>).__execaSpawnBehavior = "spawn-error"

			let handoffCount = 0
			terminalProcess.on("command_handed_off", () => {
				handoffCount++
			})
			const completeSpy = vitest.fn()
			terminalProcess.on("shell_execution_complete", completeSpy)
			const completedSpy = vitest.fn()
			terminalProcess.on("completed", completedSpy)

			await terminalProcess.run("echo test")

			expect(handoffCount).toBe(0)
			// The failure still surfaces as a completed execution, not a hang.
			expect(completeSpy).toHaveBeenCalledWith({ exitCode: 1 })
			expect(completedSpy).toHaveBeenCalledWith("")
			// No shell started, so no stream may be exposed to the terminal.
			const streamCalls = vitest.mocked(mockTerminal.setActiveStream).mock.calls
			expect(streamCalls.every((call) => call[0] === undefined)).toBe(true)
		})

		it("settles the run on a spawn failure reported only through the rejected subprocess promise (CR 2905 thread PRRT_kwDOSK-bwM7BtMyB)", async () => {
			// execa 9 returns a dummy child for a synchronous spawn failure (E2BIG
			// pre-spawn validation) that emits neither spawn nor error; the failure
			// surfaces only on the rejected subprocess promise. The wait must reject
			// on it, or run() never returns and the terminal stays busy.
			;(globalThis as Record<string, unknown>).__execaSpawnBehavior = "early-error"

			let handoffCount = 0
			terminalProcess.on("command_handed_off", () => {
				handoffCount++
			})
			const completeSpy = vitest.fn()
			terminalProcess.on("shell_execution_complete", completeSpy)
			const completedSpy = vitest.fn()
			terminalProcess.on("completed", completedSpy)

			const outcome = await Promise.race([
				terminalProcess.run("echo test").then(() => "settled" as const),
				new Promise((resolve) => setTimeout(() => resolve("hung"), 1_000)),
			])
			expect(outcome).toBe("settled")

			// No shell started, so no handoff and no exposed stream.
			expect(handoffCount).toBe(0)
			const streamCalls = vitest.mocked(mockTerminal.setActiveStream).mock.calls
			expect(streamCalls.every((call) => call[0] === undefined)).toBe(true)
			// The failure surfaces on the completion path: an early ExecaError has no
			// exit code, so the branch reports the failure default 1, not success.
			expect(completeSpy).toHaveBeenCalledWith({ exitCode: 1, signalName: undefined })
			expect(completedSpy).toHaveBeenCalledWith("")
		})

		it("emits command_handed_off exactly once when the shell starts but the command exits unsuccessfully", async () => {
			// The handoff fires at spawn confirmation and must stay one per command
			// even when the command later fails.
			;(globalThis as Record<string, unknown>).__execaStreamBehavior = "execa-error"

			let handoffCount = 0
			terminalProcess.on("command_handed_off", () => {
				handoffCount++
			})
			const completeSpy = vitest.fn()
			terminalProcess.on("shell_execution_complete", completeSpy)

			await terminalProcess.run("echo test")

			expect(handoffCount).toBe(1)
			expect(completeSpy).toHaveBeenCalledWith({ exitCode: 2 })
		})

		it("preserves an explicit exit code from an ExecaError thrown by the stream (CR 2905 round 3)", async () => {
			// The shell started and the command failed with code 3. The failure
			// default must not overwrite an explicit exit code.
			;(globalThis as Record<string, unknown>).__execaStreamBehavior = "execa-error-3"

			let handoffCount = 0
			terminalProcess.on("command_handed_off", () => {
				handoffCount++
			})
			const completeSpy = vitest.fn()
			terminalProcess.on("shell_execution_complete", completeSpy)

			await terminalProcess.run("echo test")

			expect(handoffCount).toBe(1)
			expect(completeSpy).toHaveBeenCalledWith({ exitCode: 3, signalName: undefined })
		})
	})
})
