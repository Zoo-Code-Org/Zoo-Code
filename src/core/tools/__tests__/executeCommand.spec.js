//
// Tests the ExecuteCommand tool itself vs calling the tool where the tool is mocked.
//
import * as path from "path";
import * as fs from "fs/promises";
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry";
import { Terminal } from "../../../integrations/terminal/Terminal";
import { ExecaTerminal } from "../../../integrations/terminal/ExecaTerminal";
const filesystemMocks = vitest.hoisted(() => ({
    access: vitest.fn(),
    stat: vitest.fn(),
}));
// ExecuteCommandTool uses the default import; this suite configures named imports.
vitest.mock("fs/promises", () => ({ ...filesystemMocks, default: filesystemMocks }));
// Mock TerminalRegistry to control terminal creation
vitest.mock("../../../integrations/terminal/TerminalRegistry");
// Mock Terminal and ExecaTerminal classes
vitest.mock("../../../integrations/terminal/Terminal");
vitest.mock("../../../integrations/terminal/ExecaTerminal");
// Import the actual executeCommand function (not mocked)
import { executeCommandInTerminal } from "../ExecuteCommandTool";
// Tests for the executeCommand function
describe("executeCommand", () => {
    let mockTask;
    let mockTerminal;
    let mockProcess;
    let mockProvider;
    beforeEach(() => {
        vitest.clearAllMocks();
        // Mock filesystem checks to simulate an accessible directory.
        vitest.mocked(fs.access).mockResolvedValue(undefined);
        vitest.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true });
        // Create mock provider
        mockProvider = {
            postMessageToWebview: vitest.fn().mockResolvedValue(undefined),
            getState: vitest.fn().mockResolvedValue({
                terminalShellIntegrationDisabled: false,
            }),
        };
        // Create mock task
        mockTask = {
            cwd: "/test/project",
            taskId: "test-task-123",
            providerRef: {
                deref: vitest.fn().mockResolvedValue(mockProvider),
            },
            say: vitest.fn().mockResolvedValue(undefined),
            terminalProcesses: new Map(),
        };
        // Create mock process that resolves immediately
        mockProcess = Promise.resolve();
        mockProcess.continue = vitest.fn();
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
        };
        TerminalRegistry.getOrCreateTerminal.mockResolvedValue(mockTerminal);
        vitest.mocked(Terminal.isActiveShellCmdExe).mockReturnValue(false);
    });
    afterEach(() => {
        vitest.useRealTimers();
        vitest.restoreAllMocks();
    });
    describe("repeated failure feedback", () => {
        const failed = { exitCode: 1, output: "Missing input" };
        const other = { exitCode: 1, output: "Invalid input" };
        const passed = { exitCode: 0, output: "Error count: 0" };
        const silent = { exitCode: 1, output: "" };
        it.each([
            { label: "changed commands with the same failure", runs: [failed, failed, failed, failed], hints: [3] },
            { label: "successful batch", runs: [passed, passed, passed], hints: [] },
            { label: "new evidence", runs: [failed, failed, other, failed], hints: [] },
            { label: "new exit status", runs: [failed, failed, { ...failed, exitCode: 2 }], hints: [] },
            { label: "recovery", runs: [failed, failed, passed, failed, failed, failed], hints: [6] },
            { label: "unknown status", runs: [failed, failed, { ...failed, exitCode: undefined }, failed], hints: [] },
            { label: "no diagnostic", runs: [silent, silent, silent], hints: [] },
        ])("$label", async ({ runs, hints }) => {
            const observed = [];
            for (const [index, { exitCode, output }] of runs.entries()) {
                mockTerminal.runCommand.mockImplementationOnce((_command, callbacks) => {
                    callbacks.onShellExecutionComplete({ exitCode }, mockProcess);
                    void callbacks.onCompleted(output, mockProcess);
                    return mockProcess;
                });
                const [rejected, result] = await executeCommandInTerminal(mockTask, {
                    executionId: `run-${index}`,
                    toolCallId: `call-${index}`,
                    command: `build --variant ${index}`,
                });
                expect(rejected).toBe(false);
                if (String(result).includes("last three commands")) {
                    observed.push(index + 1);
                }
            }
            expect(observed).toEqual(hints);
            expect(mockTerminal.runCommand).toHaveBeenCalledTimes(runs.length);
        });
    });
    describe("Working Directory Behavior", () => {
        it("should use terminal.getCurrentWorkingDirectory() in the output message for completed commands", async () => {
            // Setup: Mock terminal to return a different current working directory
            const initialCwd = "/test/project";
            const currentCwd = "/test/project/subdirectory";
            mockTask.cwd = initialCwd;
            mockTerminal.initialCwd = initialCwd;
            mockTerminal.getCurrentWorkingDirectory.mockReturnValue(currentCwd);
            // Mock the terminal process to complete successfully
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                // Simulate command completion
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(mockTerminal.getCurrentWorkingDirectory).toHaveBeenCalled();
            expect(result).toContain(`within working directory '${currentCwd}'`);
            expect(result).not.toContain(`within working directory '${initialCwd}'`);
        });
        it("should use terminal.getCurrentWorkingDirectory() for VSCode Terminal with shell integration", async () => {
            // Setup: Mock VSCode Terminal instance
            const vscodeTerminal = new Terminal(1, undefined, "/test/project");
            const mockVSCodeTerminal = vscodeTerminal;
            // Mock shell integration providing different cwd
            mockVSCodeTerminal.terminal = {
                show: vitest.fn(),
                shellIntegration: {
                    cwd: { fsPath: "/test/project/changed-dir" },
                },
            };
            mockVSCodeTerminal.getCurrentWorkingDirectory = vitest.fn().mockReturnValue("/test/project/changed-dir");
            mockVSCodeTerminal.runCommand = vitest
                .fn()
                .mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            TerminalRegistry.getOrCreateTerminal.mockResolvedValue(mockVSCodeTerminal);
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(result).toContain("within working directory '/test/project/changed-dir'");
        });
        it("should use terminal.getCurrentWorkingDirectory() for ExecaTerminal (always returns initialCwd)", async () => {
            // Setup: Mock ExecaTerminal instance
            const execaTerminal = new ExecaTerminal(1, "/test/project");
            const mockExecaTerminal = execaTerminal;
            // ExecaTerminal always returns initialCwd
            mockExecaTerminal.getCurrentWorkingDirectory = vitest.fn().mockReturnValue("/test/project");
            mockExecaTerminal.runCommand = vitest
                .fn()
                .mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            TerminalRegistry.getOrCreateTerminal.mockResolvedValue(mockExecaTerminal);
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                terminalShellIntegrationDisabled: true, // Forces ExecaTerminal
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(mockExecaTerminal.getCurrentWorkingDirectory).toHaveBeenCalled();
            expect(result).toContain("within working directory '/test/project'");
        });
    });
    describe("Custom Working Directory", () => {
        it("should handle absolute custom cwd and use terminal.getCurrentWorkingDirectory() in output", async () => {
            const customCwd = "/custom/absolute/path";
            mockTerminal.getCurrentWorkingDirectory.mockReturnValue(customCwd);
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                customCwd,
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(customCwd, mockTask.taskId, "vscode");
            expect(result).toContain(`within working directory '${customCwd}'`);
        });
        it("should handle relative custom cwd and use terminal.getCurrentWorkingDirectory() in output", async () => {
            const relativeCwd = "subdirectory";
            const resolvedCwd = path.resolve(mockTask.cwd, relativeCwd);
            mockTerminal.getCurrentWorkingDirectory.mockReturnValue(resolvedCwd);
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                customCwd: relativeCwd,
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(resolvedCwd, mockTask.taskId, "vscode");
            expect(result).toContain(`within working directory '${resolvedCwd.toPosix()}'`);
        });
        it("should return error when custom working directory does not exist", async () => {
            const nonExistentCwd = "/non/existent/path";
            // Mock fs.access to throw error for non-existent directory
            vitest
                .mocked(fs.access)
                .mockRejectedValue(Object.assign(new Error("Directory does not exist"), { code: "ENOENT" }));
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                customCwd: nonExistentCwd,
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(result).toBe(`Working directory '${nonExistentCwd}' does not exist.`);
            expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled();
        });
        it("should return error when custom working directory is an existing file", async () => {
            const filePath = "/existing/file.txt";
            vitest.mocked(fs.stat).mockResolvedValueOnce({ isDirectory: () => false });
            const [rejected, result] = await executeCommandInTerminal(mockTask, {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                customCwd: filePath,
                terminalShellIntegrationDisabled: false,
            });
            expect(rejected).toBe(false);
            expect(result).toBe(`Working directory '${filePath}' is not a directory.`);
            expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled();
        });
        it("reports a non-directory ancestor instead of a missing working directory", async () => {
            vitest
                .mocked(fs.stat)
                .mockRejectedValueOnce(Object.assign(new Error("Not a directory"), { code: "ENOTDIR" }));
            const result = await executeCommandInTerminal(mockTask, {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                customCwd: "/existing/file.txt/child",
            });
            expect(result).toEqual([false, "Working directory '/existing/file.txt/child' is not a directory."]);
            expect(TerminalRegistry.getOrCreateTerminal).not.toHaveBeenCalled();
        });
    });
    describe("Terminal Provider Selection", () => {
        it("posts fallback status when cmd.exe requires the Execa provider", async () => {
            vitest.spyOn(Terminal, "isActiveShellCmdExe").mockReturnValue(true);
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            await executeCommandInTerminal(mockTask, {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                terminalShellIntegrationDisabled: false,
            });
            expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(expect.objectContaining({
                type: "commandExecutionStatus",
                text: expect.stringContaining('"status":"fallback"'),
            }));
        });
        it("should use vscode provider when shell integration is enabled", async () => {
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(mockTask.cwd, mockTask.taskId, "vscode");
        });
        it("should use execa provider when shell integration is disabled", async () => {
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command output", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo test",
                terminalShellIntegrationDisabled: true,
            };
            // Execute
            await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(TerminalRegistry.getOrCreateTerminal).toHaveBeenCalledWith(mockTask.cwd, mockTask.taskId, "execa");
        });
    });
    describe("Command Execution States", () => {
        it("keeps a separate terminal process per tool call id and aborts only the timed-out one", async () => {
            vitest.useFakeTimers();
            const makePendingProcess = () => Object.assign(new Promise(() => { }), { continue: vitest.fn(), abort: vitest.fn() });
            const processA = makePendingProcess();
            const processB = makePendingProcess();
            mockTerminal.runCommand.mockReturnValueOnce(processA).mockReturnValueOnce(processB);
            const executionA = executeCommandInTerminal(mockTask, {
                executionId: "exec-a",
                toolCallId: "call-a",
                command: "sleep 10",
                terminalShellIntegrationDisabled: false,
                commandExecutionTimeout: 1_000,
            });
            await vitest.advanceTimersByTimeAsync(0);
            const executionB = executeCommandInTerminal(mockTask, {
                executionId: "exec-b",
                toolCallId: "call-b",
                command: "sleep 20",
                terminalShellIntegrationDisabled: false,
                commandExecutionTimeout: 5_000,
            });
            await vitest.advanceTimersByTimeAsync(0);
            expect(mockTask.terminalProcesses.get("call-a")).toBe(processA);
            expect(mockTask.terminalProcesses.get("call-b")).toBe(processB);
            await vitest.advanceTimersByTimeAsync(1_000);
            await executionA;
            expect(processA.abort).toHaveBeenCalled();
            expect(processB.abort).not.toHaveBeenCalled();
            expect(mockTask.terminalProcesses.has("call-a")).toBe(false);
            expect(mockTask.terminalProcesses.get("call-b")).toBe(processB);
            await vitest.advanceTimersByTimeAsync(4_000);
            await executionB;
            expect(mockTask.terminalProcesses.size).toBe(0);
        });
        it("posts timeout status when command execution exceeds the user limit", async () => {
            vitest.useFakeTimers();
            const pendingProcess = Object.assign(new Promise(() => { }), {
                continue: vitest.fn(),
                abort: vitest.fn(),
            });
            mockTerminal.runCommand.mockReturnValue(pendingProcess);
            const executionPromise = executeCommandInTerminal(mockTask, {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "sleep 10",
                terminalShellIntegrationDisabled: false,
                commandExecutionTimeout: 1_000,
            });
            await vitest.advanceTimersByTimeAsync(1_000);
            const [rejected, result] = await executionPromise;
            expect(rejected).toBe(false);
            expect(result).toContain("terminated after exceeding");
            expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(expect.objectContaining({
                type: "commandExecutionStatus",
                text: expect.stringContaining('"status":"timeout"'),
            }));
            expect(pendingProcess.abort).toHaveBeenCalled();
        });
        it("should handle completed command with exit code 0", async () => {
            mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project");
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command completed successfully", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "echo success",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(result).toContain("Exit code: 0");
            expect(result).toContain("within working directory '/test/project'");
        });
        it("should handle completed command with non-zero exit code", async () => {
            mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project");
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command failed", mockProcess);
                    callbacks.onShellExecutionComplete({ exitCode: 1 }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "exit 1",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(result).toContain("Command execution was not successful");
            expect(result).toContain("Exit code: 1");
            expect(result).toContain("within working directory '/test/project'");
        });
        it("should handle command terminated by signal", async () => {
            mockTerminal.getCurrentWorkingDirectory.mockReturnValue("/test/project");
            mockTerminal.runCommand.mockImplementation((_command, callbacks) => {
                setTimeout(() => {
                    void callbacks.onCompleted("Command interrupted", mockProcess);
                    callbacks.onShellExecutionComplete({
                        exitCode: undefined,
                        signalName: "SIGINT",
                        coreDumpPossible: false,
                    }, mockProcess);
                }, 0);
                return mockProcess;
            });
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "long-running-command",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify
            expect(rejected).toBe(false);
            expect(result).toContain("Process terminated by signal SIGINT");
            expect(result).toContain("within working directory '/test/project'");
        });
    });
    describe("Terminal Working Directory Updates", () => {
        it("should update working directory when terminal returns different cwd", async () => {
            // Setup: Terminal initially at project root, but getCurrentWorkingDirectory returns different path
            const initialCwd = "/test/project";
            const updatedCwd = "/test/project/src";
            mockTask.cwd = initialCwd;
            mockTerminal.initialCwd = initialCwd;
            // Mock Terminal instance behavior
            const mockTerminalInstance = {
                ...mockTerminal,
                terminal: { show: vitest.fn() },
                getCurrentWorkingDirectory: vitest.fn().mockReturnValue(updatedCwd),
                runCommand: vitest.fn().mockImplementation((_command, callbacks) => {
                    setTimeout(() => {
                        void callbacks.onCompleted("Directory changed", mockProcess);
                        callbacks.onShellExecutionComplete({ exitCode: 0 }, mockProcess);
                    }, 0);
                    return mockProcess;
                }),
            };
            TerminalRegistry.getOrCreateTerminal.mockResolvedValue(mockTerminalInstance);
            const options = {
                executionId: "test-123",
                toolCallId: "test-tool-call-id",
                command: "cd src && pwd",
                terminalShellIntegrationDisabled: false,
            };
            // Execute
            const [rejected, result] = await executeCommandInTerminal(mockTask, options);
            // Verify the result uses the updated working directory
            expect(rejected).toBe(false);
            expect(result).toContain(`within working directory '${updatedCwd}'`);
            expect(result).not.toContain(`within working directory '${initialCwd}'`);
            // Verify the terminal's getCurrentWorkingDirectory was called
            expect(mockTerminalInstance.getCurrentWorkingDirectory).toHaveBeenCalled();
        });
    });
});
//# sourceMappingURL=executeCommand.spec.js.map