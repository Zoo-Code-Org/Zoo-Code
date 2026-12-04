// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.uncCwd.spec.ts
//
// Issue #2811: a command run in a workspace on a network/WSL path must not
// start cmd.exe in that path. cmd.exe prints a UNC error and then runs the
// command in the Windows directory. The spawn must use a safe directory and
// the output must name the effective directory before the command output.

const mockPid = 12345

// Gate shared with the execa mock: when armed, the raw command output waits
// until the test releases it, so the notice can be checked while run() is
// still pending (the notice must not wait for command completion).
const outputGate: { block: boolean; release: () => void } = { block: false, release: () => {} }

vitest.mock("execa", () => {
	const execa = vitest.fn(function (_options: Record<string, unknown>) {
		return (_template: TemplateStringsArray, ..._args: unknown[]) => ({
			pid: mockPid,
			iterable: (_opts: Record<string, unknown>) =>
				(async function* () {
					if (outputGate.block) {
						await new Promise<void>((resolve) => {
							outputGate.release = resolve
						})
					}
					yield "dir output\n"
				})(),
			kill: vitest.fn(),
		})
	})
	return { execa, ExecaError: class extends Error {} }
})

vitest.mock("ps-tree", () => ({
	default: vitest.fn(function (_: number, cb: (error: Error | null, children: readonly { PID: string }[]) => void) {
		return cb(null, [])
	}),
}))

import { execa } from "execa"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { BaseTerminal } from "../BaseTerminal"
import type { RooTerminal } from "../types"

import { clearAllMocks } from "../../../test-utils/reset"

const CMD_SHELL = "C:\\Windows\\System32\\cmd.exe"
const PWSH_SHELL = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
const BASH_SHELL = "C:\\Program Files\\Git\\bin\\bash.exe"
const UNC_CWD = "\\\\wsl.localhost\\Ubuntu\\home\\user\\proj"
const DRIVE_CWD = "C:\\Users\\u\\proj"

function makeTerminalProcess(cwd: string): ExecaTerminalProcess {
	// The double assertion mirrors the sibling ExecaTerminalProcess.spec.ts
	// scaffold: the RooTerminal double carries only the members run() reads.
	const mockTerminal = {
		provider: "execa",
		id: 1,
		busy: false,
		running: false,
		getCurrentWorkingDirectory: vitest.fn().mockReturnValue(cwd),
		isClosed: vitest.fn().mockReturnValue(false),
		runCommand: vitest.fn(),
		setActiveStream: vitest.fn(),
		shellExecutionComplete: vitest.fn(),
		getProcessesWithOutput: vitest.fn().mockReturnValue([]),
		getUnretrievedOutput: vitest.fn().mockReturnValue(""),
		getLastCommand: vitest.fn().mockReturnValue(""),
		cleanCompletedProcessQueue: vitest.fn(),
	} as unknown as RooTerminal

	return new ExecaTerminalProcess(mockTerminal)
}

describe("ExecaTerminalProcess UNC cwd guard (#2811)", () => {
	let originalPlatform: NodeJS.Platform

	beforeEach(() => {
		// Windows probe: the UNC limit is a cmd.exe limit on Windows.
		originalPlatform = process.platform
		Object.defineProperty(process, "platform", { value: "win32" })
		BaseTerminal.setExecaShellPath(CMD_SHELL)
	})

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: originalPlatform })
		BaseTerminal.setExecaShellPath(undefined)
		outputGate.block = false
		outputGate.release()
		clearAllMocks()
	})

	it("spawns a UNC workspace command outside the UNC path and names the effective directory", async () => {
		const process = makeTerminalProcess(UNC_CWD)

		await process.run("dir")

		// Double assertion: the mock's captured options are typed by execa's overloads.
		const options = vitest.mocked(execa).mock.calls[0]?.[0] as unknown as { cwd: string }
		expect(options.cwd).not.toBe(UNC_CWD)
		expect(options.cwd).not.toMatch(/^\\\\/)

		// Bracket access: fullOutput is protected on BaseTerminalProcess.
		const output = process["fullOutput"]
		expect(output).toContain("UNC")
		expect(output).toContain(options.cwd)
		expect(output.indexOf("UNC")!).toBeLessThan(output.indexOf("dir output")!)
	})

	it("delivers the notice while the command output is still pending", async () => {
		outputGate.block = true
		const proc = makeTerminalProcess(UNC_CWD)

		const runPromise = proc.run("dir")

		try {
			// The notice must reach the process output before the command ends,
			// not after the raw output was consumed.
			await vi.waitFor(() => {
				expect(proc["fullOutput"]).toContain("UNC")
			})
			expect(proc["fullOutput"]).not.toContain("dir output")
		} finally {
			outputGate.block = false
			outputGate.release()
			// Join run() on both success and failure so the command output is
			// consumed and the terminal cleaned up before the test ends.
			await runPromise
		}

		const output = proc["fullOutput"]
		expect(output).toContain("dir output")
		expect(output.indexOf("UNC")!).toBeLessThan(output.indexOf("dir output")!)
	})

	it.each([
		[CMD_SHELL, UNC_CWD, true],
		["cmd.exe", UNC_CWD, true],
		[CMD_SHELL, DRIVE_CWD, false],
		[PWSH_SHELL, UNC_CWD, false],
		[BASH_SHELL, UNC_CWD, false],
	])("resolved shell %s with workspace %s → guard fires: %s", async (shellPath, cwd, guarded) => {
		BaseTerminal.setExecaShellPath(shellPath)
		const process = makeTerminalProcess(cwd)

		await process.run("dir")

		// Double assertion: the mock's captured options are typed by execa's overloads.
		const options = vitest.mocked(execa).mock.calls[0]?.[0] as unknown as { cwd: string }
		const output = process["fullOutput"]

		if (guarded) {
			expect(options.cwd).not.toBe(cwd)
			expect(output).toContain("UNC")
			expect(output).toContain(String(options.cwd))
		} else {
			expect(options.cwd).toBe(cwd)
			expect(output).toBe("dir output\n")
		}
	})
})
