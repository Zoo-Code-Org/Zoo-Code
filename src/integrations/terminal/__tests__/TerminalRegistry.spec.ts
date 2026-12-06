// npx vitest run src/integrations/terminal/__tests__/TerminalRegistry.spec.ts

import type { MockInstance } from "vitest"
import * as vscode from "vscode"

import { restoreGlobals } from "../../../test-utils/reset"
import { ExecaTerminal } from "../ExecaTerminal"
import { ShellIntegrationManager } from "../ShellIntegrationManager"
import { Terminal } from "../Terminal"
import { TerminalProcess } from "../TerminalProcess"
import { TerminalRegistry } from "../TerminalRegistry"

const PAGER = process.platform === "win32" ? "" : "cat"

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

describe("TerminalRegistry", () => {
	// createTerminal is overloaded; MockInstance keeps the spy's overload set.
	let mockCreateTerminal: MockInstance<typeof vscode.window.createTerminal>

	beforeEach(() => {
		TerminalRegistry["terminals"] = []
		Terminal.setTerminalProfile(undefined)
		mockCreateTerminal = vi.spyOn(vscode.window, "createTerminal").mockImplementation(
			(..._args: unknown[]) =>
				({
					exitStatus: undefined,
					name: "Zoo Code",
					processId: Promise.resolve(123),
					creationOptions: {},
					state: {
						isInteractedWith: true,
						shell: { id: "test-shell", executable: "/bin/bash", args: [] },
					},
					dispose: vi.fn(),
					hide: vi.fn(),
					show: vi.fn(),
					sendText: vi.fn(),
					shellIntegration: {
						executeCommand: vi.fn(),
					},
				}) as unknown as vscode.Terminal,
		)
	})

	afterEach(() => {
		TerminalRegistry["terminals"] = []
		Terminal.setTerminalProfile(undefined)
		restoreGlobals()
	})

	describe("createTerminal", () => {
		it("creates terminal with PAGER set appropriately for platform", () => {
			TerminalRegistry.createTerminal("/test/path", "vscode")

			expect(mockCreateTerminal).toHaveBeenCalledWith({
				cwd: "/test/path",
				name: "Zoo Code",
				iconPath: expect.any(Object),
				env: {
					PAGER,
					ROO_ACTIVE: "true",
					VTE_VERSION: "0",
					PROMPT_EOL_MARK: "",
				},
			})
		})

		it("adds PROMPT_COMMAND when Terminal.getCommandDelay() > 0", () => {
			// Set command delay to 50ms for this test
			const originalDelay = Terminal.getCommandDelay()
			Terminal.setCommandDelay(50)

			try {
				TerminalRegistry.createTerminal("/test/path", "vscode")

				expect(mockCreateTerminal).toHaveBeenCalledWith({
					cwd: "/test/path",
					name: "Zoo Code",
					iconPath: expect.any(Object),
					env: {
						PAGER,
						ROO_ACTIVE: "true",
						PROMPT_COMMAND: "sleep 0.05",
						VTE_VERSION: "0",
						PROMPT_EOL_MARK: "",
					},
				})
			} finally {
				// Restore original delay
				Terminal.setCommandDelay(originalDelay)
			}
		})

		it("adds Oh My Zsh integration env var when enabled", () => {
			Terminal.setTerminalZshOhMy(true)
			try {
				TerminalRegistry.createTerminal("/test/path", "vscode")

				expect(mockCreateTerminal).toHaveBeenCalledWith({
					cwd: "/test/path",
					name: "Zoo Code",
					iconPath: expect.any(Object),
					env: {
						PAGER,
						ROO_ACTIVE: "true",
						VTE_VERSION: "0",
						PROMPT_EOL_MARK: "",
						ITERM_SHELL_INTEGRATION_INSTALLED: "Yes",
					},
				})
			} finally {
				Terminal.setTerminalZshOhMy(false)
			}
		})

		it("adds Powerlevel10k integration env var when enabled", () => {
			Terminal.setTerminalZshP10k(true)
			try {
				TerminalRegistry.createTerminal("/test/path", "vscode")

				expect(mockCreateTerminal).toHaveBeenCalledWith({
					cwd: "/test/path",
					name: "Zoo Code",
					iconPath: expect.any(Object),
					env: {
						PAGER,
						ROO_ACTIVE: "true",
						VTE_VERSION: "0",
						PROMPT_EOL_MARK: "",
						POWERLEVEL9K_TERM_SHELL_INTEGRATION: "true",
					},
				})
			} finally {
				Terminal.setTerminalZshP10k(false)
			}
		})
	})

	describe("getOrCreateTerminal", () => {
		it("reuses an idle VS Code terminal when the selected profile is unchanged", async () => {
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")
			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(second).toBe(first)
			expect(mockCreateTerminal).toHaveBeenCalledTimes(1)
		})

		it("creates a new VS Code terminal after changing from default to an override", async () => {
			vi.spyOn(Terminal, "getProfileShell").mockReturnValue(undefined)
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			Terminal.setTerminalProfile("Git Bash")
			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(second).not.toBe(first)
			expect(mockCreateTerminal).toHaveBeenCalledTimes(2)
		})

		it("creates a new VS Code terminal after changing from an override to default", async () => {
			vi.spyOn(Terminal, "getProfileShell").mockReturnValue(undefined)
			Terminal.setTerminalProfile("Git Bash")
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			Terminal.setTerminalProfile(undefined)
			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(second).not.toBe(first)
			expect(mockCreateTerminal).toHaveBeenCalledTimes(2)
		})

		it("creates a new VS Code terminal after changing between named profiles", async () => {
			vi.spyOn(Terminal, "getProfileShell").mockReturnValue(undefined)
			Terminal.setTerminalProfile("Git Bash")
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			Terminal.setTerminalProfile("zsh")
			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(second).not.toBe(first)
			expect(mockCreateTerminal).toHaveBeenCalledTimes(2)
		})

		it("continues to reuse Execa terminals when the VS Code profile changes", async () => {
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "execa")

			Terminal.setTerminalProfile("Git Bash")
			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "execa")

			expect(second).toBe(first)
		})
	})

	describe("closeIdleTerminals", () => {
		it("disposes only idle VS Code terminals and cleans up their temporary zsh directories", () => {
			const idle = TerminalRegistry.createTerminal("/idle", "vscode") as Terminal
			const busy = TerminalRegistry.createTerminal("/busy", "vscode") as Terminal
			const execa = TerminalRegistry.createTerminal("/inline", "execa") as ExecaTerminal
			busy.busy = true
			const cleanupSpy = vi.spyOn(ShellIntegrationManager, "zshCleanupTmpDir")

			TerminalRegistry.closeIdleTerminals()

			expect(idle.terminal.dispose).toHaveBeenCalledTimes(1)
			expect(cleanupSpy).toHaveBeenCalledWith(idle.id)
			expect(busy.terminal.dispose).not.toHaveBeenCalled()
			expect(TerminalRegistry["terminals"]).toEqual([busy, execa])
		})
	})

	describe("onDidEndTerminalShellExecution race condition (#489, #622)", () => {
		let startHandler: (e: vscode.TerminalShellExecutionStartEvent) => Promise<void>
		let endHandler: (e: vscode.TerminalShellExecutionEndEvent) => Promise<void>

		beforeEach(() => {
			// Reset the initialized flag so we can call initialize() in this block.
			TerminalRegistry["isInitialized"] = false

			// The global vscode mock doesn't define shell execution event
			// methods, so add them before spying.
			type MockWindow = Omit<
				typeof vscode.window,
				"onDidStartTerminalShellExecution" | "onDidEndTerminalShellExecution"
			> &
				Record<string, unknown>
			const mockWindow = vscode.window as MockWindow
			mockWindow.onDidStartTerminalShellExecution ??= () => ({ dispose: () => {} })
			mockWindow.onDidEndTerminalShellExecution ??= () => ({ dispose: () => {} })

			vi.spyOn(vscode.window, "onDidStartTerminalShellExecution").mockImplementation((handler) => {
				startHandler = handler
				return { dispose: vi.fn() }
			})

			vi.spyOn(vscode.window, "onDidEndTerminalShellExecution").mockImplementation((handler) => {
				endHandler = handler
				return { dispose: vi.fn() }
			})

			TerminalRegistry.initialize()
		})

		afterEach(() => {
			// Reset so other test blocks aren't affected.
			TerminalRegistry["isInitialized"] = false
		})

		it("calls shellExecutionComplete when end event fires before running is set (race)", async () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			// TerminalShellExecution double provides commandLine only.
			const mockExecution = { commandLine: { value: "echo hello" } } as unknown as vscode.TerminalShellExecution
			// TerminalProcess double provides command/emit/hasUnretrievedOutput.
			// Its prototype is the real TerminalProcess (constructor
			// bypassed) because the end handler's delivery check requires
			// instanceof. The race victim has already run
			// TerminalProcess.run()'s synchronous prefix, so it owns its
			// execution: run() assigns ownExecution before setActiveStream()
			// can set running=true, and no event handler can interleave
			// between the two synchronous steps. A process without
			// ownExecution is still in shell-setup and its end events are
			// foreign (PR #2871 review).
			const mockProcess = Object.assign(Object.create(TerminalProcess.prototype), {
				command: "echo hello",
				ownExecution: mockExecution,
				emit: vi.fn(),
				hasUnretrievedOutput: vi.fn().mockReturnValue(false),
			}) as unknown as TerminalProcess
			terminal.process = mockProcess

			// Simulate the race: running is still false (setActiveStream hasn't
			// been called yet), but the end event fires.
			expect(terminal.running).toBe(false)

			await endHandler({
				terminal: terminal.terminal,
				execution: mockExecution,
				exitCode: 0,
			} as vscode.TerminalShellExecutionEndEvent)

			// shellExecutionComplete should have been called exactly once, emitting
			// shell_execution_complete so TerminalProcess.run() unblocks.
			expect(mockProcess.emit).toHaveBeenCalledWith(
				"shell_execution_complete",
				expect.objectContaining({ exitCode: 0 }),
			)
			expect(mockProcess.emit).toHaveBeenCalledTimes(1)

			// Terminal should be back to idle state.
			expect(terminal.busy).toBe(false)
			expect(terminal.running).toBe(false)
		})

		it("sets busy=false without calling shellExecutionComplete when no process exists", async () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			terminal.busy = true
			terminal.process = undefined
			const completeSpy = vi.spyOn(terminal, "shellExecutionComplete")

			expect(terminal.running).toBe(false)

			// TerminalShellExecution double provides commandLine only.
			const mockExecution = { commandLine: { value: "echo hello" } } as unknown as vscode.TerminalShellExecution
			await endHandler({
				terminal: terminal.terminal,
				execution: mockExecution,
				exitCode: 0,
			} as vscode.TerminalShellExecutionEndEvent)

			expect(terminal.busy).toBe(false)
			expect(completeSpy).not.toHaveBeenCalled()
		})

		it(
			"ignores a late end event for a superseded execution instead of completing " +
				"the next command on the same reused terminal",
			async () => {
				const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal

				// Command A: started, then self-finalized (e.g. TerminalProcess's own D-marker
				// grace period elapsed without ever seeing onDidEndTerminalShellExecution --
				// see TerminalProcess.ts's finalize()). Its own execution reference is what the
				// registry must compare against, since terminal.activeShellExecution may
				// already be pointing at a different (or no) execution by the time A's stale
				// event finally arrives.
				const processA = new TerminalProcess(terminal)
				// TerminalShellExecution double provides commandLine only.
				const executionA = { commandLine: { value: "command A" } } as unknown as vscode.TerminalShellExecution
				processA.ownExecution = executionA
				const emitA = vi.spyOn(processA, "emit")

				// Command B has since started on the SAME reused terminal -- this is the
				// state TerminalRegistry sees by the time A's late event arrives: a live
				// process with its own, different execution.
				const processB = new TerminalProcess(terminal)
				// TerminalShellExecution double provides commandLine only.
				const executionB = { commandLine: { value: "command B" } } as unknown as vscode.TerminalShellExecution
				processB.ownExecution = executionB
				terminal.process = processB
				terminal.running = true
				const emitB = vi.spyOn(processB, "emit")

				// A's end event finally arrives, referencing A's (now superseded) execution.
				await endHandler({
					terminal: terminal.terminal,
					execution: executionA,
					exitCode: 1,
				} as vscode.TerminalShellExecutionEndEvent)

				// B must be completely unaffected: no shell_execution_complete delivered to
				// either process, and B is still the terminal's live process.
				expect(emitA).not.toHaveBeenCalled()
				expect(emitB).not.toHaveBeenCalled()
				expect(terminal.process).toBe(processB)
				expect(terminal.running).toBe(true)

				// B's own end event, referencing B's execution, must still work normally.
				await endHandler({
					terminal: terminal.terminal,
					execution: executionB,
					exitCode: 0,
				} as vscode.TerminalShellExecutionEndEvent)

				expect(emitB).toHaveBeenCalledWith("shell_execution_complete", expect.objectContaining({ exitCode: 0 }))
			},
		)

		it("ignores a start event for a different (stale) execution and does not overwrite the stream", async () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal

			// processA owns executionA — this is the current, live command.
			const processA = new TerminalProcess(terminal)
			// TerminalShellExecution double provides commandLine and read().
			const executionA = {
				commandLine: { value: "command A" },
				read: vi.fn(),
			} as unknown as vscode.TerminalShellExecution
			processA.ownExecution = executionA
			terminal.process = processA
			const setStreamSpy = vi.spyOn(terminal, "setActiveStream")

			// A stale start event arrives referencing a *different* execution (executionB).
			// This can happen when VSCode fires a delayed start event for a prior terminal
			// session on the same reused terminal object.
			// TerminalShellExecution double provides commandLine and read().
			const executionB = {
				commandLine: { value: "stale command" },
				read: vi.fn(),
			} as unknown as vscode.TerminalShellExecution
			await startHandler({
				terminal: terminal.terminal,
				execution: executionB,
			} as vscode.TerminalShellExecutionStartEvent)

			// The stale event must be ignored: read() must not be called on it and the
			// terminal's active stream must not be replaced.
			expect(executionB.read).not.toHaveBeenCalled()
			expect(setStreamSpy).not.toHaveBeenCalled()
		})

		it("sets the stream when the start event matches the process's own execution", async () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal

			const process = new TerminalProcess(terminal)
			const mockStream = (async function* () {})()
			// TerminalShellExecution double provides commandLine and read().
			const execution = {
				commandLine: { value: "echo hi" },
				read: vi.fn().mockReturnValue(mockStream),
			} as unknown as vscode.TerminalShellExecution
			process.ownExecution = execution
			terminal.process = process
			const setStreamSpy = vi.spyOn(terminal, "setActiveStream")

			await startHandler({
				terminal: terminal.terminal,
				execution,
			} as vscode.TerminalShellExecutionStartEvent)

			expect(execution.read).toHaveBeenCalledTimes(1)
			expect(setStreamSpy).toHaveBeenCalledWith(mockStream)
			expect(terminal.busy).toBe(true)
		})
	})

	describe("releaseTerminalsForTask", () => {
		it("aborts a busy terminal's running process and disassociates it from the task (#245)", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode")
			const abort = vi.fn()
			terminal.taskId = "task-245"
			terminal.busy = true
			// TerminalProcess double provides abort() only.
			terminal.process = { abort } as unknown as TerminalProcess

			TerminalRegistry.releaseTerminalsForTask("task-245")

			expect(abort).toHaveBeenCalledTimes(1)
			expect(terminal.taskId).toBeUndefined()
		})

		it("does not abort an idle (not busy) terminal but still disassociates it", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode")
			const abort = vi.fn()
			terminal.taskId = "task-idle"
			terminal.busy = false
			// TerminalProcess double provides abort() only.
			terminal.process = { abort } as unknown as TerminalProcess

			TerminalRegistry.releaseTerminalsForTask("task-idle")

			expect(abort).not.toHaveBeenCalled()
			expect(terminal.taskId).toBeUndefined()
		})

		it("only releases terminals belonging to the given task", () => {
			const a = TerminalRegistry.createTerminal("/a", "vscode")
			const b = TerminalRegistry.createTerminal("/b", "vscode")
			const abortA = vi.fn()
			const abortB = vi.fn()
			a.taskId = "task-A"
			a.busy = true
			// TerminalProcess double provides abort() only.
			a.process = { abort: abortA } as unknown as TerminalProcess
			b.taskId = "task-B"
			b.busy = true
			// TerminalProcess double provides abort() only.
			b.process = { abort: abortB } as unknown as TerminalProcess

			TerminalRegistry.releaseTerminalsForTask("task-A")

			expect(abortA).toHaveBeenCalledTimes(1)
			expect(a.taskId).toBeUndefined()
			expect(abortB).not.toHaveBeenCalled()
			expect(b.taskId).toBe("task-B")
		})

		it("swallows errors thrown by process.abort() and still disassociates the terminal", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode")
			terminal.taskId = "task-throw"
			terminal.busy = true
			// TerminalProcess double provides abort() only.
			terminal.process = {
				abort: vi.fn(() => {
					throw new Error("boom")
				}),
			} as unknown as TerminalProcess

			expect(() => TerminalRegistry.releaseTerminalsForTask("task-throw")).not.toThrow()
			expect(terminal.taskId).toBeUndefined()
		})
	})

	describe("onDidCloseTerminal finalization (#1362)", () => {
		let closeHandler: (vsceTerminal: vscode.Terminal) => void
		let startHandler: (e: vscode.TerminalShellExecutionStartEvent) => Promise<void>
		let endHandler: (e: vscode.TerminalShellExecutionEndEvent) => Promise<void>

		beforeEach(() => {
			// Reset the initialized flag so we can call initialize() in this block.
			TerminalRegistry["isInitialized"] = false

			// The global vscode mock doesn't define shell execution event
			// methods, so add them before spying.
			type MockWindow = Omit<
				typeof vscode.window,
				"onDidStartTerminalShellExecution" | "onDidEndTerminalShellExecution"
			> &
				Record<string, unknown>
			const mockWindow = vscode.window as MockWindow
			mockWindow.onDidStartTerminalShellExecution ??= () => ({ dispose: () => {} })
			mockWindow.onDidEndTerminalShellExecution ??= () => ({ dispose: () => {} })

			vi.spyOn(vscode.window, "onDidCloseTerminal").mockImplementation((handler) => {
				closeHandler = handler
				return { dispose: vi.fn() }
			})

			vi.spyOn(vscode.window, "onDidStartTerminalShellExecution").mockImplementation((handler) => {
				startHandler = handler
				return { dispose: vi.fn() }
			})

			vi.spyOn(vscode.window, "onDidEndTerminalShellExecution").mockImplementation((handler) => {
				endHandler = handler
				return { dispose: vi.fn() }
			})

			TerminalRegistry.initialize()
		})

		afterEach(() => {
			// Reset so other test blocks aren't affected.
			TerminalRegistry["isInitialized"] = false
		})

		// VS Code sets exitStatus before firing onDidCloseTerminal.
		function markClosed(terminal: Terminal): void {
			;(terminal.terminal as { exitStatus?: unknown }).exitStatus = { code: undefined }
		}

		// One chunk, then silence: the command is still running and the stream
		// never closes on its own.
		function pendingStream(): AsyncIterable<string> {
			return (async function* () {
				yield "partial output"
				await new Promise<string>(() => {})
			})()
		}

		// Let TerminalProcess.run()'s microtasks settle between events.
		const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

		it("finalizes an attached running command with an unknown exit code when its terminal closes (#1362)", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			markClosed(terminal)
			// TerminalProcess double provides command/emit/hasUnretrievedOutput.
			const mockProcess = {
				command: "git rebase -i",
				emit: vi.fn(),
				hasUnretrievedOutput: vi.fn().mockReturnValue(false),
			} as unknown as TerminalProcess
			terminal.process = mockProcess
			terminal.busy = true
			terminal.running = true

			closeHandler(terminal.terminal)

			// The closed terminal can never deliver onDidEndTerminalShellExecution
			// or a D marker, so the close event itself must deliver the completion
			// (unknown exit code) that unblocks TerminalProcess.run().
			expect(mockProcess.emit).toHaveBeenCalledWith(
				"shell_execution_complete",
				expect.objectContaining({ exitCode: undefined }),
			)
			expect(terminal.busy).toBe(false)
			expect(terminal.running).toBe(false)
		})

		it("does not re-finalize an already finished command when its terminal closes", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			markClosed(terminal)
			const mockProcess = {
				command: "echo done",
				emit: vi.fn(),
				hasUnretrievedOutput: vi.fn().mockReturnValue(false),
			} as unknown as TerminalProcess
			terminal.process = mockProcess
			terminal.busy = false
			terminal.running = false

			closeHandler(terminal.terminal)

			expect(mockProcess.emit).not.toHaveBeenCalled()
		})

		it("still cleans up the zsh tmp dir of a closing terminal without a command", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			markClosed(terminal)
			terminal.process = undefined
			terminal.busy = false
			const cleanupSpy = vi.spyOn(ShellIntegrationManager, "zshCleanupTmpDir")

			closeHandler(terminal.terminal)

			expect(cleanupSpy).toHaveBeenCalledWith(terminal.id)
		})

		it("ignores a close event for a terminal that is not registered", () => {
			// VS Code can deliver onDidCloseTerminal for terminals this
			// extension did not create; the handler must neither finalize
			// nor clean up anything for them.
			const cleanupSpy = vi.spyOn(ShellIntegrationManager, "zshCleanupTmpDir")
			const foreignTerminal = {
				name: "foreign",
				exitStatus: { code: undefined },
			} as unknown as vscode.Terminal

			expect(() => closeHandler(foreignTerminal)).not.toThrow()
			expect(cleanupSpy).not.toHaveBeenCalled()
		})

		// PR #2871 review: the close handler can fire while runCommand is
		// still waiting for shell integration. The close finalizes the
		// attached command; the setup continuation that runs later must
		// recognize the finalized command instead of submitting it or
		// raising the execa fallback.
		describe("close during shell integration setup", () => {
			beforeEach(() => {
				Terminal.setShellIntegrationTimeout(50)
			})

			afterEach(() => {
				vi.useRealTimers()
				Terminal.setShellIntegrationTimeout(Terminal.defaultShellIntegrationTimeout)
			})

			// A terminal whose shell integration never activates on its own:
			// the command sits in the setup wait instead of running.
			function setupPhaseTerminal(): Terminal {
				const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
				;(terminal.terminal as { shellIntegration?: unknown }).shellIntegration = undefined
				return terminal
			}

			it("does not raise the no-shell-integration fallback for a command its closed terminal already finalized", async () => {
				const terminal = setupPhaseTerminal()
				const onNoShellIntegration = vi.fn()
				const onCompleted = vi.fn()
				const exited = vi.fn()
				const result = terminal.runCommand("npm test", {
					onLine: () => {},
					onCompleted,
					onShellExecutionStarted: () => {},
					onShellExecutionComplete: exited,
					onNoShellIntegration,
				})
				await flush()

				markClosed(terminal)
				closeHandler(terminal.terminal)
				// The close finalized the attached command with an unknown exit code.
				expect(exited).toHaveBeenCalledTimes(1)
				expect(terminal.busy).toBe(false)

				// The setup wait rejects after the close; its late result must
				// not raise the fallback for an already-finalized command, and
				// the run promise must settle with the delivered exit details.
				await new Promise((resolve) => setTimeout(resolve, 120))
				await flush()

				expect(onNoShellIntegration).not.toHaveBeenCalled()
				expect(onCompleted).toHaveBeenCalledTimes(1)
				const outcome = await Promise.race([
					result.then(() => "resolved" as const),
					new Promise((resolve) => setTimeout(() => resolve("stuck"), 500)),
				])
				expect(outcome).toBe("resolved")
				expect(exited).toHaveBeenCalledTimes(1)
			})

			it("delivers the close completion first and settles the run promise at initialization recovery", async () => {
				Terminal.setShellIntegrationTimeout(150)
				// Fake timers before runCommand: the pending-state assertion
				// must be immune to a worker pause that would otherwise let the
				// real setup timeout expire before the check below.
				vi.useFakeTimers()
				const terminal = setupPhaseTerminal()
				const exited = vi.fn()
				const result = terminal.runCommand("npm test", {
					onLine: () => {},
					onCompleted: () => {},
					onShellExecutionStarted: () => {},
					onShellExecutionComplete: exited,
				})
				await vi.advanceTimersByTimeAsync(0)

				markClosed(terminal)
				closeHandler(terminal.terminal)
				expect(exited).toHaveBeenCalledTimes(1)

				// The close alone delivers completion; the promise stays
				// pending until the setup recovery runs. Checked with the fake
				// clock still at zero, so the pending 150ms setup timeout
				// cannot expire first and settle the promise.
				let settledAtClose = false
				void result.then(
					() => {
						settledAtClose = true
					},
					() => {
						settledAtClose = true
					},
				)
				await vi.advanceTimersByTimeAsync(0)
				expect(settledAtClose).toBe(false)

				// Advance past the setup timeout: initialization recovery
				// settles the command the close already finalized.
				await vi.advanceTimersByTimeAsync(200)
				const outcome = await Promise.race([
					result.then(() => "settled" as const),
					vi.advanceTimersByTimeAsync(500).then(() => "stuck" as const),
				])
				expect(outcome).toBe("settled")
			})

			it("never submits the command when shell integration activates after the close finalized it", async () => {
				Terminal.setShellIntegrationTimeout(200)
				let fireShellIntegrationChange: ((e: { terminal: vscode.Terminal }) => void) | undefined
				vi.spyOn(vscode.window, "onDidChangeTerminalShellIntegration").mockImplementation((handler) => {
					fireShellIntegrationChange = handler as typeof fireShellIntegrationChange
					return { dispose: vi.fn() }
				})
				const terminal = setupPhaseTerminal()
				const executeCommand = vi.fn()
				const onNoShellIntegration = vi.fn()
				const exited = vi.fn()
				const result = terminal.runCommand("npm test", {
					onLine: () => {},
					onCompleted: () => {},
					onShellExecutionStarted: () => {},
					onShellExecutionComplete: exited,
					onNoShellIntegration,
				})
				// The pre-fix code can reject this promise late; mark the
				// rejection handled, the assertions below decide the outcome.
				result.catch(() => {})
				await flush()

				markClosed(terminal)
				closeHandler(terminal.terminal)
				expect(exited).toHaveBeenCalledTimes(1)

				// VS Code reports shell integration on the closing terminal;
				// the finalized command must not be submitted to it.
				;(terminal.terminal as { shellIntegration?: unknown }).shellIntegration = {
					executeCommand,
				}
				fireShellIntegrationChange?.({ terminal: terminal.terminal })
				await new Promise((resolve) => setTimeout(resolve, 250))
				await flush()

				expect(executeCommand).not.toHaveBeenCalled()
				expect(onNoShellIntegration).not.toHaveBeenCalled()
				const outcome = await Promise.race([
					result.then(() => "resolved" as const),
					new Promise((resolve) => setTimeout(() => resolve("stuck"), 500)),
				])
				expect(outcome).toBe("resolved")
				expect(exited).toHaveBeenCalledTimes(1)
			})

			it("does not drop a live command when a foreign end event arrives during setup", async () => {
				Terminal.setShellIntegrationTimeout(500)
				// Fake timers before runCommand: a worker pause must not
				// expire the 500ms setup deadline before the foreign end
				// event and the activation below run (same timing approach
				// as the close-recovery test above).
				vi.useFakeTimers()
				let fireShellIntegrationChange: ((e: { terminal: vscode.Terminal }) => void) | undefined
				vi.spyOn(vscode.window, "onDidChangeTerminalShellIntegration").mockImplementation((handler) => {
					fireShellIntegrationChange = handler as typeof fireShellIntegrationChange
					return { dispose: vi.fn() }
				})
				const terminal = setupPhaseTerminal()
				const mockExecution = {
					commandLine: { value: "npm test" },
					read: vi.fn().mockReturnValue(pendingStream()),
				} as unknown as vscode.TerminalShellExecution
				const executeCommand = vi.fn().mockReturnValue(mockExecution)
				const onNoShellIntegration = vi.fn()
				const exited = vi.fn()
				const result = terminal.runCommand("npm test", {
					onLine: () => {},
					onCompleted: () => {},
					onShellExecutionStarted: () => {},
					onShellExecutionComplete: exited,
					onNoShellIntegration,
				})
				// The pre-fix code settles this promise on the late setup
				// continuation after the foreign end event detached the
				// command; mark the rejection handled, the assertions below
				// decide the outcome.
				result.catch(() => {})
				await vi.advanceTimersByTimeAsync(0)

				// A superseded execution's end event arrives while the
				// command still waits for shell integration: the waiting
				// process owns no execution yet, so the event is foreign and
				// must not detach the live command.
				await endHandler({
					terminal: terminal.terminal,
					execution: { commandLine: { value: "superseded command" } },
					exitCode: 0,
				} as vscode.TerminalShellExecutionEndEvent)
				await vi.advanceTimersByTimeAsync(0)

				// Shell integration activates on the still-open terminal
				// while the setup deadline is still pending; the live
				// command must be submitted, never settled as completed by
				// its own setup continuation.
				;(terminal.terminal as { shellIntegration?: unknown }).shellIntegration = {
					executeCommand,
				}
				fireShellIntegrationChange?.({ terminal: terminal.terminal })
				await vi.advanceTimersByTimeAsync(120)

				expect(executeCommand).toHaveBeenCalledTimes(1)
				expect(onNoShellIntegration).not.toHaveBeenCalled()
				expect(exited).not.toHaveBeenCalled()

				// The command is live: its real close afterwards completes
				// it exactly once. Advance past the setup deadline: the
				// close delivered the completion and the promise settles
				// with it.
				markClosed(terminal)
				closeHandler(terminal.terminal)
				await vi.advanceTimersByTimeAsync(200)
				const outcome = await Promise.race([
					result.then(() => "resolved" as const),
					vi.advanceTimersByTimeAsync(500).then(() => "stuck" as const),
				])
				expect(outcome).toBe("resolved")
				expect(exited).toHaveBeenCalledTimes(1)
			})
		})

		it.each([
			["start", "end", "close"],
			["start", "close", "end"],
			["end", "start", "close"],
			["end", "close", "start"],
			["close", "start", "end"],
			["close", "end", "start"],
		])("resolves the run promise with exactly one completion for event order %j", async (first, second, third) => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			const mockExecution = {
				commandLine: { value: "git rebase -i HEAD~3" },
				read: vi.fn().mockReturnValue(pendingStream()),
			} as unknown as vscode.TerminalShellExecution
			vi.mocked(terminal.terminal.shellIntegration!.executeCommand).mockReturnValue(mockExecution)

			const exited = vi.fn()
			const result = terminal.runCommand("git rebase -i HEAD~3", {
				onLine: () => {},
				onCompleted: () => {},
				onShellExecutionStarted: () => {},
				onShellExecutionComplete: exited,
			})
			// Let TerminalProcess.run() reach its first await point.
			await flush()

			// The run promise must still be pending before any of the three
			// events: only a completion event may settle it.
			let settledBeforeEvents = false
			void result.then(() => {
				settledBeforeEvents = true
			})
			await flush()
			expect(settledBeforeEvents).toBe(false)

			for (const event of [first, second, third]) {
				if (event === "start") {
					await startHandler({
						terminal: terminal.terminal,
						execution: mockExecution,
					} as vscode.TerminalShellExecutionStartEvent)
				} else if (event === "end") {
					await endHandler({
						terminal: terminal.terminal,
						execution: mockExecution,
						exitCode: 0,
					} as vscode.TerminalShellExecutionEndEvent)
				} else {
					markClosed(terminal)
					closeHandler(terminal.terminal)
				}
				await flush()
			}

			// No closed terminal may leave the command awaiting completion: the
			// merged runCommand promise must resolve without the 5s stream
			// timeout, with exactly one completion delivery (the one "exited"
			// status the webview needs).
			const outcome = await Promise.race([
				result.then(() => "resolved"),
				new Promise((resolve) => setTimeout(() => resolve("stuck"), 2_500)),
			])
			expect(outcome).toBe("resolved")
			expect(exited).toHaveBeenCalledTimes(1)
		})
	})
})
