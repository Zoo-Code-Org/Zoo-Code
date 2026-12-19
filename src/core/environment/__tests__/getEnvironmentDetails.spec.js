// npx vitest core/environment/__tests__/getEnvironmentDetails.spec.ts
import pWaitFor from "p-wait-for";
import delay from "delay";
import { getEnvironmentDetails } from "../getEnvironmentDetails";
import { getFullModeDetails } from "../getFullModeDetails";
import { isToolAllowedForMode } from "../../tools/validateToolUse";
import { getApiMetrics } from "../../../shared/getApiMetrics";
import { listFiles } from "../../../services/glob/list-files";
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry";
import { Terminal } from "../../../integrations/terminal/Terminal";
import { arePathsEqual } from "../../../utils/path";
import { formatResponse } from "../../prompts/responses";
import { getGitStatus } from "../../../utils/git";
vi.mock("vscode", () => ({
    window: {
        tabGroups: { all: [], onDidChangeTabs: vi.fn() },
        visibleTextEditors: [],
    },
    env: {
        language: "en-US",
    },
}));
vi.mock("p-wait-for", () => ({
    default: vi.fn(),
}));
vi.mock("delay", () => ({
    default: vi.fn(),
}));
vi.mock("execa", () => ({
    execa: vi.fn(),
}));
vi.mock("../getFullModeDetails");
vi.mock("../../../shared/getApiMetrics");
vi.mock("../../../services/glob/list-files");
vi.mock("../../../integrations/terminal/TerminalRegistry");
vi.mock("../../../integrations/terminal/Terminal");
vi.mock("../../../utils/path");
vi.mock("../../../utils/git");
vi.mock("../../prompts/responses");
vi.mock("../../tools/validateToolUse");
describe("getEnvironmentDetails", () => {
    const mockCwd = "/test/path";
    const mockTaskId = "test-task-id";
    let mockCline;
    let mockProvider;
    let mockState;
    beforeEach(() => {
        vi.clearAllMocks();
        mockState = {
            terminalOutputLineLimit: 100,
            maxWorkspaceFiles: 50,
            maxOpenTabsContext: 10,
            mode: "orchestrator",
            customModes: [],
            experiments: {},
            customInstructions: "test instructions",
            language: "en",
            showRooIgnoredFiles: false,
        };
        mockProvider = {
            getState: vi.fn().mockResolvedValue(mockState),
        };
        mockCline = {
            cwd: mockCwd,
            taskId: mockTaskId,
            didEditFile: false,
            getTaskMode: vi.fn().mockResolvedValue("code"),
            fileContextTracker: {
                getAndClearRecentlyModifiedFiles: vi.fn().mockReturnValue([]),
            },
            rooIgnoreController: {
                filterPaths: vi.fn((paths) => paths.join("\n")),
                cwd: mockCwd,
                ignoreInstance: {},
                disposables: [],
                rooIgnoreContent: "",
                isPathIgnored: vi.fn(),
                getIgnoreContent: vi.fn(),
                updateIgnoreContent: vi.fn(),
                addToIgnore: vi.fn(),
                removeFromIgnore: vi.fn(),
                dispose: vi.fn(),
            },
            clineMessages: [],
            api: {
                getModel: vi.fn().mockReturnValue({ id: "test-model", info: { contextWindow: 100000 } }),
                createMessage: vi.fn(),
                countTokens: vi.fn(),
            },
            providerRef: {
                deref: vi.fn().mockReturnValue(mockProvider),
                [Symbol.toStringTag]: "WeakRef",
            },
        };
        getApiMetrics.mockReturnValue({ contextTokens: 50000, totalCost: 0.25 });
        getFullModeDetails.mockResolvedValue({
            name: "💻 Code",
            roleDefinition: "You are a code assistant",
            customInstructions: "Custom instructions",
        });
        isToolAllowedForMode.mockReturnValue(true);
        listFiles.mockResolvedValue([["file1.ts", "file2.ts"], false]);
        formatResponse.formatFilesList.mockReturnValue("file1.ts\nfile2.ts");
        arePathsEqual.mockReturnValue(false);
        Terminal.compressTerminalOutput.mockImplementation((output) => {
            return output;
        });
        TerminalRegistry.getTerminals.mockReturnValue([]);
        TerminalRegistry.getBackgroundTerminals.mockReturnValue([]);
        TerminalRegistry.isProcessHot.mockReturnValue(false);
        TerminalRegistry.getUnretrievedOutput.mockReturnValue("");
        getGitStatus.mockResolvedValue("## main");
        vi.mocked(pWaitFor).mockResolvedValue(undefined);
        vi.mocked(delay).mockResolvedValue(undefined);
    });
    it("should return basic environment details", async () => {
        const result = await getEnvironmentDetails(mockCline);
        expect(result).toContain("<environment_details>");
        expect(result).toContain("</environment_details>");
        // Visible Files and Open Tabs headers only appear when there's content
        expect(result).toContain("# Current Time");
        expect(result).not.toContain("# Git Status"); // Git status is disabled by default (maxGitStatusFiles = 0)
        expect(result).toContain("# Current Cost");
        expect(result).toContain("# Current Mode");
        expect(result).toContain("<model>test-model</model>");
        expect(mockProvider.getState).toHaveBeenCalled();
        expect(mockCline.getTaskMode).toHaveBeenCalled();
        expect(result).toContain("<slug>code</slug>");
        expect(getFullModeDetails).toHaveBeenCalledWith("code", [], undefined, {
            cwd: mockCwd,
            globalCustomInstructions: "test instructions",
            language: "en",
        });
        expect(getApiMetrics).toHaveBeenCalledWith(mockCline.clineMessages);
    });
    it("should include file details when includeFileDetails is true", async () => {
        const result = await getEnvironmentDetails(mockCline, true);
        expect(result).toContain("# Current Workspace Directory");
        expect(result).toContain("Files");
        expect(listFiles).toHaveBeenCalledWith(mockCwd, true, 50);
        expect(formatResponse.formatFilesList).toHaveBeenCalledWith(mockCwd, ["file1.ts", "file2.ts"], false, mockCline.rooIgnoreController, false);
    });
    it("should not include file details when includeFileDetails is false", async () => {
        await getEnvironmentDetails(mockCline, false);
        expect(listFiles).not.toHaveBeenCalled();
        expect(formatResponse.formatFilesList).not.toHaveBeenCalled();
    });
    it("should handle desktop directory specially", async () => {
        ;
        arePathsEqual.mockReturnValue(true);
        const result = await getEnvironmentDetails(mockCline, true);
        expect(result).toContain("Desktop files not shown automatically");
        expect(listFiles).not.toHaveBeenCalled();
    });
    it("should skip file listing when maxWorkspaceFiles is 0", async () => {
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            maxWorkspaceFiles: 0,
        });
        const result = await getEnvironmentDetails(mockCline, true);
        expect(listFiles).not.toHaveBeenCalled();
        expect(result).toContain("Workspace files context disabled");
        expect(formatResponse.formatFilesList).not.toHaveBeenCalled();
    });
    it("should include recently modified files if any", async () => {
        ;
        mockCline.fileContextTracker.getAndClearRecentlyModifiedFiles.mockReturnValue([
            "modified1.ts",
            "modified2.ts",
        ]);
        const result = await getEnvironmentDetails(mockCline);
        expect(result).toContain("# Recently Modified Files");
        expect(result).toContain("modified1.ts");
        expect(result).toContain("modified2.ts");
    });
    it("should include active terminal information", async () => {
        const mockActiveTerminal = {
            id: "terminal-1",
            getLastCommand: vi.fn().mockReturnValue("npm test"),
            getProcessesWithOutput: vi.fn().mockReturnValue([]),
            getCurrentWorkingDirectory: vi.fn().mockReturnValue("/test/path/src"),
        };
        TerminalRegistry.getTerminals.mockReturnValue([mockActiveTerminal]);
        TerminalRegistry.getUnretrievedOutput.mockReturnValue("Test output");
        const result = await getEnvironmentDetails(mockCline);
        expect(result).toContain("# Actively Running Terminals");
        expect(result).toContain("## Terminal terminal-1 (Active)");
        expect(result).toContain("### Working Directory: `/test/path/src`");
        expect(result).toContain("### Original command: `npm test`");
        expect(result).toContain("Test output");
        mockCline.didEditFile = true;
        await getEnvironmentDetails(mockCline);
        expect(vi.mocked(delay)).toHaveBeenCalledWith(300);
        expect(vi.mocked(pWaitFor)).toHaveBeenCalled();
    });
    it("should include inactive terminals with output", async () => {
        const mockProcess = {
            command: "npm build",
            getUnretrievedOutput: vi.fn().mockReturnValue("Build output"),
        };
        const mockInactiveTerminal = {
            id: "terminal-2",
            getLastCommand: vi.fn().mockReturnValue("npm build"),
            getProcessesWithOutput: vi.fn().mockReturnValue([mockProcess]),
            cleanCompletedProcessQueue: vi.fn(),
            getCurrentWorkingDirectory: vi.fn().mockReturnValue("/test/path/build"),
        };
        TerminalRegistry.getTerminals.mockImplementation((active) => {
            return active ? [] : [mockInactiveTerminal];
        });
        const result = await getEnvironmentDetails(mockCline);
        expect(result).toContain("# Inactive Terminals with Completed Process Output");
        expect(result).toContain("## Terminal terminal-2 (Inactive)");
        expect(result).toContain("### Working Directory: `/test/path/build`");
        expect(result).toContain("Command: `npm build`");
        expect(result).toContain("Build output");
        expect(mockInactiveTerminal.cleanCompletedProcessQueue).toHaveBeenCalled();
    });
    it("should include working directory for terminals", async () => {
        const mockActiveTerminal = {
            id: "terminal-1",
            getLastCommand: vi.fn().mockReturnValue("cd /some/path && npm start"),
            getProcessesWithOutput: vi.fn().mockReturnValue([]),
            getCurrentWorkingDirectory: vi.fn().mockReturnValue("/some/path"),
        };
        const mockProcess = {
            command: "npm test",
            getUnretrievedOutput: vi.fn().mockReturnValue("Test completed"),
        };
        const mockInactiveTerminal = {
            id: "terminal-2",
            getLastCommand: vi.fn().mockReturnValue("npm test"),
            getProcessesWithOutput: vi.fn().mockReturnValue([mockProcess]),
            cleanCompletedProcessQueue: vi.fn(),
            getCurrentWorkingDirectory: vi.fn().mockReturnValue("/another/path"),
        };
        TerminalRegistry.getTerminals.mockImplementation((active) => {
            return active ? [mockActiveTerminal] : [mockInactiveTerminal];
        });
        TerminalRegistry.getUnretrievedOutput.mockReturnValue("Server started");
        const result = await getEnvironmentDetails(mockCline);
        // Check active terminal working directory
        expect(result).toContain("## Terminal terminal-1 (Active)");
        expect(result).toContain("### Working Directory: `/some/path`");
        expect(result).toContain("### Original command: `cd /some/path && npm start`");
        // Check inactive terminal working directory
        expect(result).toContain("## Terminal terminal-2 (Inactive)");
        expect(result).toContain("### Working Directory: `/another/path`");
        // Verify the methods were called
        expect(mockActiveTerminal.getCurrentWorkingDirectory).toHaveBeenCalled();
        expect(mockInactiveTerminal.getCurrentWorkingDirectory).toHaveBeenCalled();
    });
    it("should handle missing provider or state", async () => {
        // Mock provider to return null.
        mockCline.providerRef.deref = vi.fn().mockReturnValue(null);
        const result = await getEnvironmentDetails(mockCline);
        // Verify the function still returns a result.
        expect(result).toContain("<environment_details>");
        expect(result).toContain("</environment_details>");
        // Mock provider to return null state.
        mockCline.providerRef.deref = vi.fn().mockReturnValue({
            getState: vi.fn().mockResolvedValue(null),
        });
        const result2 = await getEnvironmentDetails(mockCline);
        // Verify the function still returns a result.
        expect(result2).toContain("<environment_details>");
        expect(result2).toContain("</environment_details>");
    });
    it("should handle errors gracefully", async () => {
        vi.mocked(pWaitFor).mockRejectedValue(new Error("Test error"));
        const mockErrorTerminal = {
            id: "terminal-1",
            getLastCommand: vi.fn().mockReturnValue("npm test"),
            getProcessesWithOutput: vi.fn().mockReturnValue([]),
            getCurrentWorkingDirectory: vi.fn().mockReturnValue("/test/path"),
        };
        TerminalRegistry.getTerminals.mockReturnValue([mockErrorTerminal]);
        TerminalRegistry.getBackgroundTerminals.mockReturnValue([]);
        mockCline.fileContextTracker.getAndClearRecentlyModifiedFiles.mockReturnValue([]);
        await expect(getEnvironmentDetails(mockCline)).resolves.not.toThrow();
    });
    it("should include REMINDERS section when todoListEnabled is true", async () => {
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            apiConfiguration: { todoListEnabled: true },
        });
        const cline = { ...mockCline, todoList: [{ content: "test", status: "pending" }] };
        const result = await getEnvironmentDetails(cline);
        expect(result).toContain("REMINDERS");
    });
    it("should NOT include REMINDERS section when todoListEnabled is false", async () => {
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            apiConfiguration: { todoListEnabled: false },
        });
        const cline = { ...mockCline, todoList: [{ content: "test", status: "pending" }] };
        const result = await getEnvironmentDetails(cline);
        expect(result).not.toContain("REMINDERS");
    });
    it("should include REMINDERS section when todoListEnabled is undefined", async () => {
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            apiConfiguration: {},
        });
        const cline = { ...mockCline, todoList: [{ content: "test", status: "pending" }] };
        const result = await getEnvironmentDetails(cline);
        expect(result).toContain("REMINDERS");
    });
    it("should include git status when maxGitStatusFiles > 0", async () => {
        ;
        getGitStatus.mockResolvedValue("## main\nM  file1.ts");
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            maxGitStatusFiles: 10,
        });
        const result = await getEnvironmentDetails(mockCline);
        expect(result).toContain("# Git Status");
        expect(result).toContain("## main");
        expect(getGitStatus).toHaveBeenCalledWith(mockCwd, 10);
    });
    it("should NOT include git status when maxGitStatusFiles is 0", async () => {
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            maxGitStatusFiles: 0,
        });
        const result = await getEnvironmentDetails(mockCline);
        expect(result).not.toContain("# Git Status");
        expect(getGitStatus).not.toHaveBeenCalled();
    });
    it("should NOT include git status when maxGitStatusFiles is undefined (defaults to 0)", async () => {
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            maxGitStatusFiles: undefined,
        });
        const result = await getEnvironmentDetails(mockCline);
        expect(result).not.toContain("# Git Status");
        expect(getGitStatus).not.toHaveBeenCalled();
    });
    it("should handle git status returning null gracefully when enabled", async () => {
        ;
        getGitStatus.mockResolvedValue(null);
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            maxGitStatusFiles: 10,
        });
        const result = await getEnvironmentDetails(mockCline);
        expect(result).not.toContain("# Git Status");
        expect(getGitStatus).toHaveBeenCalledWith(mockCwd, 10);
    });
    it("should pass maxFiles parameter to getGitStatus", async () => {
        ;
        getGitStatus.mockResolvedValue("## main");
        mockProvider.getState.mockResolvedValue({
            ...mockState,
            maxGitStatusFiles: 5,
        });
        await getEnvironmentDetails(mockCline);
        expect(getGitStatus).toHaveBeenCalledWith(mockCwd, 5);
    });
    // Regression test for https://github.com/Zoo-Code-Org/Zoo-Code/issues/1024
    // When ripgrep cannot be found (e.g. @vscode/ripgrep >=1.18 platform layout on
    // Windows), listFiles throws "Could not find ripgrep binary". getEnvironmentDetails
    // must not propagate this — the task should proceed to the API call, not hang at 0%.
    it("should degrade gracefully when listFiles rejects with an Error", async () => {
        ;
        listFiles.mockRejectedValue(new Error("Could not find ripgrep binary"));
        const result = await getEnvironmentDetails(mockCline, true);
        expect(result).toContain("File listing unavailable: Could not find ripgrep binary");
    });
    it("should degrade gracefully when listFiles rejects with a non-Error value", async () => {
        ;
        listFiles.mockRejectedValue("unexpected string rejection");
        const result = await getEnvironmentDetails(mockCline, true);
        expect(result).toContain("File listing unavailable: unexpected string rejection");
    });
    // Regression for issue #1623.
    // Before the fix, the Current Mode block read the shared provider mode.
    // A child delegated to "architect" mode would report "orchestrator" instead.
    it("uses the task-local mode in the Current Mode block, not the provider mode", async () => {
        // Provider mode stays "code"; task was delegated to "architect".
        mockState.mode = "code";
        mockCline.getTaskMode.mockResolvedValue("architect");
        getFullModeDetails.mockResolvedValue({
            name: "🏗️ Architect",
            roleDefinition: "You design software.",
            customInstructions: "",
        });
        const result = await getEnvironmentDetails(mockCline);
        expect(result).toContain("<slug>architect</slug>");
        expect(result).not.toContain("<slug>code</slug>");
        expect(getFullModeDetails).toHaveBeenCalledWith("architect", [], undefined, expect.objectContaining({ cwd: mockCwd }));
    });
});
//# sourceMappingURL=getEnvironmentDetails.spec.js.map