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
	execa: vi.fn(() => (_strings: TemplateStringsArray, command: string) => ({
		pid: undefined,
		iterable: async function* () {
			yield command === "test" ? "output\n" : command + "\n"
		},
	})),
	ExecaError: class extends Error {},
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
		it.each(["same", "other"])("does not reuse a running shell for %s", async (taskId) => {
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "same", "vscode")
			first.busy = false
			first.running = true
			expect(await TerminalRegistry.getOrCreateTerminal("/test/path", taskId, "vscode")).not.toBe(first)
			first.running = false
			expect(await TerminalRegistry.getOrCreateTerminal("/test/path", "same", "vscode")).toBe(first)
		})

		it.each([true, false])("keeps queued output with its task during transfer (released=%s)", async (released) => {
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "owner", "vscode")
			if (!(first instanceof Terminal)) throw new Error("Expected a VS Code terminal")
			const pending = vi.spyOn(first, "getProcessesWithOutput").mockReturnValue([new TerminalProcess(first)])
			if (released) TerminalRegistry.releaseTerminalsForTask("owner")
			const other = await TerminalRegistry.getOrCreateTerminal("/test/path", "successor", "vscode")
			expect(other).not.toBe(first)
			expect(TerminalRegistry.getBackgroundTerminals(false, "successor")).not.toContain(first)
			expect(TerminalRegistry.getBackgroundTerminals(false, "owner").includes(first)).toBe(released)
			pending.mockReturnValue([])
			expect(await TerminalRegistry.getOrCreateTerminal("/test/path", "third", "vscode")).toBe(first)
		})

		it("keeps a detached command readable across reuse until its summary is saved", async () => {
			const terminal = await TerminalRegistry.getOrCreateTerminal("/test/path", "reuse", "execa")
			if (!(terminal instanceof ExecaTerminal)) throw new Error("Expected an Execa terminal")
			const done = vi.fn()
			const command = terminal.runCommand("test", {
				onLine: vi.fn(),
				onCompleted: done,
				onShellExecutionStarted: vi.fn(),
				onShellExecutionComplete: vi.fn(),
			})
			command.continue()
			await vi.waitFor(() => expect(done).toHaveBeenCalledOnce())
			const commits: Array<() => void> = []
			expect(terminal.getUnretrievedOutput(commits)).toBe("output\n")
			const later = terminal.runCommand("later", {
				onLine: vi.fn(),
				onCompleted: vi.fn(),
				onShellExecutionStarted: vi.fn(),
				onShellExecutionComplete: vi.fn(),
			})
			await later
			expect(terminal.getProcessesWithOutput()).toEqual([command])
			for (const commit of commits) commit()
			expect(terminal.getProcessesWithOutput()).toEqual([])
			expect(terminal.getUnretrievedOutput()).toBe("")
		})
		it("retains recent unread terminals without closing user tabs or evicting the live owner", async () => {
			const first = await TerminalRegistry.getOrCreateTerminal("/test/path", "live", "vscode")
			if (!(first instanceof Terminal)) throw new Error("Expected a VS Code terminal")
			vi.spyOn(first, "getProcessesWithOutput").mockReturnValue([new TerminalProcess(first)])
			const active = ["busy", "running"].map((flag) => {
				const terminal = TerminalRegistry.createTerminal("/test/path", "vscode") as Terminal
				terminal.taskId = flag
				const capture = new TerminalProcess(terminal)
				vi.spyOn(capture, "hasUnretrievedOutput").mockReturnValue(true)
				terminal.completedProcesses.push(capture)
				terminal.busy = flag === "busy"
				terminal.running = flag === "running"
				TerminalRegistry.releaseTerminalsForTask(flag)
				return terminal
			})
			const count = TerminalRegistry["maxIdleCaptures"]
			const retired = []
			for (let i = 0; i < count + 1; i++) {
				const owner = String(i)
				const terminal = await TerminalRegistry.getOrCreateTerminal("/test/path", owner, "vscode")
				if (!(terminal instanceof Terminal)) throw new Error("Expected a VS Code terminal")
				const capture = new TerminalProcess(terminal)
				vi.spyOn(capture, "hasUnretrievedOutput").mockReturnValue(true)
				terminal.completedProcesses.push(capture)
				retired.push(terminal)
				TerminalRegistry.releaseTerminalsForTask(owner)
			}
			expect(TerminalRegistry.getTerminals(false, "live")).toContain(first)
			expect(TerminalRegistry.getBackgroundTerminals(true)).toContain(active[0])
			expect(TerminalRegistry.getBackgroundTerminals(false)).toEqual([active[1], ...retired])
			expect(TerminalRegistry.getBackgroundTerminals(false, String(count))).toEqual([retired[0], retired.at(-1)])
			expect(retired[0].terminal.dispose).not.toHaveBeenCalled()
			expect(retired[0].getProcessesWithOutput()).toEqual([])
			expect(await TerminalRegistry.getOrCreateTerminal("/test/path", "next", "vscode")).toBe(retired[0])
			expect(active[0].getProcessesWithOutput()).toHaveLength(1)
			expect(active[1].getProcessesWithOutput()).toHaveLength(1)
		})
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

		it("reads completed commands in order exactly once when the same task reuses Execa", async () => {
			const terminal = await TerminalRegistry.getOrCreateTerminal("/test/path", "owner", "execa")
			if (!(terminal instanceof ExecaTerminal)) throw new Error("Expected an Execa terminal")
			for (const name of ["first", "second", "third"]) {
				const done = vi.fn()
				const command = terminal.runCommand(name, {
					onLine: vi.fn(),
					onCompleted: done,
					onShellExecutionStarted: vi.fn(),
					onShellExecutionComplete: vi.fn(),
				})
				command.continue()
				await command
				await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(name + "\n", command))
				expect(await TerminalRegistry.getOrCreateTerminal("/test/path", "owner", "execa")).toBe(terminal)
			}
			const commits: Array<() => void> = []
			const observed = terminal.getUnretrievedOutput(commits)
			expect(observed).toBe("first\nsecond\nthird\n")
			expect(terminal.getUnretrievedOutput([])).toBe(observed)
			expect(terminal.getLastCommand()).toBe("third")
			for (const commit of commits) commit()
			expect(terminal.getUnretrievedOutput()).toBe("")
		})

		it("reuses a finished Execa process and bounds the released capture queue", async () => {
			const limit = TerminalRegistry["maxIdleCaptures"]
			const released = []
			for (let i = 0; i <= limit; i++) {
				const owner = "execa-" + i
				const terminal = await TerminalRegistry.getOrCreateTerminal("/test/path", owner, "execa")
				if (!(terminal instanceof ExecaTerminal)) throw new Error("Expected an Execa terminal")
				const done = vi.fn()
				const command = terminal.runCommand("test", {
					onLine: vi.fn(),
					onCompleted: done,
					onShellExecutionStarted: vi.fn(),
					onShellExecutionComplete: vi.fn(),
				})
				expect(terminal.running).toBe(true)
				command.continue()
				await command
				await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith("output\n", command))
				expect(terminal.running).toBe(false)
				expect(terminal.busy).toBe(false)
				expect(await TerminalRegistry.getOrCreateTerminal("/test/path", owner, "execa")).toBe(terminal)
				expect(command.hasUnretrievedOutput()).toBe(true)
				released.push(terminal)
				TerminalRegistry.releaseTerminalsForTask(owner)
			}
			const held = TerminalRegistry.getBackgroundTerminals(false)
			expect(held).toHaveLength(limit)
			expect(held).not.toContain(released[0])
			expect(held).toContain(released.at(-1))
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
})
