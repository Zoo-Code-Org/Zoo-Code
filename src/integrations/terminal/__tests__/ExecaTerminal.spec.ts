// npx vitest run src/integrations/terminal/__tests__/ExecaTerminal.spec.ts

import { RooTerminalCallbacks } from "../types"
import { ExecaTerminal } from "../ExecaTerminal"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"

vi.mock("ps-tree", () => ({
	default: (_pid: number, callback: (error: Error | null, children: []) => void) => callback(null, []),
}))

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

	it("captures output written after continue, including a final line without a newline", async () => {
		const terminal = new ExecaTerminal(1, process.cwd())
		const foreground = vi.fn()
		const background = vi.fn()
		let finish!: (captured: unknown[][]) => void
		const completed = new Promise<unknown[][]>((resolve) => {
			finish = resolve
		})
		const script = "console.log('first'); setTimeout(() => process.stdout.write('last'), 200)"
		const execution = terminal.runCommand('"' + process.execPath + '" -e "' + script + '"', {
			onLine: (text, subprocess) => {
				foreground(text)
				subprocess.continue()
			},
			onBackgroundOutput: background,
			onCompleted: () => finish(background.mock.calls.map((call) => [...call])),
			onShellExecutionStarted: vi.fn(),
			onShellExecutionComplete: vi.fn(),
		})
		let completionObserved = false
		void completed.then(() => {
			completionObserved = true
		})
		await execution
		expect(completionObserved).toBe(false)
		expect(await completed).toEqual([["last"]])
		expect(foreground.mock.calls).toEqual([["first\n"]])
		expect(background.mock.calls).toEqual([["last"]])
		expect(execution.getUnretrievedOutput()).toBe("last")
	})

	it("flushes output held by the throttle before returning control", () => {
		const terminal = new ExecaTerminal(1, process.cwd())
		const subprocess = new ExecaTerminalProcess(terminal)
		const foreground = vi.fn()
		const returned = vi.fn(() => expect(foreground).toHaveBeenCalledExactlyOnceWith("throttled\n"))
		subprocess.on("line", foreground)
		subprocess.on("continue", returned)
		subprocess["fullOutput"] = "throttled\n"
		subprocess.continue()
		expect(returned).toHaveBeenCalledOnce()
		expect(subprocess.getUnretrievedOutput()).toBe("")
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
})
