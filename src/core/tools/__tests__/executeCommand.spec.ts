//
// Tests the ExecuteCommand tool itself vs calling the tool where the tool is mocked.
//
import * as path from "path"
import * as fs from "fs/promises"
import type { Stats } from "fs"

import { ExecuteCommandOptions } from "../ExecuteCommandTool"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { ExecaTerminal } from "../../../integrations/terminal/ExecaTerminal"
import type { RooTerminalCallbacks } from "../../../integrations/terminal/types"
import { OutputInterceptor } from "../../../integrations/terminal/OutputInterceptor"
import { registerCommandOutput } from "../../task-persistence/commandOutputArtifacts"
import type { PersistedCommandOutput } from "@roo-code/types"
import { TERMINAL_PREVIEW_BYTES } from "@roo-code/types"

vitest.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vitest.fn().mockResolvedValue("/storage/tasks/test-task"),
}))
vitest.mock("../../task-persistence/commandOutputArtifacts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../task-persistence/commandOutputArtifacts")>()),
	registerCommandOutput: vitest.fn(),
}))
const filesystemMocks = vitest.hoisted(() => ({
	rename: vitest.fn().mockResolvedValue(undefined),
	access: vitest.fn(),
	copyFile: vitest.fn().mockResolvedValue(undefined),
	link: vitest.fn().mockResolvedValue(undefined),
	unlink: vitest.fn().mockResolvedValue(undefined),
	stat: vitest.fn(),
}))

// ExecuteCommandTool uses the default import; this suite configures named imports.
vitest.mock("fs/promises", () => ({ ...filesystemMocks, default: filesystemMocks }))

// Mock TerminalRegistry to control terminal creation
vitest.mock("../../../integrations/terminal/TerminalRegistry")

// Mock Terminal and ExecaTerminal classes
vitest.mock("../../../integrations/terminal/Terminal")
vitest.mock("../../../integrations/terminal/ExecaTerminal")

// Import the actual executeCommand function (not mocked)
import { executeCommandInTerminal } from "../ExecuteCommandTool"

// Tests for the executeCommand function
describe("executeCommand", () => {
	let mockTask: any
	let mockTerminal: any
	let mockProcess: any
	let mockProvider: any

	beforeEach(() => {
		vitest.clearAllMocks()

		// Mock filesystem checks to simulate an accessible directory.
		vitest.mocked(fs.access).mockResolvedValue(undefined)
		vitest.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as Stats)

		// Create mock provider
		mockProvider = {
			postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
			getState: vitest.fn().mockResolvedValue({
				terminalShellIntegrationDisabled: false,
			}),
		}

		// Create mock task
		mockTask = {
			cwd: "/test/project",
			taskId: "test-task-123",
			providerRef: {
				deref: vitest.fn().mockResolvedValue(mockProvider),
			},
			say: vitest.fn().mockResolvedValue(undefined),
			terminalProcesses: new Map(),
			supersedePendingAsk: vitest.fn(),
		}

		// Create mock process that resolves immediately
		mockProcess = Promise.resolve()
		mockProcess.continue = vitest.fn()

		// Create mock terminal with getCurrentWorkingDirectory method
		mockTerminal = {
			provider: "vscode",
			id: 1,
			initialCwd: "/test/project",
			getCurrentWorkingDirectory: vitest.fn().mockReturnValue("/test/project"),
			runCommand: vitest.fn().mockReturnValue(mockProcess),
			terminal: {
				show: vitest.fn(),
			},
		}

		// Mock TerminalRegistry.getOrCreateTerminal
		;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockTerminal)
		vitest.mocked(Terminal.isActiveShellCmdExe).mockReturnValue(false)
	})

	afterEach(() => {
		vitest.useRealTimers()
		vitest.restoreAllMocks()
	})

	describe("Working Directory Behavior", () => {
		it.each(["prefix\ntrailing", "prefix\n"])("publishes the final line exactly once for %j", async (snapshot) => {
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const capture = vitest.spyOn(OutputInterceptor.prototype, "write")
			mockTerminal.runCommand.mockImplementation((_cmd: string, callbacks: RooTerminalCallbacks) => {
				void callbacks.onLine("prefix\n", mockProcess)
				callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				void callbacks.onCompleted(snapshot, mockProcess)
				return mockProcess
			})
			await executeCommandInTerminal(mockTask, {
				executionId: "456",
				toolCallId: "tail",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})
			expect(capture.mock.calls.flat().join("")).toBe(snapshot)
			expect(registerCommandOutput).not.toHaveBeenCalled()
		})
		it("advertises the short reference only after output finalization and registration", async () => {
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "preview",
				totalBytes: 20_000,
				truncated: true,
				artifactPath: path.join("/storage/tasks/test-task/command-output", "cmd-123.45.ready"),
			})
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((output) => output)
			let finishRegistration!: (id: string) => void
			vitest.mocked(registerCommandOutput).mockReturnValueOnce(
				new Promise((resolve) => {
					finishRegistration = resolve
				}),
			)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				void callbacks.onCompleted("final line", mockProcess)
				return mockProcess
			})
			let returned = false
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "short-output",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}).then((value) => {
				returned = true
				return value
			})
			await vitest.waitFor(() => expect(registerCommandOutput).toHaveBeenCalled())
			expect(returned).toBe(false)
			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
				type: "commandExecutionStatus",
				text: JSON.stringify({ executionId: "123", status: "output", output: "final line" }),
			})
			finishRegistration("output-7")
			const [, result] = await execution
			expect(result).toContain("Artifact ID: output-7")
			expect(result).not.toContain("cmd-123.txt")
		})
		it("does not advertise an artifact when capture failed", async () => {
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			vitest
				.spyOn(OutputInterceptor.prototype, "finalize")
				.mockResolvedValue({ preview: "preview", totalBytes: 20000, truncated: true, artifactPath: null })
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				void callbacks.onCompleted("preview", mockProcess)
				callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				return mockProcess
			})
			const [, result] = await executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "failed-output",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})
			expect(result).toContain("could not be published as a readable artifact")
			expect(result).not.toContain("Artifact ID:")
			expect(registerCommandOutput).not.toHaveBeenCalled()
		})
		it.each([false, true, "both"])(
			"only advertises a published fallback if registration fails (rename failed=%s)",
			async (failed) => {
				if (failed === "both") vitest.mocked(fs.link).mockRejectedValueOnce(new Error("link failed"))
				if (failed) vitest.mocked(fs.rename).mockRejectedValueOnce(new Error("rename failed"))
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				const file = path.join("/storage", "cmd-123.45.ready")
				vitest
					.spyOn(OutputInterceptor.prototype, "finalize")
					.mockResolvedValue({ preview: "preview", totalBytes: 20000, truncated: true, artifactPath: file })
				vitest.mocked(registerCommandOutput).mockRejectedValueOnce(new Error("unavailable"))
				mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					void callbacks.onCompleted("preview", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					return mockProcess
				})
				const [, result] = await executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "fallback",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
				})
				expect(registerCommandOutput).toHaveBeenCalledWith(path.dirname(file), { file, move: true })
				expect(fs.unlink).toHaveBeenCalledTimes(failed === true ? 1 : 0)
				expect(fs.copyFile).not.toHaveBeenCalled()
				expect(fs.rename).toHaveBeenCalledWith(file, file.replace(".ready", ".fallback"))
				if (failed === "both") {
					expect(result).not.toContain("Artifact ID:")
					expect(result).toContain("could not be published")
				} else expect(result).toContain("Artifact ID: cmd-123.45.fallback")
			},
		)
		it("releases a closed capture when post-finalization ownership is unknown", async () => {
			let statCalls = 0
			vitest.mocked(fs.stat).mockImplementation(async () => {
				statCalls++
				if (statCalls > 1) throw Object.assign(new Error("busy"), { code: "EBUSY" })
				return { isDirectory: () => true, dev: 1, ino: 2, birthtimeNs: 1n } as unknown as Stats
			})
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const file = path.join("/storage", `cmd-123.${process.pid}.ready`)
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "preview",
				totalBytes: 20000,
				truncated: true,
				artifactPath: file,
			})
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				void callbacks.onCompleted("preview", mockProcess)
				callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				return mockProcess
			})
			const [, result] = await executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "unknown-owner",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})
			expect(registerCommandOutput).not.toHaveBeenCalled()
			expect(result).toContain(`Artifact ID: ${path.basename(file)}`)
		})
		it("returns the final snapshot while publication is still pending", async () => {
			vitest.useFakeTimers()
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((text) => text)
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			// The interceptor still holds the pre-completion preview while publication
			// is pending, so it must not stand in for the completion snapshot.
			vitest.spyOn(OutputInterceptor.prototype, "getPreview").mockReturnValue("prefix")
			let resolveProcess!: () => void
			const pending = Object.assign(
				new Promise<void>((resolve) => {
					resolveProcess = resolve
				}),
				{ continue: vitest.fn(), abort: vitest.fn() },
			)
			let finish!: RooTerminalCallbacks["onCompleted"]
			let resolveFinalize!: (value: PersistedCommandOutput) => void
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockReturnValueOnce(
				new Promise<PersistedCommandOutput>((resolve) => {
					resolveFinalize = resolve
				}),
			)
			mockTerminal.runCommand.mockImplementation((_command: string, events: RooTerminalCallbacks) => {
				finish = events.onCompleted
				return pending
			})
			let settled = false
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "pending-publication",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
				agentTimeout: 500,
			}).then((result) => {
				settled = true
				return result
			})
			// Let the tool reach runCommand so the completion callback is captured.
			await vitest.advanceTimersByTimeAsync(0)
			expect(finish).toBeTypeOf("function")
			// The shell settles and completion starts, but finalization stays pending
			// past the bounded storage wait.
			resolveProcess()
			const finishing = Promise.resolve(finish("prefix\nFINAL RESULT", mockProcess))
			await vitest.advanceTimersByTimeAsync(501)
			expect(settled).toBe(true)
			const [, answer] = await execution
			expect(answer).toContain("FINAL RESULT")
			expect(answer).toContain("Output is being saved")
			expect(answer).not.toContain("Command executed in terminal within working directory")
			expect(registerCommandOutput).not.toHaveBeenCalled()
			resolveFinalize({ preview: "preview", totalBytes: 0, truncated: false, artifactPath: null })
			await finishing
			resolveProcess()
		})
		it("bounds the pending snapshot by the configured preview size", async () => {
			vitest.useFakeTimers()
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((text) => text)
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			// The compressor caps at 50,000 characters for chat display, which is far
			// above the configured terminalOutputPreviewSize.
			mockProvider.getState = vitest.fn().mockResolvedValue({
				terminalShellIntegrationDisabled: false,
				terminalOutputPreviewSize: "small",
			})
			let resolveProcess!: () => void
			const pending = Object.assign(
				new Promise<void>((resolve) => {
					resolveProcess = resolve
				}),
				{ continue: vitest.fn(), abort: vitest.fn() },
			)
			let finish!: RooTerminalCallbacks["onCompleted"]
			let resolveFinalize!: (value: PersistedCommandOutput) => void
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockReturnValueOnce(
				new Promise<PersistedCommandOutput>((resolve) => {
					resolveFinalize = resolve
				}),
			)
			mockTerminal.runCommand.mockImplementation((_command: string, events: RooTerminalCallbacks) => {
				finish = events.onCompleted
				return pending
			})
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "124",
				toolCallId: "pending-bounded",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
				agentTimeout: 500,
			})
			await vitest.advanceTimersByTimeAsync(0)
			expect(finish).toBeTypeOf("function")
			resolveProcess()
			const finishing = Promise.resolve(finish("prefix\n" + "z".repeat(28_400) + "\nFINAL RESULT", mockProcess))
			await vitest.advanceTimersByTimeAsync(501)
			const [, answer] = await execution
			// The snapshot is truncated to the configured 5 KB preview, yet its final
			// suffix is still handed back.
			expect(answer.length).toBeLessThan(TERMINAL_PREVIEW_BYTES.small + 500)
			expect(answer).toContain("characters omitted")
			expect(answer).toContain("FINAL RESULT")
			expect(answer).toContain("Output is being saved")
			resolveFinalize({ preview: "preview", totalBytes: 0, truncated: false, artifactPath: null })
			await finishing
			resolveProcess()
		})
		it("starts the default publication budget after the process settles", async () => {
			vitest.useFakeTimers()
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((text) => text)
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			let resolveProcess!: () => void
			const pending = Object.assign(
				new Promise<void>((resolve) => {
					resolveProcess = resolve
				}),
				{ continue: vitest.fn(), abort: vitest.fn() },
			)
			let finish!: RooTerminalCallbacks["onCompleted"]
			let publish!: (id: string) => void
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "preview",
				totalBytes: 20000,
				truncated: true,
				artifactPath: "/storage/cmd-123.45.ready",
			})
			vitest.mocked(registerCommandOutput).mockReturnValueOnce(
				new Promise((resolve) => {
					publish = resolve
				}),
			)
			mockTerminal.runCommand.mockImplementation((_command: string, events: RooTerminalCallbacks) => {
				finish = events.onCompleted
				return pending
			})
			let settled = false
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "default-deadline",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}).then((result) => {
				settled = true
				return result
			})
			await vitest.advanceTimersByTimeAsync(12000)
			expect(settled).toBe(false)
			resolveProcess()
			const finishing = finish("final snapshot", mockProcess)
			await vitest.advanceTimersByTimeAsync(100)
			expect(registerCommandOutput).toHaveBeenCalledOnce()
			expect(settled).toBe(false)
			await vitest.advanceTimersByTimeAsync(10000)
			expect(settled).toBe(true)
			expect((await execution)[1]).toContain("final snapshot")
			publish("output-7")
			await finishing
		})
		it("should use terminal.getCurrentWorkingDirectory() in the output message for completed commands", async () => {
			// Setup: Mock terminal to return a different current working directory
			const initialCwd = "/test/project"
			const currentCwd = "/test/project/subdirectory"

			mockTask.cwd = initialCwd
			mockTerminal.initialCwd = initialCwd
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue(currentCwd)

			// Mock the terminal process to complete successfully
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				// Simulate command completion
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(mockTerminal.getCurrentWorkingDirectory).toHaveBeenCalled()
			expect(result).toContain(`within working directory '${currentCwd}'`)
			expect(result).not.toContain(`within working directory '${initialCwd}'`)
		})

		it("should use terminal.getCurrentWorkingDirectory() for VSCode Terminal with shell integration", async () => {
			// Setup: Mock VSCode Terminal instance
			const vscodeTerminal = new Terminal(1, undefined, "/test/project")
			const mockVSCodeTerminal = vscodeTerminal as any

			// Mock shell integration providing different cwd
			mockVSCodeTerminal.terminal = {
				show: vitest.fn(),
				shellIntegration: {
					cwd: { fsPath: "/test/project/changed-dir" },
				},
			}
			mockVSCodeTerminal.getCurrentWorkingDirectory = vitest.fn().mockReturnValue("/test/project/changed-dir")
			mockVSCodeTerminal.runCommand = vitest
				.fn()
				.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					setTimeout(() => {
						void callbacks.onCompleted("Command output", mockProcess)
						callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					}, 0)
					return mockProcess
				})
			;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockVSCodeTerminal)

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("within working directory '/test/project/changed-dir'")
		})

		it("should use terminal.getCurrentWorkingDirectory() for ExecaTerminal (always returns initialCwd)", async () => {
			// Setup: Mock ExecaTerminal instance
			const execaTerminal = new ExecaTerminal(1, "/test/project")
			const mockExecaTerminal = execaTerminal as any

			// ExecaTerminal always returns initialCwd
			mockExecaTerminal.getCurrentWorkingDirectory = vitest.fn().mockReturnValue("/test/project")
			mockExecaTerminal.runCommand = vitest
				.fn()
				.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					setTimeout(() => {
						void callbacks.onCompleted("Command output", mockProcess)
						callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					}, 0)
					return mockProcess
				})
			;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockExecaTerminal)

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: true, // Forces ExecaTerminal
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(mockExecaTerminal.getCurrentWorkingDirectory).toHaveBeenCalled()
			expect(result).toContain("within working directory '/test/project'")
		})
	})

	describe("Custom Working Directory", () => {
		it("should handle absolute custom cwd and use terminal.getCurrentWorkingDirectory() in output", async () => {
			const customCwd = "/custom/absolute/path"

			mockTerminal.getCurrentWorkingDirectory.mockReturnValue(customCwd)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd,
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(customCwd, mockTask.taskId, "vscode")
			expect(result).toContain(`within working directory '${customCwd}'`)
		})

		it("should handle relative custom cwd and use terminal.getCurrentWorkingDirectory() in output", async () => {
			const relativeCwd = "subdirectory"
			const resolvedCwd = path.resolve(mockTask.cwd, relativeCwd)

			mockTerminal.getCurrentWorkingDirectory.mockReturnValue(resolvedCwd)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: relativeCwd,
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(resolvedCwd, mockTask.taskId, "vscode")
			expect(result).toContain(`within working directory '${resolvedCwd.toPosix()}'`)
		})

		it("should return error when custom working directory does not exist", async () => {
			const nonExistentCwd = "/non/existent/path"

			// Mock fs.access to throw error for non-existent directory
			vitest
				.mocked(fs.access)
				.mockRejectedValue(Object.assign(new Error("Directory does not exist"), { code: "ENOENT" }))

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: nonExistentCwd,
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toBe(`Working directory '${nonExistentCwd}' does not exist.`)
			expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled()
		})

		it("should return error when custom working directory is an existing file", async () => {
			const filePath = "/existing/file.txt"
			vitest.mocked(fs.stat).mockResolvedValueOnce({ isDirectory: () => false } as Stats)

			const [rejected, result] = await executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: filePath,
				terminalShellIntegrationDisabled: false,
			})

			expect(rejected).toBe(false)
			expect(result).toBe(`Working directory '${filePath}' is not a directory.`)
			expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled()
		})

		it("reports a non-directory ancestor instead of a missing working directory", async () => {
			vitest
				.mocked(fs.stat)
				.mockRejectedValueOnce(Object.assign(new Error("Not a directory"), { code: "ENOTDIR" }))

			const result = await executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				customCwd: "/existing/file.txt/child",
			})

			expect(result).toEqual([false, "Working directory '/existing/file.txt/child' is not a directory."])
			expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled()
		})
	})

	describe("Terminal Provider Selection", () => {
		it("posts fallback status when cmd.exe requires the Execa provider", async () => {
			vitest.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(true)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			await executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})

			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "commandExecutionStatus",
					text: expect.stringContaining('"status":"fallback"'),
				}),
			)
		})

		it("should use vscode provider when shell integration is enabled", async () => {
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(mockTask.cwd, mockTask.taskId, "vscode")
		})

		it("should use execa provider when shell integration is disabled", async () => {
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command output", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo test",
				terminalShellIntegrationDisabled: true,
			}

			// Execute
			await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(mockTask.cwd, mockTask.taskId, "execa")
		})
	})

	describe("Command Execution States", () => {
		it("keeps a separate terminal process per tool call id and aborts only the timed-out one", async () => {
			vitest.useFakeTimers()
			const makePendingProcess = () =>
				Object.assign(new Promise<void>(() => {}), { continue: vitest.fn(), abort: vitest.fn() })
			const processA = makePendingProcess()
			const processB = makePendingProcess()
			mockTerminal.runCommand.mockReturnValueOnce(processA).mockReturnValueOnce(processB)

			const executionA = executeCommandInTerminal(mockTask, {
				executionId: "exec-a",
				toolCallId: "call-a",
				command: "sleep 10",
				terminalShellIntegrationDisabled: false,
				commandExecutionTimeout: 1_000,
			})
			await vitest.advanceTimersByTimeAsync(0)
			const executionB = executeCommandInTerminal(mockTask, {
				executionId: "exec-b",
				toolCallId: "call-b",
				command: "sleep 20",
				terminalShellIntegrationDisabled: false,
				commandExecutionTimeout: 5_000,
			})
			await vitest.advanceTimersByTimeAsync(0)

			expect(mockTask.terminalProcesses.get("call-a")).toBe(processA)
			expect(mockTask.terminalProcesses.get("call-b")).toBe(processB)

			await vitest.advanceTimersByTimeAsync(1_000)
			await executionA

			expect(processA.abort).toHaveBeenCalled()
			expect(processB.abort).not.toHaveBeenCalled()
			expect(mockTask.terminalProcesses.has("call-a")).toBe(false)
			expect(mockTask.terminalProcesses.get("call-b")).toBe(processB)

			await vitest.advanceTimersByTimeAsync(4_000)
			await executionB

			expect(mockTask.terminalProcesses.size).toBe(0)
		})

		it("retains completed output when its task is disposed during finalization", async () => {
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize").mockImplementationOnce(async () => {
				Object.assign(mockTask, { abort: true })
				return {
					preview: "old output",
					truncated: true,
					totalBytes: 50000,
					artifactPath: path.join("/storage", "cmd-123.45.ready"),
				}
			})
			vitest.mocked(registerCommandOutput).mockResolvedValueOnce("output-1")
			mockTerminal.runCommand.mockImplementation((_command: string, events: RooTerminalCallbacks) => {
				void events.onCompleted("old output", mockProcess)
				return mockProcess
			})
			await executeCommandInTerminal(mockTask, {
				executionId: "789",
				toolCallId: "disposed",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})
			expect(finalize).toHaveBeenCalledWith(false, expect.any(Function))
			expect(registerCommandOutput).toHaveBeenCalledExactlyOnceWith(path.normalize("/storage"), {
				file: path.join("/storage", "cmd-123.45.ready"),
				move: true,
			})
		})

		it.each([false, true, "unknown"] as const)(
			"blocks late publication when ownership changes or cannot be read (abort=%s)",
			async (aborted) => {
				vitest.spyOn(OutputInterceptor.prototype, "finalize")
				vitest.useFakeTimers()
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				const pending = Object.assign(new Promise<void>(() => {}), {
					continue: vitest.fn(),
					abort: vitest.fn(),
				})
				let finish!: RooTerminalCallbacks["onCompleted"]
				const write = vitest.spyOn(OutputInterceptor.prototype, "write")
				mockTerminal.runCommand.mockImplementation((_cmd: string, events: RooTerminalCallbacks) => {
					finish = events.onCompleted
					if (aborted === "unknown") void events.onLine("prefix", mockProcess)
					return pending
				})
				const execution = executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "old-owner",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
					agentTimeout: 1000,
				})
				await vitest.advanceTimersByTimeAsync(1100)
				await execution
				Object.assign(mockTask, { abort: aborted === true })
				if (aborted === "unknown") {
					const busy = Object.assign(new Error("busy"), { code: "EBUSY" })
					vitest.mocked(fs.stat).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
				} else vitest.mocked(fs.stat).mockResolvedValueOnce({ ino: 99, isDirectory: () => true } as Stats)
				write.mockClear()
				const suffix = "z".repeat(200000)
				await finish("prefix" + suffix, mockProcess)
				if (aborted === "unknown") expect(write).toHaveBeenCalledExactlyOnceWith(suffix)
				else expect(write).not.toHaveBeenCalled()
				if (aborted === "unknown") {
					const finalize = vitest.mocked(OutputInterceptor.prototype.finalize)
					expect(finalize).toHaveBeenCalledExactlyOnceWith(false, expect.any(Function))
					expect(write.mock.invocationCallOrder[0]).toBeLessThan(finalize.mock.invocationCallOrder[0])
					// The call order alone cannot prove the suffix reached the capture:
					// OutputInterceptor.write() drops chunks that arrive after finalize(),
					// so a suffix written too late would still satisfy the order check.
					// Assert what the real finalization captured instead.
					const persisted = (await finalize.mock.results[0]?.value) as PersistedCommandOutput | undefined
					expect(persisted?.totalBytes).toBe(200_006)
					expect(persisted?.preview).toContain(suffix.slice(suffix.length - 1_000))
					expect(persisted?.preview).toContain("bytes omitted")
					vitest.mocked(fs.stat).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }))
					const checking = finalize.mock.calls[0][1]?.()
					await vitest.advanceTimersByTimeAsync(100)
					expect(await checking).toBe(true)
					vitest.mocked(fs.stat).mockResolvedValueOnce({ ino: 99, isDirectory: () => true } as Stats)
					expect(await finalize.mock.calls[0][1]?.()).toBe(false)
					await vitest.advanceTimersByTimeAsync(0)
					expect(mockTask.say).toHaveBeenCalledWith(
						"command_output",
						expect.any(String),
						undefined,
						false,
						undefined,
						undefined,
						{ isNonInteractive: true },
					)
				} else expect(vitest.mocked(OutputInterceptor.prototype.finalize)).toHaveBeenCalledWith(true)
				expect(registerCommandOutput).not.toHaveBeenCalled()
			},
		)
		it("bounds a stalled foreground registration after exit", async () => {
			vitest.useFakeTimers()
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			let publish!: (id: string) => void
			let finish!: Promise<void>
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "visible",
				totalBytes: 20000,
				truncated: true,
				artifactPath: "/storage/cmd-123.45.ready",
			})
			vitest.mocked(registerCommandOutput).mockReturnValueOnce(
				new Promise((resolve) => {
					publish = resolve
				}),
			)
			mockTerminal.runCommand.mockImplementation((_command: string, events: RooTerminalCallbacks) => {
				void events.onLine("incomplete", mockProcess)
				finish = Promise.resolve(events.onCompleted("final snapshot", mockProcess))
				return mockProcess
			})
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "stalled",
				command: "echo test",
				agentTimeout: 500,
				terminalShellIntegrationDisabled: false,
			})
			await vitest.advanceTimersByTimeAsync(501)
			expect(registerCommandOutput).toHaveBeenCalledOnce()
			const [, answer] = await execution
			expect(answer).toContain("Output is being saved")
			expect(answer).toContain("final snapshot")
			expect(answer).not.toContain("incomplete")
			expect(answer).not.toContain("Artifact ID:")
			publish("output-7")
			await finish
		})
		it("releases the caller while background registration is stalled", async () => {
			vitest.useFakeTimers()
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const pending = Object.assign(new Promise<void>(() => {}), { continue: vitest.fn(), abort: vitest.fn() })
			let finish!: RooTerminalCallbacks["onCompleted"]
			let publish!: (id: string) => void
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "preview",
				totalBytes: 20000,
				truncated: true,
				artifactPath: "/storage/cmd-123.45.ready",
			})
			vitest.mocked(registerCommandOutput).mockReturnValueOnce(
				new Promise((resolve) => {
					publish = resolve
				}),
			)
			mockTerminal.runCommand.mockImplementation((_cmd: string, events: RooTerminalCallbacks) => {
				finish = events.onCompleted
				events.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				return pending
			})
			let settled = false
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "timed",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
				agentTimeout: 1000,
			}).then((result) => {
				settled = true
				return result
			})
			await vitest.advanceTimersByTimeAsync(1000)
			expect(pending.continue).toHaveBeenCalledOnce()
			const finished = finish("preview", mockProcess)
			await vitest.advanceTimersByTimeAsync(100)
			expect(registerCommandOutput).toHaveBeenCalledOnce()
			expect(settled).toBe(true)
			expect((await execution)[1]).toContain("Output is being saved")
			expect((await execution)[1]).not.toContain("Artifact ID:")
			publish("output-9")
			await finished
			expect(registerCommandOutput).toHaveBeenCalledOnce()
		})
		it.each(["different ending", "capt", "replaced", ""])("rejects divergent snapshot %s", async (snapshot) => {
			vitest.useFakeTimers()
			let finish!: RooTerminalCallbacks["onCompleted"]
			let detach!: () => void
			const pending = Object.assign(new Promise<void>(() => {}), {
				once: (event: string, listener: () => void) => {
					if (event === "continue") detach = listener
				},
				continue: vitest.fn(),
				abort: vitest.fn(),
			})
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((text) => text)
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				void callbacks.onLine("captured", mockProcess)
				finish = callbacks.onCompleted
				return pending
			})
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "789",
				toolCallId: "mismatch",
				agentTimeout: 1000,
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})
			await vitest.advanceTimersByTimeAsync(5)
			detach()
			await finish(snapshot, mockProcess)
			await vitest.advanceTimersByTimeAsync(1100)
			const [, answer] = await execution
			expect(finalize).toHaveBeenCalledWith(true, expect.any(Function))
			await vitest.waitFor(() =>
				expect(mockTask.say).toHaveBeenCalledWith(
					"command_output",
					snapshot,
					undefined,
					false,
					undefined,
					undefined,
					{ isNonInteractive: true },
				),
			)
			expect(registerCommandOutput).not.toHaveBeenCalled()
			expect(answer).not.toContain("Artifact ID:")
		})
		it.each(["before close", "after close", "replaced"] as const)(
			"publishes only verified captures after an ownership interruption (%s)",
			async (phase) => {
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				const busy = Object.assign(new Error("busy"), { code: "EBUSY" })
				const interrupt = () => vitest.mocked(fs.stat).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
				const write = vitest.spyOn(OutputInterceptor.prototype, "write")
				vitest
					.spyOn(OutputInterceptor.prototype, "finalize")
					.mockImplementationOnce(async (_discard, verify) => {
						expect(await verify?.()).toBe(true)
						if (phase === "after close") interrupt()
						if (phase === "replaced")
							vitest.mocked(fs.stat).mockResolvedValueOnce({ ino: 99, isDirectory: () => true } as Stats)
						return {
							preview: "output",
							totalBytes: 30000,
							truncated: true,
							artifactPath: "/storage/cmd-123.45.ready",
						}
					})
				if (phase !== "replaced") vitest.mocked(registerCommandOutput).mockResolvedValueOnce("output-7")
				mockTerminal.runCommand.mockImplementation((_cmd: string, events: RooTerminalCallbacks) => {
					if (phase === "before close") interrupt()
					void events.onCompleted("output", mockProcess)
					events.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					return mockProcess
				})
				const [, answer] = await executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "ownership",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
				})
				if (phase === "replaced") {
					expect(registerCommandOutput).not.toHaveBeenCalled()
					expect(answer).not.toContain("Artifact ID:")
				} else {
					expect(write).toHaveBeenCalledOnce()
					expect(write.mock.invocationCallOrder[0]).toBeLessThan(
						vitest.mocked(OutputInterceptor.prototype.finalize).mock.invocationCallOrder[0],
					)
					expect(registerCommandOutput).toHaveBeenCalledOnce()
					expect(answer).toContain("Artifact ID: output-7")
				}
			},
		)

		it.each(["prefix-tail", "changed", "prefix", undefined])(
			"reconciles skipped lines after disposal with %s",
			async (snapshot) => {
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				const write = vitest.spyOn(OutputInterceptor.prototype, "write")
				const finalize = vitest
					.spyOn(OutputInterceptor.prototype, "finalize")
					.mockResolvedValue({ preview: "prefix", totalBytes: 6, truncated: false, artifactPath: null })
				mockTerminal.runCommand.mockImplementation((_cmd: string, events: RooTerminalCallbacks) => {
					void events.onLine("prefix", mockProcess)
					Object.assign(mockTask, { abort: true })
					void events.onLine("-tail", mockProcess)
					void events.onCompleted(snapshot, mockProcess)
					events.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					return mockProcess
				})
				await executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "skipped",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
				})
				expect(write.mock.calls).toEqual(snapshot === "prefix-tail" ? [["prefix"], ["-tail"]] : [["prefix"]])
				expect(finalize).toHaveBeenCalledExactlyOnceWith(snapshot !== "prefix-tail", expect.any(Function))
			},
		)

		it("preserves a foreground spill when terminal normalization changes the snapshot", async () => {
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "visible",
				totalBytes: 20000,
				truncated: true,
				artifactPath: "/storage/cmd-123.45.ready",
			})
			vitest.mocked(registerCommandOutput).mockResolvedValueOnce("output-5")
			mockTerminal.runCommand.mockImplementation((_cmd: string, events: RooTerminalCallbacks) => {
				void events.onLine("captured", mockProcess)
				void events.onCompleted("changed", mockProcess)
				events.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				return mockProcess
			})
			const [, answer] = await executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "normal",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
			})
			expect(finalize).toHaveBeenCalledWith(false, expect.any(Function))
			expect(answer).toContain("Artifact ID: output-5")
		})
		it("allows an output folder creation to change Linux ctime while preserving the owner", async () => {
			const original = process.platform
			try {
				Object.defineProperty(process, "platform", { value: "linux" })
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				let time = 0n
				vitest.mocked(fs.stat).mockImplementation(async () =>
					Object.assign(Object.create(null), {
						isDirectory: () => true,
						dev: 1n,
						ino: 42n,
						birthtimeNs: ++time,
					}),
				)
				const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValueOnce({
					preview: "ok",
					totalBytes: 30000,
					truncated: true,
					artifactPath: path.join("/storage", "cmd-123.45.ready"),
				})
				vitest.mocked(registerCommandOutput).mockResolvedValueOnce("output-2")
				mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					void callbacks.onCompleted("ok", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					return mockProcess
				})
				const [, answer] = await executeCommandInTerminal(mockTask, {
					executionId: "789",
					toolCallId: "linux",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
				})
				expect(finalize).toHaveBeenCalledWith(false, expect.any(Function))
				expect(answer).toContain("Artifact ID: output-2")
			} finally {
				Object.defineProperty(process, "platform", { value: original })
			}
		})
		it.each(["ready\n", ""])(
			"publishes the missing terminal suffix after timeout with initial output %j",
			async (prefix) => {
				vitest.useFakeTimers()
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				const pending = Object.assign(new Promise<void>(() => {}), {
					continue: vitest.fn(),
					abort: vitest.fn(),
				})
				let finish!: RooTerminalCallbacks["onCompleted"]
				const write = vitest.spyOn(OutputInterceptor.prototype, "write")
				const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
					preview: "complete",
					totalBytes: 20000,
					truncated: true,
					artifactPath: path.join("/storage/tasks/test-task/command-output", "cmd-123.45.ready"),
				})
				vitest.mocked(registerCommandOutput).mockResolvedValueOnce("output-8")
				mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					finish = callbacks.onCompleted
					if (prefix) void callbacks.onLine(prefix, mockProcess)
					return pending
				})
				const execution = executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "background",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
					agentTimeout: 1000,
				})
				await vitest.advanceTimersByTimeAsync(1100)
				await execution
				expect(pending.continue).toHaveBeenCalledOnce()
				expect(finalize).not.toHaveBeenCalled()
				Object.assign(mockTask, { abort: true })
				await finish(prefix + "last line", mockProcess)
				expect(write.mock.calls.flat().join("")).toBe(prefix + "last line")
				expect(registerCommandOutput).toHaveBeenCalledOnce()
			},
		)
		it.each([true, false])("returns a live preview before completion (storage: %s)", async (storage) => {
			vitest.useFakeTimers()
			if (storage) mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			const pending = Object.assign(new Promise<void>(() => {}), { continue: vitest.fn(), abort: vitest.fn() })
			const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize")
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((output) => output)
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				callbacks.onLine("ready\n", mockProcess)
				return pending
			})
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "preview",
				command: "echo ready",
				terminalShellIntegrationDisabled: false,
				agentTimeout: 1000,
			})
			await vitest.advanceTimersByTimeAsync(1000)
			expect(pending.continue).toHaveBeenCalledOnce()
			await vitest.advanceTimersByTimeAsync(100)
			const [, output] = await execution
			expect(output).toContain("Here's the output so far:\nready")
			expect(finalize).not.toHaveBeenCalled()
			expect(registerCommandOutput).not.toHaveBeenCalled()
		})

		it("posts timeout status when command execution exceeds the user limit", async () => {
			vitest.useFakeTimers()
			const pendingProcess = Object.assign(new Promise<void>(() => {}), {
				continue: vitest.fn(),
				abort: vitest.fn(),
			})
			mockTerminal.runCommand.mockReturnValue(pendingProcess)

			const executionPromise = executeCommandInTerminal(mockTask, {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "sleep 10",
				terminalShellIntegrationDisabled: false,
				commandExecutionTimeout: 1_000,
			})
			await vitest.advanceTimersByTimeAsync(1_000)
			const [rejected, result] = await executionPromise

			expect(rejected).toBe(false)
			expect(result).toContain("terminated after exceeding")
			expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "commandExecutionStatus",
					text: expect.stringContaining('"status":"timeout"'),
				}),
			)
			expect(pendingProcess.abort).toHaveBeenCalled()
		})

		it("should handle completed command with exit code 0", async () => {
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command completed successfully", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "echo success",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("Exit code: 0")
			expect(result).toContain("within working directory '/test/project'")
		})

		it("should handle completed command with non-zero exit code", async () => {
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command failed", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 1 }, mockProcess)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "exit 1",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("Command execution was not successful")
			expect(result).toContain("Exit code: 1")
			expect(result).toContain("within working directory '/test/project'")
		})

		it("should handle command terminated by signal", async () => {
			mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project")
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
				setTimeout(() => {
					void callbacks.onCompleted("Command interrupted", mockProcess)
					callbacks.onShellExecutionComplete(
						{
							exitCode: undefined,
							signalName: "SIGINT",
							coreDumpPossible: false,
						},
						mockProcess,
					)
				}, 0)
				return mockProcess
			})

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "long-running-command",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify
			expect(rejected).toBe(false)
			expect(result).toContain("Process terminated by signal SIGINT")
			expect(result).toContain("within working directory '/test/project'")
		})
	})

	describe("Terminal Working Directory Updates", () => {
		it("should update working directory when terminal returns different cwd", async () => {
			// Setup: Terminal initially at project root, but getCurrentWorkingDirectory returns different path
			const initialCwd = "/test/project"
			const updatedCwd = "/test/project/src"

			mockTask.cwd = initialCwd
			mockTerminal.initialCwd = initialCwd

			// Mock Terminal instance behavior
			const mockTerminalInstance = {
				...mockTerminal,
				terminal: { show: vitest.fn() },
				getCurrentWorkingDirectory: vitest.fn().mockReturnValue(updatedCwd),
				runCommand: vitest.fn().mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					setTimeout(() => {
						void callbacks.onCompleted("Directory changed", mockProcess)
						callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					}, 0)
					return mockProcess
				}),
			}

			;(TerminalRegistry.getOrCreateTerminal as any).mockResolvedValue(mockTerminalInstance)

			const options: ExecuteCommandOptions = {
				executionId: "test-123",
				toolCallId: "test-tool-call-id",
				command: "cd src && pwd",
				terminalShellIntegrationDisabled: false,
			}

			// Execute
			const [rejected, result] = await executeCommandInTerminal(mockTask, options)

			// Verify the result uses the updated working directory
			expect(rejected).toBe(false)
			expect(result).toContain(`within working directory '${updatedCwd}'`)
			expect(result).not.toContain(`within working directory '${initialCwd}'`)

			// Verify the terminal's getCurrentWorkingDirectory was called
			expect(mockTerminalInstance.getCurrentWorkingDirectory).toHaveBeenCalled()
		})
	})
})
