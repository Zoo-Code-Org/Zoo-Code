// npx vitest run src/integrations/terminal/__tests__/TerminalRegistry.spec.ts

import type { MockInstance } from "vitest"
import * as vscode from "vscode"

import { restoreGlobals } from "../../../test-utils/reset"
import { ExecaTerminal } from "../ExecaTerminal"
import { ShellIntegrationManager } from "../ShellIntegrationManager"
import { Terminal } from "../Terminal"
import { TerminalProcess } from "../TerminalProcess"
import { TerminalRegistry } from "../TerminalRegistry"
import type { RooTerminalCallbacks } from "../types"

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
			// TerminalProcess double provides command/emit/hasUnretrievedOutput.
			const mockProcess = {
				command: "echo hello",
				emit: vi.fn(),
				hasUnretrievedOutput: vi.fn().mockReturnValue(false),
			} as unknown as TerminalProcess
			terminal.process = mockProcess

			// Simulate the race: running is still false (setActiveStream hasn't
			// been called yet), but the end event fires.
			expect(terminal.running).toBe(false)

			// TerminalShellExecution double provides commandLine only.
			const mockExecution = { commandLine: { value: "echo hello" } } as unknown as vscode.TerminalShellExecution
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

	describe("dead shell-integration terminals (#704)", () => {
		// Builds a vscode.Terminal double whose integration report the test can
		// drop to simulate a long-session shell death (exitStatus stays
		// undefined: VS Code never fired the close event).
		const makeVsceTerminal = () => ({
			exitStatus: undefined,
			name: "Zoo Code",
			processId: Promise.resolve(123),
			creationOptions: {},
			state: { isInteractedWith: true, shell: { id: "test-shell", executable: "/bin/bash", args: [] } },
			dispose: vi.fn(),
			hide: vi.fn(),
			show: vi.fn(),
			sendText: vi.fn(),
			shellIntegration: undefined as vscode.TerminalShellIntegration | undefined,
		})

		// Drops the integration report on a Terminal's underlying double. The
		// double assertion is the sanctioned test-double shape; the shell
		// integration field is what the fix observes (readonly on the real API).
		const setIntegrationReport = (terminal: Terminal, value: vscode.TerminalShellIntegration | undefined) => {
			;(
				terminal.terminal as unknown as { shellIntegration: vscode.TerminalShellIntegration | undefined }
			).shellIntegration = value
		}
		const dropIntegrationReport = (terminal: Terminal) => setIntegrationReport(terminal, undefined)

		// An integration double whose executeCommand() never starts a stream:
		// no onDidStartTerminalShellExecution, so TerminalProcess.run hits its
		// stream timeout. executeCommand only; the real object also has cwd.
		const stalledIntegration = () =>
			({ executeCommand: vi.fn().mockReturnValue({}) }) as unknown as vscode.TerminalShellIntegration

		// Tracks whether a runCommand() call settled, so a test can assert the
		// call is still pending before its deadline.
		const trackSettled = (run: PromiseLike<unknown>) => {
			const state = { settled: false }
			run.then(
				() => {
					state.settled = true
				},
				() => {
					state.settled = true
				},
			)
			return state
		}

		// Fresh callbacks per test: shared vi.fn()s would accumulate calls.
		const makeCallbacks = () =>
			({
				onLine: vi.fn(),
				onCompleted: vi.fn(),
				onShellExecutionStarted: vi.fn(),
				onShellExecutionComplete: vi.fn(),
				onNoShellIntegration: vi.fn(),
			}) satisfies RooTerminalCallbacks

		// Pushes a completed process with unread output into the terminal's
		// queue. TerminalProcess double provides the three output-queue
		// members. Returns the hasUnretrievedOutput mock so a test can end
		// the deferral (the consumer read the output).
		const pushUnreadOutput = (terminal: Terminal) => {
			const hasOutput = vi.fn(() => true)
			terminal.completedProcesses.push({
				command: "tail -f log",
				getUnretrievedOutput: vi.fn(() => "tail output"),
				hasUnretrievedOutput: hasOutput,
				trimRetrievedOutput: vi.fn(),
			} as unknown as TerminalProcess)
			return hasOutput
		}

		it("recycles a terminal whose confirmed integration is gone and spawns a replacement", async () => {
			const first = (await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")) as Terminal

			// Long-session death: the integration wait passed before (seen), VS
			// Code no longer reports it, exitStatus is still undefined.
			first["shellIntegrationSeen"] = true
			dropIntegrationReport(first)

			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(second).not.toBe(first)
			expect(first.terminal.dispose).toHaveBeenCalledTimes(1)
			expect(mockCreateTerminal).toHaveBeenCalledTimes(2)
		})

		it("keeps a terminal that never confirmed integration (cold start) across selections", async () => {
			// A cold terminal (integration not active yet) must not be recycled,
			// or every command against a slow-starting shell spawns a new terminal.
			const first = (await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")) as Terminal
			dropIntegrationReport(first)

			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(second).toBe(first)
			expect(first.terminal.dispose).not.toHaveBeenCalled()
		})

		it("does not recycle a busy terminal even when its integration is gone", async () => {
			const first = (await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")) as Terminal
			first["shellIntegrationSeen"] = true
			dropIntegrationReport(first)
			first.busy = true

			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			// Busy wins: the in-flight command must not lose its terminal, but the
			// command itself needs a fresh one.
			expect(first.terminal.dispose).not.toHaveBeenCalled()
			expect(TerminalRegistry["terminals"]).toContain(first)
			expect(second).not.toBe(first)
		})

		it("reports lost integration only after a confirmed start", () => {
			const vsce = makeVsceTerminal()
			const terminal = new Terminal(90, vsce as unknown as vscode.Terminal, "/test/path")

			// Cold: no confirmed start and no report - reusable.
			expect(terminal.hasLostShellIntegration()).toBe(false)

			// Confirmed start with the report present - reusable.
			terminal["shellIntegrationSeen"] = true
			setIntegrationReport(terminal, { executeCommand: vi.fn() } as unknown as vscode.TerminalShellIntegration)
			expect(terminal.hasLostShellIntegration()).toBe(false)

			// Confirmed start, report gone - the #704 zombie.
			setIntegrationReport(terminal, undefined)
			expect(terminal.hasLostShellIntegration()).toBe(true)

			// An observed failure marks the terminal dead on its own.
			const marked = new Terminal(92, makeVsceTerminal() as unknown as vscode.Terminal, "/test/path")
			marked["shellIntegrationLost"] = true
			expect(marked.hasLostShellIntegration()).toBe(true)
		})

		it("never flags an Execa terminal as integration-lost", () => {
			const execa = TerminalRegistry.createTerminal("/test/path", "execa") as ExecaTerminal
			expect(execa.hasLostShellIntegration()).toBe(false)
		})

		it("marks a proven terminal dead when its integration wait times out", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				const vsce = makeVsceTerminal() // no integration, never activates
				const terminal = new Terminal(91, vsce as unknown as vscode.Terminal, "/test/path")
				// The terminal passed the wait before (long session).
				terminal["shellIntegrationSeen"] = true

				const callbacks = {
					onLine: vi.fn(),
					onCompleted: vi.fn(),
					onShellExecutionStarted: vi.fn(),
					onShellExecutionComplete: vi.fn(),
				} satisfies RooTerminalCallbacks

				const run = terminal.runCommand("echo hi", callbacks)
				// The terminal is busy for the whole wait, and the call is still
				// pending before the deadline (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2 + 100)
				await run

				expect(terminal["shellIntegrationLost"]).toBe(true)
				expect(terminal.hasLostShellIntegration()).toBe(true)
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not mark a cold terminal dead when its first integration wait times out", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				const vsce = makeVsceTerminal() // no integration, never activates
				const terminal = new Terminal(93, vsce as unknown as vscode.Terminal, "/test/path")
				// No confirmed start yet: a slow-starting shell must stay reusable.

				const callbacks = {
					onLine: vi.fn(),
					onCompleted: vi.fn(),
					onShellExecutionStarted: vi.fn(),
					onShellExecutionComplete: vi.fn(),
				} satisfies RooTerminalCallbacks

				const run = terminal.runCommand("echo hi", callbacks)
				// The terminal is busy for the whole wait, and the call is still
				// pending before the deadline (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2 + 100)
				await run

				expect(terminal["shellIntegrationLost"]).toBe(false)
				expect(terminal.hasLostShellIntegration()).toBe(false)
			} finally {
				vi.useRealTimers()
			}
		})

		it("marks a proven terminal dead when its command stream does not start", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				const vsce = makeVsceTerminal()
				// VS Code keeps the integration object, so the wait resolves at
				// once; the shell behind it no longer starts a stream (#704).
				vsce.shellIntegration = stalledIntegration()
				// The adoption confirmed the terminal before the command.
				const terminal = new Terminal(94, vsce as unknown as vscode.Terminal, "/test/path")
				const callbacks = makeCallbacks()

				const run = terminal.runCommand("echo hi", callbacks)
				// The call is pending and the terminal busy before the stream
				// deadline (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2 + 100)
				await run

				expect(callbacks.onNoShellIntegration).toHaveBeenCalledWith(
					expect.objectContaining({ commandSubmitted: true }),
					expect.anything(),
				)
				expect(terminal.hasLostShellIntegration()).toBe(true)
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not mark a cold terminal whose first stream start fails", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				const vsce = makeVsceTerminal()
				const terminal = new Terminal(95, vsce as unknown as vscode.Terminal, "/test/path")
				// The report arrives after construction: the first wait passes
				// inside this call, so the terminal is still cold.
				setIntegrationReport(terminal, stalledIntegration())
				const callbacks = makeCallbacks()

				const run = terminal.runCommand("echo hi", callbacks)
				// The call is pending and the terminal busy before the stream
				// deadline (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2 + 100)
				await run

				expect(callbacks.onNoShellIntegration).toHaveBeenCalledTimes(1)
				expect(terminal.hasLostShellIntegration()).toBe(false)
			} finally {
				vi.useRealTimers()
			}
		})

		it("a successful run proves the terminal; the loss shows when the report goes", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				// The terminal starts cold; the report arrives before the call,
				// so the fast-path wait resolves and the run proves the terminal.
				const vsce = makeVsceTerminal()
				const terminal = new Terminal(96, vsce as unknown as vscode.Terminal, "/test/path")
				setIntegrationReport(terminal, stalledIntegration())
				expect(terminal.hasLostShellIntegration()).toBe(false)
				const callbacks = makeCallbacks()

				const run = terminal.runCommand("echo hi", callbacks)
				await vi.advanceTimersByTimeAsync(0)
				expect(vsce.shellIntegration?.executeCommand).toHaveBeenCalledTimes(1)

				// The start and end events VS Code fires for the execution.
				terminal.setActiveStream((async function* () {})())
				terminal.shellExecutionComplete({ exitCode: 0 })
				await run

				expect(callbacks.onCompleted).toHaveBeenCalledTimes(1)
				expect(terminal.busy).toBe(false)
				expect(terminal.hasLostShellIntegration()).toBe(false)

				// Long-session death: VS Code drops the report.
				dropIntegrationReport(terminal)
				expect(terminal.hasLostShellIntegration()).toBe(true)
			} finally {
				vi.useRealTimers()
			}
		})

		it("an adopted terminal that reports integration is proven until the report goes", () => {
			const vsce = makeVsceTerminal()
			vsce.shellIntegration = stalledIntegration()
			const terminal = new Terminal(97, vsce as unknown as vscode.Terminal, "/test/path")

			expect(terminal.hasLostShellIntegration()).toBe(false)

			dropIntegrationReport(terminal)

			expect(terminal.hasLostShellIntegration()).toBe(true)
		})

		it("defers recycling a dead terminal that holds unread output until a consumer reads it", async () => {
			const first = (await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")) as Terminal
			first["shellIntegrationSeen"] = true
			dropIntegrationReport(first)
			// A completed command left output that no consumer read yet.
			const hasOutput = pushUnreadOutput(first)

			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			// The dead terminal waits for its reader; the command gets another one.
			expect(second).not.toBe(first)
			expect(first.terminal.dispose).not.toHaveBeenCalled()
			expect(TerminalRegistry["terminals"]).toContain(first)
			expect(TerminalRegistry.getUnretrievedOutput(first.id)).toBe("tail output")

			// The consumer read the output: the next selection recycles it.
			hasOutput.mockReturnValue(false)
			await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(first.terminal.dispose).toHaveBeenCalledTimes(1)
			expect(TerminalRegistry["terminals"]).not.toContain(first)
		})

		it("removes the terminal from the registry even when VS Code's dispose throws", () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			vi.mocked(terminal.terminal.dispose).mockImplementation(() => {
				throw new Error("dispose failed")
			})
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			TerminalRegistry.recycleTerminal(terminal.id)

			expect(TerminalRegistry["terminals"]).not.toContain(terminal)
			expect(errorSpy).toHaveBeenCalledWith(
				`[TerminalRegistry] Error disposing terminal ${terminal.id} on recycle:`,
				expect.objectContaining({ message: "dispose failed" }),
			)
		})

		it("does not select a deferred dead terminal for another task (second-priority gate)", async () => {
			const first = (await TerminalRegistry.getOrCreateTerminal("/test/path", "owner", "vscode")) as Terminal
			first["shellIntegrationSeen"] = true
			dropIntegrationReport(first)
			pushUnreadOutput(first)

			const other = await TerminalRegistry.getOrCreateTerminal("/test/path", "other", "vscode")

			expect(other).not.toBe(first)
			expect(first.terminal.dispose).not.toHaveBeenCalled()
			expect(TerminalRegistry["terminals"]).toContain(first)
		})

		it("keeps a terminal whose submitted execution may still run until VS Code reports its end", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				const vsce = makeVsceTerminal()
				// The adoption confirmed the terminal before the command; the
				// integration object stays, so the wait resolves at once.
				vsce.shellIntegration = stalledIntegration()
				const terminal = new Terminal(98, vsce as unknown as vscode.Terminal, "/test/path")
				TerminalRegistry["terminals"].push(terminal)
				terminal.taskId = "task"
				const run = terminal.runCommand("echo hi", makeCallbacks())
				// The call is pending and the terminal busy before the stream
				// deadline (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() / 2 + 100)
				await run
				// The stream timed out after executeCommand(): dead and idle,
				// but the submitted execution is still open.
				expect(terminal.hasLostShellIntegration()).toBe(true)
				expect(terminal.busy).toBe(false)
				expect(terminal.activeShellExecution).toBeDefined()

				const during = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

				// A dispose can stop the command that still runs.
				expect(during).not.toBe(terminal)
				expect(terminal.terminal.dispose).not.toHaveBeenCalled()
				expect(TerminalRegistry["terminals"]).toContain(terminal)

				// onDidEndTerminalShellExecution clears the execution: the
				// next selection recycles the terminal.
				terminal.activeShellExecution = undefined
				await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

				expect(terminal.terminal.dispose).toHaveBeenCalledTimes(1)
				expect(TerminalRegistry["terminals"]).not.toContain(terminal)
			} finally {
				vi.useRealTimers()
			}
		})

		it("recycles a dead terminal once its stalled execution outlives the bounded deferral", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				// A known timeout pins the deferral boundary: the stall is
				// recorded when the stream-start timeout fires (t=1000), the
				// deferral lasts exactly one more timeout (expiry t=2000).
				vi.spyOn(Terminal, "getShellIntegrationTimeout").mockReturnValue(1_000)
				const vsce = makeVsceTerminal()
				vsce.shellIntegration = stalledIntegration()
				const terminal = new Terminal(100, vsce as unknown as vscode.Terminal, "/test/path")
				TerminalRegistry["terminals"].push(terminal)
				terminal.taskId = "task"
				const run = terminal.runCommand("echo hi", makeCallbacks())
				await vi.advanceTimersByTimeAsync(1_000 + 100)
				await run
				// VS Code never fires onDidEndTerminalShellExecution here.
				expect(terminal.activeShellExecution).toBeDefined()

				// One millisecond before the deferral expires the execution
				// still protects the terminal.
				await vi.advanceTimersByTimeAsync(999 - 100)
				const before = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")
				expect(before).not.toBe(terminal)
				expect(terminal.terminal.dispose).not.toHaveBeenCalled()
				expect(TerminalRegistry["terminals"]).toContain(terminal)

				// One millisecond later the deferral has expired: the next
				// selection recycles it like any other dead terminal.
				await vi.advanceTimersByTimeAsync(1)
				const after = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

				expect(after).not.toBe(terminal)
				expect(terminal.terminal.dispose).toHaveBeenCalledTimes(1)
				expect(TerminalRegistry["terminals"]).not.toContain(terminal)
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not let dead terminals pile up across repeated stalled commands", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				const stalled: Terminal[] = []

				for (let attempt = 0; attempt < 3; attempt++) {
					const terminal = (await TerminalRegistry.getOrCreateTerminal(
						"/test/path",
						"task",
						"vscode",
					)) as Terminal
					// Proven before the command; the integration object stays, but its
					// executeCommand() never starts a stream.
					terminal["shellIntegrationSeen"] = true
					setIntegrationReport(terminal, stalledIntegration())
					const run = terminal.runCommand("echo hi", makeCallbacks())
					await vi.advanceTimersByTimeAsync(Terminal.getShellIntegrationTimeout() + 100)
					await run
					expect(terminal.hasLostShellIntegration()).toBe(true)
					stalled.push(terminal)
					await vi.advanceTimersByTimeAsync(60_000)
				}

				const live = (await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")) as Terminal

				// Every stalled terminal was recycled; only the live one stays registered.
				expect(stalled).not.toContain(live)
				for (const terminal of stalled) {
					expect(terminal.terminal.dispose).toHaveBeenCalledTimes(1)
				}
				expect(TerminalRegistry["terminals"]).toStrictEqual([live])
			} finally {
				vi.useRealTimers()
			}
		})

		it("keeps a dead terminal holding unread live-process output until a consumer reads it", async () => {
			const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
			terminal["shellIntegrationSeen"] = true
			dropIntegrationReport(terminal)
			// Unread output on the live process slot, no completed entry: the
			// process disjunct of hasUnreadOutput. A real TerminalProcess with
			// seeded buffers — the stream pipeline needs a live shell, so only
			// the private buffer state is synthetic; every output method below
			// runs the real implementation.
			const process = Object.create(TerminalProcess.prototype) as TerminalProcess
			;(process as unknown as { fullOutput: string }).fullOutput = "tail output"
			;(process as unknown as { lastRetrievedIndex: number }).lastRetrievedIndex = 0
			;(process as unknown as { terminalRef: WeakRef<Terminal> }).terminalRef = new WeakRef(terminal)
			;(terminal as unknown as { streamClosed: boolean }).streamClosed = true
			terminal.process = process
			expect(process.hasUnretrievedOutput()).toBe(true)

			const second = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			// The reader has not come: the terminal is deferred, not selected.
			expect(second).not.toBe(terminal)
			expect(terminal.terminal.dispose).not.toHaveBeenCalled()
			expect(TerminalRegistry["terminals"]).toContain(terminal)

			// The consumer reads the output: the real read path drains the
			// buffer, and the next selection recycles the terminal.
			expect(terminal.getUnretrievedOutput()).toBe("tail output")
			expect(process.hasUnretrievedOutput()).toBe(false)
			await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

			expect(terminal.terminal.dispose).toHaveBeenCalledTimes(1)
			expect(TerminalRegistry["terminals"]).not.toContain(terminal)
		})

		it("recycles a cold terminal whose orphaned execution outlives the deferral", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				vi.spyOn(Terminal, "getShellIntegrationTimeout").mockReturnValue(1_000)
				const vsce = makeVsceTerminal()
				const terminal = new Terminal(101, vsce as unknown as vscode.Terminal, "/test/path")
				TerminalRegistry["terminals"].push(terminal)
				// The integration activates before the command but the terminal
				// is cold: it was constructed without a report, so the wait
				// passes INSIDE this command and confirmedBefore stays false.
				setIntegrationReport(terminal, stalledIntegration())
				terminal.taskId = "task"
				// Cold first command: the wait passes inside this call, the
				// stream start times out, VS Code never fires the end event.
				const run = terminal.runCommand("echo hi", makeCallbacks())
				// The call is pending and the terminal busy before the stream
				// deadline (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(1_000 / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(1_000 / 2 + 100)
				await run
				expect(terminal.activeShellExecution).toBeDefined()
				// Not marked lost: the cold retry path stays open.
				expect(terminal.hasLostShellIntegration()).toBe(false)

				// The shell dies afterwards: the integration report drops.
				setIntegrationReport(terminal, undefined)

				// One millisecond before the deferral expires the selection
				// still retains the terminal: not reused, not disposed.
				await vi.advanceTimersByTimeAsync(999 - 100)
				const before = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")
				expect(before).not.toBe(terminal)
				expect(terminal.terminal.dispose).not.toHaveBeenCalled()
				expect(TerminalRegistry["terminals"]).toContain(terminal)

				// One millisecond later the orphaned execution no longer
				// protects the dead terminal: the next selection recycles it.
				await vi.advanceTimersByTimeAsync(1)
				const after = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

				expect(after).not.toBe(terminal)
				expect(terminal.terminal.dispose).toHaveBeenCalledTimes(1)
				expect(TerminalRegistry["terminals"]).not.toContain(terminal)
			} finally {
				vi.useRealTimers()
			}
		})

		it("restarts the deferral when a retry's wait fails with the execution retained", async () => {
			vi.useFakeTimers()
			try {
				vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(false)
				vi.spyOn(Terminal, "getShellIntegrationTimeout").mockReturnValue(1_000)
				const vsce = makeVsceTerminal()
				const terminal = new Terminal(102, vsce as unknown as vscode.Terminal, "/test/path")
				TerminalRegistry["terminals"].push(terminal)
				terminal.taskId = "task"
				// Cold first command: the stream start times out, VS Code never
				// fires the end event, the execution stays open.
				setIntegrationReport(terminal, stalledIntegration())
				const run = terminal.runCommand("echo hi", makeCallbacks())
				// Both calls are pending and the terminal busy before their
				// deadlines (path rule: check a pending call).
				const settled = trackSettled(run)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(1_000 / 2)
				expect(terminal.busy).toBe(true)
				expect(settled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(1_000 / 2 + 100)
				await run
				expect(terminal.activeShellExecution).toBeDefined()

				// The retry reuses the still-alive terminal, then the shell
				// integration drops: the wait fails without submitting, the
				// terminal is marked lost, and the retained execution must
				// get a fresh deferral.
				const retry = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")
				expect(retry).toBe(terminal)
				dropIntegrationReport(terminal)
				const retryRun = terminal.runCommand("echo hi", makeCallbacks())
				const retrySettled = trackSettled(retryRun)
				expect(terminal.busy).toBe(true)
				await vi.advanceTimersByTimeAsync(1_000 / 2)
				expect(terminal.busy).toBe(true)
				expect(retrySettled.settled).toBe(false)
				await vi.advanceTimersByTimeAsync(1_000 / 2 + 100)
				await retryRun
				expect(terminal.activeShellExecution).toBeDefined()
				expect(terminal.hasLostShellIntegration()).toBe(true)

				// One millisecond before the restarted deferral expires the
				// selection still retains the dead terminal.
				await vi.advanceTimersByTimeAsync(999 - 100)
				const before = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")
				expect(before).not.toBe(terminal)
				expect(terminal.terminal.dispose).not.toHaveBeenCalled()
				expect(TerminalRegistry["terminals"]).toContain(terminal)

				// One millisecond later the deferral has expired and the next
				// selection recycles the dead terminal.
				await vi.advanceTimersByTimeAsync(1)
				const after = await TerminalRegistry.getOrCreateTerminal("/test/path", "task", "vscode")

				expect(after).not.toBe(terminal)
				expect(terminal.terminal.dispose).toHaveBeenCalledTimes(1)
				expect(TerminalRegistry["terminals"]).not.toContain(terminal)
			} finally {
				vi.useRealTimers()
			}
		})

		it("never marks a cmd.exe terminal: the shortcut's failure is a platform property", async () => {
			vi.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(true)
			const vsce = makeVsceTerminal()
			// Adopted with a report, so the terminal is confirmed before the call.
			vsce.shellIntegration = stalledIntegration()
			const terminal = new Terminal(99, vsce as unknown as vscode.Terminal, "/test/path")
			const callbacks = makeCallbacks()

			await terminal.runCommand("echo hi", callbacks)

			expect(callbacks.onNoShellIntegration).toHaveBeenCalledWith(
				expect.objectContaining({ commandSubmitted: false }),
				expect.anything(),
			)
			expect(terminal.hasLostShellIntegration()).toBe(false)
		})
	})
})
