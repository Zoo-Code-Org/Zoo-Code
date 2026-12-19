import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("../../../services/destructive-command-guard", () => ({
    ensureDcgInstalled: vi.fn().mockResolvedValue("/usr/local/bin/dcg"),
    runDcg: vi.fn().mockResolvedValue({ decision: "allow" }),
}));
vi.mock("../../ignore/RooIgnoreController", () => ({
    RooIgnoreController: class {
        async initialize() { }
        validateAccess() {
            return true;
        }
        dispose() { }
    },
}));
vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
    CodeIndexManagerRegistry: {
        getOrCreate: vi.fn().mockReturnValue(undefined),
    },
}));
const { mockBuildApiHandler } = vi.hoisted(() => ({
    mockBuildApiHandler: vi.fn(),
}));
vi.mock("../../../api", async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        buildApiHandler: (...args) => mockBuildApiHandler.getMockImplementation()
            ? mockBuildApiHandler(...args)
            : actual.buildApiHandler(...args),
    };
});
import { continueSubagentSession, discardSubagentWorktree, isToolAllowedInSubagent, mergeSubagentWorktree, normalizeSubagentAccess, normalizeSubagentWorkspace, runParallelSubagents, } from "../SubagentManager";
import { checkAutoApproval } from "../../auto-approval";
import { providerIdentifiers } from "@roo-code/types";
import { RunSubagentsTool } from "../../tools/RunSubagentsTool";
import { ManageSubagentWorktreeTool } from "../../tools/ManageSubagentWorktreeTool";
import { readFileTool } from "../../tools/ReadFileTool";
import { listFilesTool } from "../../tools/ListFilesTool";
describe("SubagentManager safety, isolation, and parallel runner", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("normalizes access defaults safely to read_only and worktree for write", () => {
        expect(normalizeSubagentAccess(undefined)).toBe("read_only");
        expect(normalizeSubagentAccess("unknown")).toBe("read_only");
        expect(normalizeSubagentAccess("write")).toBe("write");
        expect(normalizeSubagentWorkspace("read_only", "worktree")).toBe("inherit");
        expect(normalizeSubagentWorkspace("write", undefined)).toBe("worktree");
        expect(normalizeSubagentWorkspace("write", "inherit")).toBe("inherit");
    });
    it("enforces read_only restrictions and prevents recursive subagent spawning", () => {
        expect(isToolAllowedInSubagent("read_file", "read_only")).toBe(true);
        expect(isToolAllowedInSubagent("search_files", "read_only")).toBe(true);
        expect(isToolAllowedInSubagent("write_to_file", "read_only")).toBe(false);
        expect(isToolAllowedInSubagent("execute_command", "read_only")).toBe(false);
        expect(isToolAllowedInSubagent("run_subagents", "read_only")).toBe(false);
        expect(isToolAllowedInSubagent("new_task", "read_only")).toBe(false);
        expect(isToolAllowedInSubagent("write_to_file", "write")).toBe(true);
        expect(isToolAllowedInSubagent("execute_command", "write")).toBe(true);
        // Anti-fork-bomb: write subagents also cannot spawn subagents or new tasks
        expect(isToolAllowedInSubagent("run_subagents", "write")).toBe(false);
        expect(isToolAllowedInSubagent("new_task", "write")).toBe(false);
        expect(isToolAllowedInSubagent("browser_action", "write")).toBe(false);
    });
    it("gates runSubagents auto-approval on alwaysAllowSubtasks and alwaysAllowWrite for write agents", async () => {
        const readOnlyPayload = JSON.stringify({
            tool: "runSubagents",
            subagents: [{ id: "1", role: "Researcher", access: "read_only", workspace: "inherit" }],
        });
        const writePayload = JSON.stringify({
            tool: "runSubagents",
            subagents: [{ id: "1", role: "Author", access: "write", workspace: "worktree" }],
        });
        expect(await checkAutoApproval({
            state: { autoApprovalEnabled: true, alwaysAllowSubtasks: false },
            cwd: "/repo",
            ask: "tool",
            text: readOnlyPayload,
        })).toEqual({ decision: "ask" });
        expect(await checkAutoApproval({
            state: { autoApprovalEnabled: true, alwaysAllowSubtasks: true },
            cwd: "/repo",
            ask: "tool",
            text: readOnlyPayload,
        })).toEqual({ decision: "approve" });
        expect(await checkAutoApproval({
            state: { autoApprovalEnabled: true, alwaysAllowSubtasks: true, alwaysAllowWrite: false },
            cwd: "/repo",
            ask: "tool",
            text: writePayload,
        })).toEqual({ decision: "ask" });
        expect(await checkAutoApproval({
            state: { autoApprovalEnabled: true, alwaysAllowSubtasks: true, alwaysAllowWrite: true },
            cwd: "/repo",
            ask: "tool",
            text: writePayload,
        })).toEqual({ decision: "approve" });
    });
    it("auto-approves read-only subagents when read-only and command auto-approval are on", async () => {
        const readOnlyPayload = JSON.stringify({
            tool: "runSubagents",
            subagents: [{ id: "1", role: "Researcher", access: "read_only", workspace: "inherit" }],
        });
        const writePayload = JSON.stringify({
            tool: "runSubagents",
            subagents: [
                { id: "1", role: "Researcher", access: "read_only", workspace: "inherit" },
                { id: "2", role: "Author", access: "write", workspace: "worktree" },
            ],
        });
        expect(await checkAutoApproval({
            state: {
                autoApprovalEnabled: true,
                alwaysAllowReadOnly: true,
                alwaysAllowExecute: true,
                alwaysAllowSubtasks: false,
            },
            cwd: "/repo",
            ask: "tool",
            text: readOnlyPayload,
        })).toEqual({ decision: "approve" });
        // A mixed batch is only approved when the subtask and write permissions are also on.
        expect(await checkAutoApproval({
            state: {
                autoApprovalEnabled: true,
                alwaysAllowReadOnly: true,
                alwaysAllowExecute: true,
                alwaysAllowSubtasks: false,
                alwaysAllowWrite: true,
            },
            cwd: "/repo",
            ask: "tool",
            text: writePayload,
        })).toEqual({ decision: "ask" });
        expect(await checkAutoApproval({
            state: {
                autoApprovalEnabled: true,
                alwaysAllowSubtasks: true,
                alwaysAllowWrite: true,
                alwaysAllowReadOnly: false,
                alwaysAllowExecute: false,
            },
            cwd: "/repo",
            ask: "tool",
            text: writePayload,
        })).toEqual({ decision: "approve" });
        expect(await checkAutoApproval({
            state: {
                autoApprovalEnabled: true,
                alwaysAllowReadOnly: true,
                alwaysAllowExecute: true,
                alwaysAllowSubtasks: false,
            },
            cwd: "/repo",
            ask: "tool",
            text: JSON.stringify({
                tool: "messageSubagent",
                subagents: [{ id: "1", role: "Researcher", access: "read_only" }],
            }),
        })).toEqual({ decision: "approve" });
    });
    it("rejects exceeding MAX_PARALLEL_SUBAGENTS cleanly in RunSubagentsTool", async () => {
        const tool = new RunSubagentsTool();
        const mockTask = {
            consecutiveMistakeCount: 0,
            recordToolError: vi.fn(),
            didToolFailInCurrentTurn: false,
            say: vi.fn().mockResolvedValue(undefined),
            sayAndCreateMissingParamError: vi.fn(),
        };
        const mockCallbacks = {
            askApproval: vi.fn().mockResolvedValue(true),
            handleError: vi.fn(),
            pushToolResult: vi.fn(),
            toolCallId: "tc-1",
        };
        const tooMany = Array.from({ length: 6 }, (_, i) => ({
            role: `Worker ${i + 1}`,
            prompt: "Check code",
        }));
        await tool.execute({ tasks: tooMany }, mockTask, mockCallbacks);
        expect(mockTask.didToolFailInCurrentTurn).toBe(true);
        expect(mockCallbacks.askApproval).not.toHaveBeenCalled();
        expect(mockCallbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Maximum allowed is 5"));
    });
    it("marks subagents cancelled immediately when parent task is already aborted", async () => {
        const abortedParent = {
            taskId: "parent-1",
            cwd: "/tmp",
            abort: true,
            abandoned: false,
            registerSubagentAbortController: vi.fn((c) => c.abort()),
            unregisterSubagentAbortController: vi.fn(),
            providerRef: new WeakRef({}),
            userInputContent: vi.fn(),
        };
        const states = await runParallelSubagents({
            briefs: [{ role: "Inspector", prompt: "Inspect files" }],
            parentTask: abortedParent,
        });
        expect(states).toHaveLength(1);
        expect(states[0].status).toBe("cancelled");
    });
    it("reports clean errors for unknown subagent follow-up and invalid worktree action", async () => {
        const abortedParent = {
            taskId: "parent-missing",
            cwd: "/tmp",
            abort: true,
            abandoned: false,
        };
        await expect(continueSubagentSession({
            parentTask: abortedParent,
            subagentId: "sa-missing",
            message: "follow up",
        })).rejects.toThrow(/not found/i);
        const mergeRes = await mergeSubagentWorktree({ parentTaskId: "parent-missing", subagentId: "sa-missing" });
        expect(mergeRes.ok).toBe(false);
        expect(mergeRes.message).toMatch(/not found/i);
        const discardRes = await discardSubagentWorktree({ parentTaskId: "parent-missing", subagentId: "sa-missing" });
        expect(discardRes.ok).toBe(false);
        const wtTool = new ManageSubagentWorktreeTool();
        const mockTask = {
            consecutiveMistakeCount: 0,
            recordToolError: vi.fn(),
            didToolFailInCurrentTurn: false,
        };
        const mockCallbacks = {
            askApproval: vi.fn(),
            handleError: vi.fn(),
            pushToolResult: vi.fn(),
            toolCallId: "wt-1",
        };
        await wtTool.execute({ subagent_id: "sa-1", action: "bad" }, mockTask, mockCallbacks);
        expect(mockTask.didToolFailInCurrentTurn).toBe(true);
        expect(mockCallbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Invalid action"));
    });
    it("forwards adaptive reasoning effort and runs consecutive read-only tools concurrently", async () => {
        const callOrder = [];
        let resolveRead;
        let resolveList;
        const readGate = new Promise((resolve) => {
            resolveRead = resolve;
        });
        const listGate = new Promise((resolve) => {
            resolveList = resolve;
        });
        const readSpy = vi
            .spyOn(readFileTool, "handle")
            .mockImplementation(async (_task, _block, callbacks) => {
            callOrder.push("read:start");
            await readGate;
            callOrder.push("read:end");
            callbacks.pushToolResult("file contents");
        });
        const listSpy = vi
            .spyOn(listFilesTool, "handle")
            .mockImplementation(async (_task, _block, callbacks) => {
            callOrder.push("list:start");
            await listGate;
            callOrder.push("list:end");
            callbacks.pushToolResult("dir listing");
        });
        let secondTurnContents = [];
        const createMessageMock = vi.fn().mockImplementation(async function* (_systemPrompt, messages, _metadata) {
            if (createMessageMock.mock.calls.length === 1) {
                yield {
                    type: "tool_call",
                    id: "read-1",
                    name: "read_file",
                    arguments: JSON.stringify({ path: "README.md" }),
                };
                yield {
                    type: "tool_call",
                    id: "list-1",
                    name: "list_files",
                    arguments: JSON.stringify({ path: "." }),
                };
                return;
            }
            // Second turn receives ordered tool_results and completes
            const lastMsg = messages[messages.length - 1];
            const blocks = Array.isArray(lastMsg?.content)
                ? lastMsg.content
                : [];
            secondTurnContents = blocks.map((b) => b.content);
            yield {
                type: "tool_call",
                id: "done-1",
                name: "attempt_completion",
                arguments: JSON.stringify({ result: "Inspected README and directory." }),
            };
        });
        mockBuildApiHandler.mockReturnValue({
            getModel: () => ({
                id: "mock-model",
                info: {
                    contextWindow: 128000,
                    supportsNativeTools: true,
                    supportsReasoningEffort: ["low", "medium", "high"],
                },
            }),
            createMessage: createMessageMock,
        });
        try {
            const mockProvider = {
                getState: vi.fn().mockResolvedValue({
                    apiConfiguration: { apiProvider: providerIdentifiers.openaiNative },
                }),
                getMcpHub: vi.fn().mockReturnValue(undefined),
                context: { globalStorageUri: { fsPath: "/tmp/zoo-global" } },
            };
            const mockTask = {
                taskId: "parent-1",
                cwd: "/tmp/zoo-subagent-test",
                abort: false,
                abandoned: false,
                apiConfiguration: { apiProvider: providerIdentifiers.openaiNative },
                providerRef: new WeakRef(mockProvider),
                registerSubagentAbortController: vi.fn(),
                unregisterSubagentAbortController: vi.fn(),
                userInputContent: vi.fn(),
            };
            const runPromise = runParallelSubagents({
                briefs: [{ role: "Reader", prompt: "Inspect README.md", access: "read_only" }],
                parentTask: mockTask,
            });
            // Wait for both read_file and list_files to start concurrently before resolving either
            const earlyFinish = runPromise.then((s) => ({ kind: "finished", states: s }));
            const waitResult = await Promise.race([
                earlyFinish,
                vi
                    .waitFor(() => {
                    expect(readSpy).toHaveBeenCalledTimes(1);
                    expect(listSpy).toHaveBeenCalledTimes(1);
                })
                    .then(() => ({ kind: "started" })),
            ]);
            if (waitResult.kind === "finished") {
                throw new Error(`Subagent finished before calling tools: ${JSON.stringify(waitResult.states)}`);
            }
            expect(callOrder.slice(0, 2)).toEqual(["read:start", "list:start"]);
            // Resolve list first to ensure tool_results are still ordered as [read-1, list-1]
            resolveList();
            await Promise.resolve();
            resolveRead();
            const states = await runPromise;
            expect(states).toHaveLength(1);
            expect({ status: states[0].status, error: states[0].error }).toEqual({
                status: "completed",
                error: undefined,
            });
            expect(createMessageMock).toHaveBeenCalledTimes(2);
            expect(callOrder).toEqual(["read:start", "list:start", "list:end", "read:end"]);
            expect(secondTurnContents).toEqual(["file contents", "dir listing"]);
            expect(createMessageMock.mock.calls[0][2]).toEqual(expect.objectContaining({
                taskId: expect.stringContaining("parent-1:"),
                reasoningEffort: "low",
            }));
        }
        finally {
            resolveList();
            resolveRead();
            readSpy.mockRestore();
            listSpy.mockRestore();
            mockBuildApiHandler.mockReset();
        }
    });
});
//# sourceMappingURL=SubagentManager.spec.js.map