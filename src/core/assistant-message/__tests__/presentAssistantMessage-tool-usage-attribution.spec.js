// npx vitest src/core/assistant-message/__tests__/presentAssistantMessage-tool-usage-attribution.spec.ts
import { buildMcpToolName } from "../../../utils/mcp-name";
import { NativeToolCallParser } from "../NativeToolCallParser";
import { DispatchState } from "../../task/dispatchState";
import { TelemetryEventName } from "@roo-code/types";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { presentAssistantMessage } from "../presentAssistantMessage";
import { validateToolUse } from "../../tools/validateToolUse";
import { getModeBySlug } from "../../../shared/modes";
import { useMcpToolTool } from "../../tools/UseMcpToolTool";
import { mcpLoadTool } from "../../tools/McpLoadTool";
vi.mock("../../task/Task");
vi.mock("../../../shared/modes", async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        getModeBySlug: vi.fn(actual.getModeBySlug),
    };
});
// isValidToolName is left as the real implementation (only validateToolUse is
// mocked): it has its own independent mcp_ prefix carve-out, and a hand-rolled
// mock allowlist here would mask a regression in toTelemetryToolName's
// ordering relative to isValidToolName.
vi.mock("../../tools/validateToolUse", async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        validateToolUse: vi.fn(),
    };
});
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureConsecutiveMistakeError: vi.fn(),
            captureEvent: vi.fn(),
        },
    },
}));
import { TelemetryService } from "@roo-code/telemetry";
// The snapshot the presenter consumes; the getState doubles below deliberately
// disagree with it so any surviving live-read re-entry is caught by assertions.
const baseSnapshot = {
    disabledTools: [],
    customModes: [],
};
describe("presentAssistantMessage - tool usage attribution", () => {
    let mockTask;
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(validateToolUse).mockImplementation(() => undefined);
        mockTask = {
            taskId: "test-task-id",
            instanceId: "test-instance",
            abort: false,
            dispatchState: DispatchState.IDLE,
            pendingWork: null,
            currentStreamingContentIndex: 0,
            assistantMessageContent: [],
            userMessageContent: [],
            didCompleteReadingStream: false,
            didRejectTool: false,
            didAlreadyUseTool: false,
            activeToolContexts: new Map(),
            consecutiveMistakeCount: 0,
            clineMessages: [],
            getTaskMode: vi.fn().mockResolvedValue("code"),
            api: {
                getModel: () => ({ id: "test-model", info: {} }),
            },
            recordToolUsage: vi.fn(),
            recordToolError: vi.fn(),
            toolRepetitionDetector: {
                check: vi.fn().mockReturnValue({ allowExecution: true }),
            },
            providerRef: {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        // Poisoned: disagrees with baseSnapshot, so a live
                        // read here changes validation args and fails tests.
                        customModes: [{ slug: "poison", name: "Poison", roleDefinition: "", groups: [] }],
                        disabledTools: ["write_to_file"],
                    }),
                }),
            },
            say: vi.fn().mockResolvedValue(undefined),
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
            pushToolResultToUserContent: vi.fn(),
        };
        mockTask.pushToolResultToUserContent = vi
            .fn()
            .mockImplementation((toolResult) => {
            const existingResult = mockTask.userMessageContent.find((block) => block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id);
            if (existingResult) {
                return false;
            }
            mockTask.userMessageContent.push(toolResult);
            return true;
        });
    });
    it.each(["read_file", "mcp_my_server_do_thing"])("records aggregate usage without per-call events for %s", async (name) => {
        for (let count = 1; count <= 4; count++) {
            mockTask.didAlreadyUseTool = false;
            mockTask.currentStreamingContentIndex = 0;
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: `call_${count}`,
                    name,
                    params: { path: "test.txt" },
                    nativeArgs: { path: "test.txt" },
                    partial: false,
                },
            ];
            // The double supplies the presenter fields and callbacks declared in MockTask.
            await presentAssistantMessage(mockTask, baseSnapshot);
            expect(mockTask.recordToolUsage).toHaveBeenCalledTimes(count);
            expect(TelemetryService.instance.captureEvent).not.toHaveBeenCalled();
        }
    });
    it("records exactly one attempt for a normal static tool", async () => {
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_1",
                name: "read_file",
                params: { path: "test.txt" },
                nativeArgs: { path: "test.txt" },
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, baseSnapshot);
        expect(mockTask.recordToolUsage).toHaveBeenCalledTimes(1);
        expect(mockTask.recordToolUsage).toHaveBeenCalledWith("read_file");
    });
    it("parses an mcp_load call, dispatches it, and records it as mcp_load", async () => {
        const handle = vi.spyOn(mcpLoadTool, "handle").mockResolvedValue(undefined);
        const parsed = NativeToolCallParser.parseToolCall({
            id: "call_load",
            name: "mcp_load",
            arguments: JSON.stringify({ query: "send a slack message" }),
        });
        mockTask.assistantMessageContent = [{ ...parsed, id: "call_load" }];
        await presentAssistantMessage(mockTask, baseSnapshot);
        expect(handle).toHaveBeenCalledExactlyOnceWith(mockTask, expect.objectContaining({ name: "mcp_load", nativeArgs: { query: "send a slack message" } }), expect.anything());
        expect(mockTask.recordToolUsage).toHaveBeenCalledExactlyOnceWith("mcp_load");
        handle.mockRestore();
    });
    it("records a valid dynamic mcp_ tool name as use_mcp_tool", async () => {
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_mcp",
                name: "mcp_my_server_do_thing",
                params: {},
                nativeArgs: {},
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, baseSnapshot);
        expect(mockTask.recordToolUsage).toHaveBeenCalledWith("use_mcp_tool");
    });
    it("records a malformed mcp_ tool name as use_mcp_tool, not the raw name", async () => {
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_mcp_bad",
                name: "mcp_",
                params: {},
                nativeArgs: {},
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, baseSnapshot);
        expect(mockTask.recordToolUsage).toHaveBeenCalledWith("use_mcp_tool");
        expect(mockTask.recordToolUsage).not.toHaveBeenCalledWith("mcp_");
    });
    it("validates tools against the task-local mode when provider state differs", async () => {
        mockTask.getTaskMode.mockResolvedValue("code");
        mockTask.providerRef.deref = () => ({
            getState: vi.fn().mockResolvedValue({
                mode: "orchestrator",
                // Poisoned: a live read would put non-empty customModes and a
                // read_file restriction into the validator call.
                customModes: [{ slug: "delegated", name: "Delegated", roleDefinition: "", groups: [] }],
                disabledTools: ["read_file"],
            }),
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_task_mode",
                name: "read_file",
                params: { path: "test.txt" },
                nativeArgs: { path: "test.txt" },
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, baseSnapshot);
        expect(validateToolUse).toHaveBeenCalledWith("read_file", "code", [], {}, { path: "test.txt" }, undefined, undefined);
    });
    it("records a safe failure key without leaking the raw tool name when validation fails", async () => {
        vi.mocked(validateToolUse).mockImplementation(() => {
            throw new Error('Tool "read_file" is not allowed in this mode.');
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_bad_mode",
                name: "read_file",
                params: { path: "test.txt" },
                nativeArgs: { path: "test.txt" },
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, baseSnapshot);
        // A known static tool that fails validation still maps to its own name
        // (it's a real, recognized tool - just disallowed here), never left raw/unmapped.
        expect(mockTask.recordToolError).toHaveBeenCalledWith("read_file", expect.any(String));
        // No success attempt should be recorded for a validation failure.
        expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
    });
    it("records invalid_tool_call, not the raw name, when an arbitrary unknown tool fails validation", async () => {
        vi.mocked(validateToolUse).mockImplementation(() => {
            throw new Error('Unknown tool "totally_made_up_tool". This tool does not exist.');
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_unknown",
                name: "totally_made_up_tool",
                params: {},
                nativeArgs: {},
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, baseSnapshot);
        expect(mockTask.recordToolError).toHaveBeenCalledWith("invalid_tool_call", expect.any(String));
        expect(mockTask.recordToolError).not.toHaveBeenCalledWith("totally_made_up_tool", expect.anything());
        expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
    });
    it("captures the legacy read_file telemetry event with the live model id", async () => {
        // The model label on this event is a non-policy label read live from the
        // api, never sourced from the request snapshot's modelInfo. The doubles
        // deliberately disagree (live id vs a snapshot modelInfo carrying no id)
        // so a source switch on the payload changes the captured value.
        const liveModelId = "live-model-id";
        mockTask.api = { getModel: vi.fn().mockReturnValue({ id: liveModelId, info: {} }) };
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_legacy_read",
                name: "read_file",
                params: { path: "test.txt" },
                nativeArgs: { path: "test.txt" },
                usedLegacyFormat: true,
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, {
            ...baseSnapshot,
            modelInfo: { contextWindow: 200_000, supportsPromptCache: true },
        });
        expect(TelemetryService.instance.captureEvent).toHaveBeenCalledWith(TelemetryEventName.READ_FILE_LEGACY_FORMAT_USED, { taskId: mockTask.taskId, model: liveModelId });
    });
    describe("native mcp_tool_use block", () => {
        it.each([55, 57, 58, 59, 70].flatMap((length) => [false, true].map((alias) => ({ length, alias }))))("resolves generated names truncated within a $length-character server (alias: $alias)", async ({ length, alias }) => {
            const serverName = "s".repeat(length);
            const toolName = "original_tool";
            const name = buildMcpToolName(serverName, toolName);
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({ mode: "code", customModes: [] }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => undefined,
                        getServers: () => [
                            { name: serverName, tools: [{ name: toolName, enabledForPrompt: true }] },
                        ],
                    }),
                }),
            };
            const parsed = NativeToolCallParser.parseDynamicMcpTool({
                id: "truncated",
                name: alias ? name.replace(/-/g, "_") : name,
                arguments: "{}",
            });
            expect(parsed).not.toBeNull();
            mockTask.assistantMessageContent = [parsed];
            const handle = vi.spyOn(useMcpToolTool, "handle").mockResolvedValue(undefined);
            // The structural task double provides the dispatch state, provider, API and callbacks used here.
            await presentAssistantMessage(mockTask, baseSnapshot);
            expect(handle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
                params: expect.objectContaining({ server_name: serverName, tool_name: toolName }),
            }), expect.anything());
            handle.mockRestore();
        });
        it.each([false, true])("uses the scoped first catalog entry for a truncated collision (allowed: %s)", async (allowed) => {
            const serverName = "s".repeat(70);
            const getAllServers = vi.fn(() => [{ name: serverName, tools: [{ name: "global" }] }]);
            mockTask.getTaskMode = vi.fn().mockResolvedValue("scoped");
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({ mode: "scoped" }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => undefined,
                        getServers: () => [
                            {
                                name: serverName,
                                tools: [
                                    { name: "hidden", enabledForPrompt: false },
                                    { name: "first" },
                                    { name: "collision" },
                                ],
                            },
                        ],
                        getAllServers,
                    }),
                }),
            };
            const name = buildMcpToolName(serverName, "first");
            const parsed = NativeToolCallParser.parseDynamicMcpTool({ id: "collision", name, arguments: "{}" });
            if (!parsed)
                throw new Error("Expected the generated MCP name to parse");
            mockTask.assistantMessageContent = [parsed];
            const handle = vi.spyOn(useMcpToolTool, "handle").mockResolvedValue(undefined);
            // The task double provides the request state and presenter callbacks.
            const task = mockTask;
            const snapshot = {
                ...baseSnapshot,
                customModes: [
                    {
                        slug: "scoped",
                        name: "Scoped",
                        roleDefinition: "Scoped",
                        groups: ["mcp"],
                        allowedMcpServers: allowed ? [serverName] : [],
                    },
                ],
            };
            if (!allowed) {
                parsed.partial = true;
                await presentAssistantMessage(task, snapshot);
                expect(handle).not.toHaveBeenCalled();
                expect(mockTask.pushToolResultToUserContent).not.toHaveBeenCalled();
                expect(mockTask.userMessageContent).toEqual([]);
                expect(mockTask.recordToolError).not.toHaveBeenCalled();
                parsed.partial = false;
            }
            await presentAssistantMessage(task, snapshot);
            if (allowed) {
                expect(handle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
                    params: expect.objectContaining({ server_name: serverName, tool_name: "first" }),
                }), expect.anything());
            }
            else {
                expect(handle).not.toHaveBeenCalled();
                expect(mockTask.recordToolError).toHaveBeenCalledTimes(1);
                expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool", "MCP tool is unavailable in the current catalog.");
                const result = {
                    type: "tool_result",
                    tool_use_id: "collision",
                    content: JSON.stringify({
                        status: "error",
                        message: "The tool execution failed",
                        error: "MCP tool is unavailable in the current catalog.",
                    }),
                };
                expect(mockTask.pushToolResultToUserContent).toHaveBeenCalledExactlyOnceWith(result);
                expect(mockTask.userMessageContent).toEqual([result]);
            }
            expect(getAllServers).not.toHaveBeenCalled();
            handle.mockRestore();
        });
        it("records exactly one attempt once the MCP tool's own validation passes", async () => {
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        customModes: [],
                        disabledTools: ["use_mcp_tool"],
                    }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                        getAllServers: () => [
                            {
                                name: "my_server",
                                tools: [{ name: "do_thing", enabledForPrompt: true }],
                            },
                        ],
                    }),
                }),
            };
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            expect(mockTask.recordToolUsage).toHaveBeenCalledTimes(1);
            expect(mockTask.recordToolUsage).toHaveBeenCalledWith("use_mcp_tool");
        });
        it("records no attempt when the MCP server is not on the mode's allow-list", async () => {
            vi.mocked(getModeBySlug).mockReturnValueOnce({
                slug: "code",
                name: "Code",
                roleDefinition: "",
                groups: [],
                allowedMcpServers: ["some-other-server"],
            });
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        customModes: [],
                        disabledTools: ["use_mcp_tool"],
                    }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                    }),
                }),
            };
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_disallowed",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            // The server is disallowed, so the call never reaches onValidated:
            // no success attempt is recorded for a call that was never permitted to execute.
            expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
        });
        it("rejects at dispatch when use_mcp_tool is in disabledTools, without invoking the server method", async () => {
            const mockHub = {
                findServerNameBySanitizedName: () => "my_server",
                getAllServers: () => [
                    {
                        name: "my_server",
                        tools: [{ name: "do_thing", enabledForPrompt: true }],
                    },
                ],
                callTool: vi.fn(),
            };
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({ mode: "code" }),
                    getMcpHub: () => mockHub,
                }),
            };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_disabled",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            // The policy input reaches the requirements map through the request's
            // snapshot, not through provider state.
            await presentAssistantMessage(mockTask, {
                ...baseSnapshot,
                disabledTools: ["use_mcp_tool"],
            });
            // The decision must come from the shared layer, under the canonical name,
            // with the disabledTools entry folded into the requirements map.
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            expect(calls[calls.length - 1][3]).toMatchObject({ use_mcp_tool: false });
            // Exactly one error tool_result for the block's id; the handler is never
            // reached, so the server method is never invoked.
            expect(mockTask.userMessageContent).toHaveLength(1);
            expect(mockTask.userMessageContent).toContainEqual(expect.objectContaining({
                type: "tool_result",
                tool_use_id: "call_native_mcp_disabled",
                is_error: true,
                content: expect.stringContaining("not allowed in code mode"),
            }));
            expect(mockHub.callTool).not.toHaveBeenCalled();
            // No success attribution on rejection; a safe static failure key instead.
            expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
            expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool", expect.any(String));
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            // The stream must not be interrupted by a validation rejection.
            expect(mockTask.didAlreadyUseTool).toBe(false);
        });
        it("rejects at dispatch when use_mcp_tool is in the model's excludedTools", async () => {
            const mockHub = {
                findServerNameBySanitizedName: () => "my_server",
                getAllServers: () => [
                    {
                        name: "my_server",
                        tools: [{ name: "do_thing", enabledForPrompt: true }],
                    },
                ],
                callTool: vi.fn(),
            };
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({ mode: "code" }),
                    getMcpHub: () => mockHub,
                }),
            };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_excluded",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            // excludedTools reaches the requirements map only through
            // buildToolRequirements' modelInfo fold, so this pins that input on the
            // native path: the model metadata travels in the request's snapshot,
            // never through a live getModel() read.
            await presentAssistantMessage(mockTask, {
                ...baseSnapshot,
                modelInfo: { contextWindow: 200_000, supportsPromptCache: true, excludedTools: ["use_mcp_tool"] },
            });
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            expect(calls[calls.length - 1][3]).toMatchObject({ use_mcp_tool: false });
            expect(mockTask.userMessageContent).toHaveLength(1);
            expect(mockTask.userMessageContent).toContainEqual(expect.objectContaining({
                type: "tool_result",
                tool_use_id: "call_native_mcp_excluded",
                is_error: true,
                content: expect.stringContaining("not allowed in code mode"),
            }));
            expect(mockHub.callTool).not.toHaveBeenCalled();
            expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
            expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool", expect.any(String));
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.didAlreadyUseTool).toBe(false);
        });
        it("skips shared-layer validation for partial blocks so streaming never pushes error results", async () => {
            // Validating partial blocks would surface one validation error tool_result
            // per streamed chunk for the same tool_use_id.
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        customModes: [],
                    }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                    }),
                }),
            };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_partial",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: true,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            expect(validateToolUse).not.toHaveBeenCalled();
            expect(mockTask.userMessageContent).toHaveLength(0);
            expect(mockTask.consecutiveMistakeCount).toBe(0);
        });
        it("rejects with the snapshot's policy inputs when the provider is unavailable", async () => {
            // With no provider state the validator must still receive the task-local
            // mode plus the snapshot's policy inputs: customModes [] and an empty
            // requirements map, rather than the dispatch crashing.
            mockTask.providerRef = { deref: () => undefined };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_no_provider",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            // The validator throws so the handler is never reached — the assertions
            // pin the arguments the call site passed from the snapshot alone.
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            expect(calls[calls.length - 1][1]).toBe("code");
            expect(calls[calls.length - 1][2]).toEqual([]);
            expect(calls[calls.length - 1][3]).toEqual({});
            // The default model info carries no includedTools.
            expect(calls[calls.length - 1][6]).toBeUndefined();
            expect(mockTask.userMessageContent).toHaveLength(1);
            expect(mockTask.userMessageContent).toContainEqual(expect.objectContaining({
                type: "tool_result",
                tool_use_id: "call_native_mcp_no_provider",
                is_error: true,
                content: expect.stringContaining("not allowed in code mode"),
            }));
            expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
            expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool", expect.any(String));
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.didAlreadyUseTool).toBe(false);
        });
        it("resolves aliases in the model's includedTools before passing them to the shared layer", async () => {
            // A model may advertise tools under alias names; the shared layer compares
            // canonical names, so "write_file" must arrive as "write_to_file". The
            // model metadata travels in the request's snapshot, not via a live
            // getModel() read.
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        customModes: [],
                    }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                    }),
                }),
            };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_alias",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, {
                ...baseSnapshot,
                modelInfo: { contextWindow: 200_000, supportsPromptCache: true, includedTools: ["write_file"] },
            });
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            expect(calls[calls.length - 1][6]).toEqual(["write_to_file"]);
        });
        it("pushes no tool_result when the native block omits its id, but still records the rejection", async () => {
            // McpToolUse.id is optional; with no tool_use_id there is nothing to
            // answer, so the error tool_result is skipped while the rejection is
            // still recorded.
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        customModes: [],
                    }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                    }),
                }),
            };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            expect(mockTask.pushToolResultToUserContent).not.toHaveBeenCalled();
            expect(mockTask.userMessageContent).toHaveLength(0);
            expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool", expect.any(String));
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.didAlreadyUseTool).toBe(false);
        });
    });
    describe("undefined provider state", () => {
        // The presenter reads only the request snapshot, never live provider state,
        // so an unavailable provider must not affect validation: the task-local
        // mode and the snapshot's own fields govern the validator call.
        it("falls back to empty state when provider is unavailable", async () => {
            mockTask.providerRef = { deref: () => undefined };
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: "call_no_state",
                    name: "read_file",
                    params: { path: "test.ts" },
                    nativeArgs: { path: "test.ts" },
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            // validateToolUse must still be called with the task-local mode.
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[0][1]).toBe("code");
            // customModes comes from the snapshot's own customModes field ([] here), not from provider state.
            expect(calls[0][2]).toEqual([]);
        });
    });
    describe("mode delegation regression", () => {
        // Regression for issue #1623.
        // Before the fix, validateToolUse received the shared provider mode instead
        // of the task-local mode, so a child delegated to "architect" mode would have
        // its tools validated against "orchestrator".
        it("passes the task-local mode to validateToolUse, not the provider mode", async () => {
            // Provider says "orchestrator"; task was delegated to "architect".
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "orchestrator",
                        // Poisoned: a live read would pass these customModes
                        // to validateToolUse instead of the snapshot's [].
                        customModes: [{ slug: "delegated", name: "Delegated", roleDefinition: "", groups: [] }],
                    }),
                }),
            };
            mockTask.getTaskMode = vi.fn().mockResolvedValue("architect");
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: "call_delegation",
                    name: "read_file",
                    params: { path: "test.ts" },
                    nativeArgs: { path: "test.ts" },
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            // The key assertion: task-local mode "architect" was passed, not "orchestrator".
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[0][0]).toBe("read_file");
            expect(calls[0][1]).toBe("architect");
        });
        it("passes the task-local mode to validateToolUse for a native mcp_tool_use block", async () => {
            // The native mcp arm has its own validateToolUse call site and must honor
            // the same task-local mode contract as the tool_use arm: provider state
            // deliberately reports a different mode than the task's.
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "orchestrator",
                        customModes: [],
                    }),
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                    }),
                }),
            };
            mockTask.getTaskMode = vi.fn().mockResolvedValue("architect");
            // Throw so the handler is never reached — the assertion is on the
            // arguments the call site passed to the shared layer.
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error("Task-local mode check.");
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_delegation_mcp",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            // The discriminating assertion: task-local "architect", not provider
            // "orchestrator" — the exact pre-delegation bug shape.
            expect(calls[calls.length - 1][1]).toBe("architect");
        });
    });
    describe("native mcp_tool_use policy snapshot consumption", () => {
        // The native arm must validate against the request's frozen snapshot, never
        // a live provider-state re-read. The doubles below deliberately disagree
        // with the passed snapshot so any surviving live read flips an observable.
        it("enforces the snapshot's disabledTools even when live state allows the tool", async () => {
            const mockHub = {
                findServerNameBySanitizedName: () => "my_server",
                getAllServers: () => [
                    {
                        name: "my_server",
                        tools: [{ name: "do_thing", enabledForPrompt: true }],
                    },
                ],
                callTool: vi.fn(),
            };
            // Live state allows use_mcp_tool (empty list); the snapshot disables it.
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({ mode: "code", customModes: [], disabledTools: [] }),
                    getMcpHub: () => mockHub,
                }),
            };
            vi.mocked(validateToolUse).mockImplementationOnce(() => {
                throw new Error('Tool "use_mcp_tool" is not allowed in code mode.');
            });
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_snapshot_disabled",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, {
                ...baseSnapshot,
                disabledTools: ["use_mcp_tool"],
            });
            // The requirements map folded the snapshot's disabledTools, not the
            // live (empty) list — the policy decision is snapshot-sourced.
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            expect(calls[calls.length - 1][3]).toMatchObject({ use_mcp_tool: false });
            // Rejection effects: error tool_result, no execution, no success attribution.
            expect(mockTask.userMessageContent).toHaveLength(1);
            expect(mockTask.userMessageContent[0]).toMatchObject({
                type: "tool_result",
                tool_use_id: "call_native_mcp_snapshot_disabled",
                is_error: true,
            });
            expect(mockHub.callTool).not.toHaveBeenCalled();
            expect(mockTask.recordToolUsage).not.toHaveBeenCalled();
            expect(mockTask.recordToolError).toHaveBeenCalledWith("use_mcp_tool", expect.any(String));
        });
        it("executes when the snapshot allows the tool even though live state disables it", async () => {
            const mockHub = {
                findServerNameBySanitizedName: () => "my_server",
                getAllServers: () => [
                    {
                        name: "my_server",
                        tools: [{ name: "do_thing", enabledForPrompt: true }],
                    },
                ],
                callTool: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] }),
            };
            // Live state disables use_mcp_tool; the snapshot (the request's policy)
            // allows it. Only the snapshot may decide.
            mockTask.providerRef = {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        customModes: [],
                        disabledTools: ["use_mcp_tool"],
                    }),
                    getMcpHub: () => mockHub,
                }),
            };
            // Mocked handle keeps the claim scoped to the validation region: the
            // observable is the requirements the arm built, without handler noise.
            const handleSpy = vi.spyOn(useMcpToolTool, "handle").mockResolvedValue(undefined);
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_snapshot_allowed",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            const calls = vi.mocked(validateToolUse).mock.calls;
            expect(calls.length).toBeGreaterThan(0);
            expect(calls[calls.length - 1][0]).toBe("use_mcp_tool");
            // The snapshot's empty disabledTools produced an empty requirements map;
            // a live read of the disabled list would have folded use_mcp_tool: false.
            expect(calls[calls.length - 1][3]).toEqual({});
            expect(handleSpy).toHaveBeenCalledTimes(1);
        });
        it("performs no provider-state read on the native validation path", async () => {
            // Handler mocked so the only reachable pre-handler code is the
            // validation arm itself; any getState call inside the presenter's
            // native path is then a live policy re-read. Reads made by the real
            // handler internals are out of this claim by construction.
            const getState = vi.fn().mockResolvedValue({
                mode: "code",
                customModes: [],
                disabledTools: ["use_mcp_tool"],
            });
            mockTask.providerRef = {
                deref: () => ({
                    getState,
                    getMcpHub: () => ({
                        findServerNameBySanitizedName: () => "my_server",
                    }),
                }),
            };
            const handleSpy = vi.spyOn(useMcpToolTool, "handle").mockResolvedValue(undefined);
            mockTask.assistantMessageContent = [
                {
                    type: "mcp_tool_use",
                    id: "call_native_mcp_no_live_read",
                    name: "mcp_my_server_do_thing",
                    serverName: "my_server",
                    toolName: "do_thing",
                    arguments: {},
                    partial: false,
                },
            ];
            await presentAssistantMessage(mockTask, baseSnapshot);
            // The arm ran (validation reached the shared layer) yet never touched
            // provider state: policy came exclusively from the snapshot.
            expect(vi.mocked(validateToolUse).mock.calls.length).toBeGreaterThan(0);
            expect(handleSpy).toHaveBeenCalledTimes(1);
            expect(getState).not.toHaveBeenCalled();
        });
    });
});
//# sourceMappingURL=presentAssistantMessage-tool-usage-attribution.spec.js.map