//
// Tests the ExecuteCommand tool itself vs calling the tool where the tool is mocked.
//
import * as path from "path"
import os from "node:os"
import * as fs from "fs/promises"
import type { Stats } from "fs"
import { TERMINAL_PREVIEW_BYTES } from "@roo-code/types"

import { getTaskDirectoryPath } from "../../../utils/storage"
import { ExecuteCommandOptions } from "../ExecuteCommandTool"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { ExecaTerminal } from "../../../integrations/terminal/ExecaTerminal"
import type { RooTerminalCallbacks } from "../../../integrations/terminal/types"
import { OutputInterceptor } from "../../../integrations/terminal/OutputInterceptor"
import { registerCommandOutput } from "../../task-persistence/commandOutputArtifacts"

vitest.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vitest.fn().mockResolvedValue("/storage/tasks/test-task"),
}))
vitest.mock("../../task-persistence/commandOutputArtifacts", () => ({
	registerCommandOutput: vitest.fn(),
}))
const filesystemMocks = vitest.hoisted(() => ({
	access: vitest.fn(),
	stat: vitest.fn(),
	rename: vitest.fn().mockResolvedValue(undefined),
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
		it("advertises the short reference only after output finalization and registration", async () => {
			mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
			vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
				preview: "preview",
				totalBytes: 20_000,
				truncated: true,
				artifactPath: path.join("/storage/tasks/test-task/command-output", ".cmd-123.tmp"),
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
			const statuses = mockProvider.postMessageToWebview.mock.calls
				.map(([message]: [{ type: string; text: string }]) => message)
				.filter((message: { type: string }) => message.type === "commandExecutionStatus")
				.map((message: { text: string }) => JSON.parse(message.text))
			expect(statuses.slice(-2)).toEqual([
				{ executionId: "123", status: "output", output: "final line" },
				{ executionId: "123", status: "exited", exitCode: 0 },
			])
			expect(mockTask.say).toHaveBeenCalledWith(
				"command_output",
				"final line",
				undefined,
				false,
				undefined,
				undefined,
				{
					isNonInteractive: true,
				},
			)
			finishRegistration("output-7")
			const [, result] = await execution
			expect(result).toContain("Artifact ID: output-7")
			expect(result).not.toContain("cmd-123.txt")
		})
		it("returns control at the timeout while terminal completion has not started", async () => {
			vitest.useFakeTimers()
			mockTask.supersedePendingAsk = vitest.fn()
			const background = vitest.fn()
			mockTerminal.runCommand.mockReturnValue(
				Object.assign(new Promise<void>(() => {}), { continue: background }),
			)
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "still-running",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
				agentTimeout: 10,
			})
			await vitest.advanceTimersByTimeAsync(100)
			await expect(execution).resolves.toEqual([false, expect.stringContaining("still running")])
			expect(background).toHaveBeenCalledOnce()
			expect(registerCommandOutput).not.toHaveBeenCalled()
		})

		it.each([false, true])(
			"bounds background output even if storage is unavailable (exited: %s)",
			async (exited) => {
				vitest.useFakeTimers()
				mockProvider.getState.mockResolvedValue({ terminalOutputPreviewSize: "small" })
				mockTask.supersedePendingAsk = vitest.fn()
				vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((text) => text)
				const output = "beginning\n" + "\u{1F600}".repeat(20_000) + "\nending\n"
				mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					callbacks.onLine(output, mockProcess)
					return Object.assign(new Promise<void>(() => {}), {
						continue: () => {
							if (exited) callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
						},
					})
				})
				const execution = executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "bounded-background",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
					agentTimeout: 10,
				})
				await vitest.advanceTimersByTimeAsync(100)
				const [, result] = await execution
				if (typeof result !== "string") throw new Error("Expected a text tool result")
				expect(result).toContain(exited ? "still collecting its terminal output" : "still running")
				expect(result).toContain("beginning")
				expect(result).toContain("ending")
				expect(result).toContain("bytes omitted")
				expect(result).not.toContain("\uFFFD")
				expect(Buffer.byteLength(result, "utf8")).toBeLessThan(TERMINAL_PREVIEW_BYTES.small + 500)
				expect(registerCommandOutput).not.toHaveBeenCalled()
			},
		)

		it("awaits artifact registration when the command exits after moving to the background", async () => {
			const filesystem = await vitest.importActual<typeof import("node:fs/promises")>("node:fs/promises")
			const directory = await filesystem.mkdtemp(path.join(os.tmpdir(), "zoo-command-background-"))
			vitest.useFakeTimers()
			vitest.mocked(getTaskDirectoryPath).mockResolvedValueOnce(directory)
			mockProvider.context = { globalStorageUri: { fsPath: directory } }
			mockTask.supersedePendingAsk = vitest.fn()
			const finalize = vitest.spyOn(OutputInterceptor.prototype, "finalize")
			vitest.mocked(Terminal.compressTerminalOutput).mockImplementation((text) => text)
			const tail = "background tail\n".repeat(20_000)
			let publish!: (id: string) => void
			const registration = new Promise<string>((resolve) => {
				publish = resolve
			})
			let stagedFile: string | undefined
			vitest.mocked(registerCommandOutput).mockImplementationOnce((_dir, source) => {
				stagedFile = "file" in source ? source.file : undefined
				return registration
			})
			mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) =>
				Object.assign(new Promise<void>(() => {}), {
					continue: () => {
						setTimeout(() => {
							callbacks.onBackgroundOutput?.(tail)
							callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
							void callbacks.onCompleted("preview", mockProcess)
						}, 1)
					},
				}),
			)
			let returned = false
			const execution = executeCommandInTerminal(mockTask, {
				executionId: "123",
				toolCallId: "background-publication",
				command: "echo test",
				terminalShellIntegrationDisabled: false,
				agentTimeout: 10,
			}).then((result) => {
				returned = true
				return result
			})
			try {
				await vitest.advanceTimersByTimeAsync(100)
				await vitest.waitFor(() => expect(registerCommandOutput).toHaveBeenCalledOnce())
				expect(finalize).toHaveBeenCalledOnce()
				expect(returned).toBe(false)
				expect(await filesystem.readFile(stagedFile!, "utf8")).toBe(tail)
				publish("output-7")
				await expect(execution).resolves.toEqual([false, expect.stringContaining("Artifact ID: output-7")])
			} finally {
				publish("output-7")
				await filesystem.rm(directory, { recursive: true, force: true })
			}
		})

		it.each([true, false])(
			"handles legacy publication success=%s when short registration fails",
			async (legacyPublished) => {
				mockProvider.context = { globalStorageUri: { fsPath: "/storage" } }
				vitest.spyOn(OutputInterceptor.prototype, "finalize").mockResolvedValue({
					preview: "preview",
					totalBytes: 20_000,
					truncated: true,
					artifactPath: path.join("/storage/tasks/test-task/command-output", ".cmd-123.tmp"),
				})
				vitest.mocked(registerCommandOutput).mockRejectedValueOnce(new Error("registration unavailable"))
				if (!legacyPublished) vitest.mocked(fs.rename).mockRejectedValueOnce(new Error("rename unavailable"))
				mockTerminal.runCommand.mockImplementation((_command: string, callbacks: RooTerminalCallbacks) => {
					void callbacks.onCompleted("preview", mockProcess)
					callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess)
					return mockProcess
				})
				const [, result] = await executeCommandInTerminal(mockTask, {
					executionId: "123",
					toolCallId: "fallback-output",
					command: "echo test",
					terminalShellIntegrationDisabled: false,
				})
				expect(fs.rename).toHaveBeenCalledWith(
					path.join("/storage/tasks/test-task/command-output", ".cmd-123.tmp"),
					path.join("/storage/tasks/test-task/command-output", "cmd-123.txt"),
				)
				if (legacyPublished) {
					expect(result).toContain("Artifact ID: cmd-123.txt")
				} else {
					expect(result).toContain("could not be published as a readable artifact")
					expect(result).not.toContain("Artifact ID:")
				}
				expect(result).not.toContain("Artifact ID: output-")
			},
		)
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
