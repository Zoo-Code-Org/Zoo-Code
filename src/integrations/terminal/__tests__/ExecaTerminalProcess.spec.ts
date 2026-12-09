// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.spec.ts

const mockPid = 12345

vitest.mock("execa", () => {
	const mockKill = vitest.fn()
	const execa = vitest.fn(function (_options: Record<string, unknown>) {
		return (_template: TemplateStringsArray, ..._args: unknown[]) => ({
			pid: mockPid,
			iterable: (_opts: Record<string, unknown>) =>
				(async function* () {
					yield "test output\n"
				})(),
			kill: mockKill,
		})
	})
	return { execa, ExecaError: class extends Error {} }
})

vitest.mock("ps-tree", () => ({
	default: vitest.fn(function (_: number, cb: (error: Error | null, children: readonly { PID: string }[]) => void) {
		return cb(null, [])
	}),
}))

vitest.mock("../processInfo", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../processInfo")>()

	return {
		...actual,
		// Only the ps lookup is mocked; the wrapper-shape check stays real.
		getProcessArgs: vitest.fn(),
	}
})

import { execa } from "execa"
import psTree from "ps-tree"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { getProcessArgs } from "../processInfo"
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

	describe("pid reporting (#2813)", () => {
		/**
		 * ps-tree resolves about 100 ms after spawn. The pid handed to the
		 * interface must be the refined (real command) pid, not the wrapper
		 * shell pid that the subprocess reports first.
		 */
		type PsRow = { COMMAND: string; PPID: string; PID: string; STAT: string }

		const psRow = (pid: string, ppid: string): PsRow => ({
			COMMAND: `sleep ${pid}`,
			PPID: ppid,
			PID: pid,
			STAT: "S",
		})

		/** A forked command: the wrapper stays alive to wait for both parts. */
		const forkCommand = "sleep 5 && echo done"

		/** Root args of a live wrapper shell running that command. */
		const forkWrapperArgs = "/bin/bash -c sleep 5 && echo done"

		/** A single simple command: the shell execs it, so the root args equal it. */
		const implicitExecCommand = "node server.js"

		/** Explicit exec form: the command string starts with exec. */
		const explicitExecCommand = "exec node server.js"

		/** Root args after either replacement: the command, without the shell. */
		const execRootArgs = "node server.js"

		/**
		 * Runs the command with the ps-tree callback held back. While the
		 * refinement is pending, nothing may reach setActiveStream: the
		 * interface keeps only the first reported pid, because
		 * ExecaTerminal.runCommand() listens to shell_execution_started with
		 * once(). The helper then releases the callback and asserts that the
		 * first reported pid is `expectedPid`.
		 */
		const runWithGatedPsTree = async (
			command: string,
			rootArgs: string | undefined | Error,
			rows: PsRow[],
			error: boolean,
			expectedPid: number,
		) => {
			let releasePsTree: () => void = () => {}
			const psTreeGate = new Promise<void>((resolveGate) => {
				releasePsTree = resolveGate
			})

			if (rootArgs instanceof Error) {
				vi.mocked(getProcessArgs).mockRejectedValue(rootArgs)
			} else {
				vi.mocked(getProcessArgs).mockResolvedValue(rootArgs)
			}

			vi.mocked(psTree).mockImplementation(
				(_: number, cb: (error: Error | null, children: readonly PsRow[]) => void) => {
					void psTreeGate.then(() => cb(error ? new Error("ps failed") : null, rows))
				},
			)

			const runPromise = terminalProcess.run(command)

			try {
				// Give run() a chance to (wrongly) report before the refinement resolves.
				await new Promise<void>((resolveWait) => setTimeout(resolveWait, 50))
				expect(mockTerminal.setActiveStream).not.toHaveBeenCalled()
			} finally {
				releasePsTree()
			}

			await runPromise

			const firstPidCall = vitest
				.mocked(mockTerminal.setActiveStream)
				.mock.calls.find((call) => call[1] !== undefined)

			expect(firstPidCall).toBeDefined()
			expect(firstPidCall?.[1]).toBe(expectedPid)
		}

		beforeEach(() => {
			// Deterministic shell so the spawn path does not depend on the host.
			vi.spyOn(shellUtils, "getShell").mockReturnValue("/bin/bash")
		})

		it("reports the actual command pid to the interface, not the wrapper shell pid", async () => {
			await runWithGatedPsTree(forkCommand, forkWrapperArgs, [psRow("54321", String(mockPid))], false, 54321)
		})

		it.each([
			{ case: "one child process", rows: [psRow("54321", String(mockPid))], error: false, expectedPid: 54321 },
			{
				case: "several child processes",
				rows: [psRow("54321", String(mockPid)), psRow("54322", String(mockPid))],
				error: false,
				expectedPid: 54321,
			},
			{
				case: "a child pid ps cannot parse",
				rows: [psRow("not-a-number", String(mockPid))],
				error: false,
				expectedPid: mockPid,
			},
			{ case: "no child process found", rows: [], error: false, expectedPid: mockPid },
			{ case: "a ps-tree error", rows: [], error: true, expectedPid: mockPid },
		])("reports the refined pid to the interface for $case", async ({ rows, error, expectedPid }) => {
			await runWithGatedPsTree(forkCommand, forkWrapperArgs, rows, error, expectedPid)
		})

		it("keeps the shell pid when the root-args lookup rejects unexpectedly", async () => {
			// The psTree callback must still resolve when the refinement throws,
			// so the emission and the abort path are not left waiting.
			await runWithGatedPsTree(
				forkCommand,
				new Error("ps crashed"),
				[psRow("54321", String(mockPid))],
				false,
				mockPid,
			)
		})

		it("keeps the root pid when the shell replaced itself implicitly and the tree shows a child", async () => {
			// `bash -c "node server.js"` execs the single simple command: the
			// root pid IS the command pid and its args equal the command, so
			// the spawned sleep is a grandchild, not the command.
			await runWithGatedPsTree(
				implicitExecCommand,
				execRootArgs,
				[psRow("54321", String(mockPid))],
				false,
				mockPid,
			)
		})

		it("keeps the root pid after an explicit exec replacement and the tree shows a child", async () => {
			// After `exec node server.js` the root args lost the wrapper shape
			// (`<shell> -c <command>`): the root pid IS the command pid.
			await runWithGatedPsTree(
				explicitExecCommand,
				execRootArgs,
				[psRow("54321", String(mockPid))],
				false,
				mockPid,
			)
		})

		it("refines to the child when the shell path contains spaces", async () => {
			// A configured shell such as /tmp/My Shell/bash reaches spawn
			// unchanged; its args start with that full path. A token split on
			// spaces would see "/tmp/My" and wrongly reject the live wrapper.
			vi.spyOn(shellUtils, "getShell").mockReturnValue("/tmp/My Shell/bash")

			await runWithGatedPsTree(
				"sleep 3 && echo done",
				"/tmp/My Shell/bash -c sleep 3 && echo done",
				[psRow("54321", String(mockPid))],
				false,
				54321,
			)
		})

		it("refines to the child when the OS resolved the spaced shell path differently", async () => {
			// The OS reports a differently resolved path that still carries
			// spaces: the head before the first " -c " separator keeps them
			// intact, so the base names match and the wrapper is accepted.
			vi.spyOn(shellUtils, "getShell").mockReturnValue("/opt/My Shell/bash")

			await runWithGatedPsTree(
				"sleep 3 && echo done",
				"/opt/real/bin/My Shell/bash -c sleep 3 && echo done",
				[psRow("54321", String(mockPid))],
				false,
				54321,
			)
		})

		it("keeps the root pid when a replacement shell reproduces the wrapper shape", async () => {
			// `exec /bin/bash -c 'sleep 5 && echo done'` leaves the root at
			// `/bin/bash -c sleep 5 && echo done` - the wrapper shape for the
			// configured shell, but for a different script than the spawned
			// one. The command text must match before the child refinement.
			await runWithGatedPsTree(
				"exec /bin/bash -c 'sleep 5 && echo done'",
				"/bin/bash -c sleep 5 && echo done",
				[psRow("54321", String(mockPid))],
				false,
				mockPid,
			)
		})

		it("refines to the child when the command has trailing spaces", async () => {
			// getProcessArgs() trims the lookup output, so the comparison must
			// not hinge on trailing whitespace of the spawned command.
			await runWithGatedPsTree(
				"sleep 4 && echo done  ",
				"/bin/bash -c sleep 4 && echo done",
				[psRow("54321", String(mockPid))],
				false,
				54321,
			)
		})

		it("refines to the child when the command spans multiple lines", async () => {
			// ps renders a newline inside an argument as a space; the
			// comparison normalizes both sides before it compares.
			await runWithGatedPsTree(
				"sleep 4\necho done",
				"/bin/bash -c sleep 4 echo done",
				[psRow("54321", String(mockPid))],
				false,
				54321,
			)
		})

		it("refines to the child when the command has a blank line", async () => {
			// ps maps each newline to one space, so a run of two newlines shows
			// up as two spaces; the comparison preserves that count.
			await runWithGatedPsTree(
				"sleep 2\n\necho done",
				"/bin/bash -c sleep 2  echo done",
				[psRow("54321", String(mockPid))],
				false,
				54321,
			)
		})

		it("refines to the child when the root-args lookup is unavailable (previous behavior)", async () => {
			// Without a root-args check the refinement keeps the fork-case
			// behavior: the replaced-shell case needs a POSIX shell, and every
			// POSIX platform ships ps.
			await runWithGatedPsTree(forkCommand, undefined, [psRow("54321", String(mockPid))], false, 54321)
		})
	})
})
