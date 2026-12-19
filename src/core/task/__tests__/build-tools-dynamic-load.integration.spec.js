import { providerIdentifiers, resolveMcpDynamicLoadSettings } from "@roo-code/types";
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode";
import { TelemetryService } from "@roo-code/telemetry";
import { Task } from "../Task";
import { RooIgnoreController } from "../../ignore/RooIgnoreController";
import { ToolRouter } from "../../../services/tools/ToolRouter";
import { buildNativeToolsArrayWithRestrictions } from "../build-tools";
vi.mock("vscode", async (importOriginal) => ({
    ...(await importOriginal()),
    RelativePattern: class {
        base;
        pattern;
        constructor(base, pattern) {
            this.base = base;
            this.pattern = pattern;
        }
    },
}));
vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
    CodeIndexManagerRegistry: { getOrCreate: () => undefined },
}));
// Production passes the getState values, which resolveMcpDynamicLoadSettings already parsed.
const limits = resolveMcpDynamicLoadSettings;
function names(tools) {
    return tools.flatMap((tool) => ("function" in tool ? [tool.function.name] : []));
}
const tasks = [];
beforeEach(() => {
    if (!TelemetryService.hasInstance())
        TelemetryService.createInstance([]);
    vi.spyOn(RooIgnoreController.prototype, "initialize").mockResolvedValue(undefined);
});
afterEach(() => {
    for (const task of tasks)
        task.rooIgnoreController?.dispose();
    tasks.length = 0;
    vi.restoreAllMocks();
});
function setup(count, savedNames, state = {}) {
    const server = {
        name: "catalog",
        config: "{}",
        status: "connected",
        tools: Array.from({ length: count }, (_, index) => ({ name: `tool_${index}`, description: "search tickets" })),
    };
    const servers = [server];
    // Task construction reads context, state, log, and the hub. The builder uses
    // the same hub. This partial double cannot implement the full provider, which
    // owns unrelated webview and task services; cast once at construction.
    const provider = {
        context: makeExtensionContext({ globalStorageUri: makeUri("/test-storage") }),
        getMcpHub: () => ({ getServers: () => servers }),
        getState: async () => ({ mode: "code", currentApiConfigName: "default", ...state }),
        log: vi.fn(),
        postStateToWebviewWithoutClineMessages: vi.fn().mockResolvedValue(undefined),
    };
    const task = new Task({
        provider,
        apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "test-key" },
        task: savedNames === undefined ? "search tickets" : undefined,
        historyItem: savedNames === undefined
            ? undefined
            : {
                id: "restored-selection",
                number: 1,
                ts: 1,
                task: "search tickets",
                tokensIn: 0,
                tokensOut: 0,
                totalCost: 0,
                attachedMcpToolNames: savedNames,
            },
        startTask: false,
        workspacePath: "/test",
        enableCheckpoints: false,
    });
    // Stub disk I/O, keeping Task's selection, restore, and builder wiring real.
    task["saveClineMessages"] = vi.fn().mockResolvedValue(true);
    vi.spyOn(task, "initializeAttachedMcpTools");
    tasks.push(task);
    const options = {
        provider,
        task,
        cwd: "/test",
        mode: "code",
        customModes: [],
        experiments: {},
        apiConfiguration: {},
    };
    return { server, servers, task, options, provider };
}
describe("MCP tool status", () => {
    it("reports the declared tools of a gated build one time", async () => {
        const { task, options, provider } = setup(100);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.initialK": 3 }),
        });
        await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.initialK": 3 }),
        });
        expect(task.mcpToolStatus.value).toEqual({
            attachedToolNames: names(result.tools).filter((name) => name.startsWith("mcp--")),
            totalScoped: 100,
        });
        expect(task.mcpToolStatus.value?.attachedToolNames).toHaveLength(3);
        expect(provider.postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(1);
    });
    it.each([
        { initialK: 3, status: null },
        { initialK: 2, status: 2 },
    ])("reports $status of 3 gated tools with initialK $initialK", async ({ initialK, status }) => {
        const { task, options } = setup(3);
        await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.threshold": 0, "mcp.dynamicLoad.initialK": initialK }),
        });
        expect(task.initializeAttachedMcpTools).toHaveBeenCalled();
        expect(task.mcpToolStatus.value?.attachedToolNames.length ?? null).toBe(status);
    });
    it("clears the status when a later build is at the threshold", async () => {
        const { server, task, options, provider } = setup(100);
        await buildNativeToolsArrayWithRestrictions(options);
        server.tools = server.tools?.slice(0, 50);
        await buildNativeToolsArrayWithRestrictions(options);
        expect(task.mcpToolStatus.value).toBeNull();
        expect(provider.postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(2);
    });
});
describe.each([false, true])("MCP dynamic loading (all definitions: %s)", (includeAllToolsWithRestrictions) => {
    it.each([0, 49, 50])("keeps %s tools at or below the threshold", async (count) => {
        const { task, options } = setup(count);
        const result = await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        expect(names(result.tools).filter((name) => name.startsWith("mcp--"))).toHaveLength(count);
        expect(task.initializeAttachedMcpTools).not.toHaveBeenCalled();
    });
    it.each([undefined, 7])("limits 100 tools to initialK=%s and retains native tools", async (initialK) => {
        const { task, options } = setup(100);
        const baseline = await buildNativeToolsArrayWithRestrictions({
            ...setup(0).options,
            includeAllToolsWithRestrictions,
        });
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.initialK": initialK }),
            includeAllToolsWithRestrictions,
        });
        const declarations = names(result.tools);
        const attached = declarations.filter((name) => name.startsWith("mcp--"));
        expect(attached).toHaveLength(initialK ?? 30);
        expect(new Set(attached)).toEqual(task.attachedMcpToolNames);
        expect(declarations.filter((name) => !name.startsWith("mcp--"))).toEqual([...names(baseline.tools), "mcp_load"]);
        if (includeAllToolsWithRestrictions) {
            expect(result.allowedFunctionNames?.filter((name) => name.startsWith("mcp--"))).toEqual(attached);
            expect(result.allowedFunctionNames).toContain("mcp_load");
        }
    });
    it.each([undefined, [], ["mcp--catalog--tool_99"]])("preserves the real Task selection across repeated builds (saved: %j)", async (savedNames) => {
        const { task, options } = setup(100, savedNames);
        const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial");
        const build = () => buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.initialK": 7 }),
            includeAllToolsWithRestrictions,
        });
        const first = await build();
        const second = await build();
        const declarations = names(first.tools).filter((name) => name.startsWith("mcp--"));
        expect(names(second.tools)).toEqual(names(first.tools));
        expect(new Set(declarations)).toEqual(task.attachedMcpToolNames);
        if (savedNames !== undefined) {
            expect(declarations).toEqual(savedNames);
            expect(rank).not.toHaveBeenCalled();
            expect(task["saveClineMessages"]).not.toHaveBeenCalled();
        }
        else {
            expect(declarations).toHaveLength(7);
            expect(rank).toHaveBeenCalledTimes(1);
            expect(task["saveClineMessages"]).toHaveBeenCalledExactlyOnceWith(true, true);
        }
        if (includeAllToolsWithRestrictions) {
            expect(second.allowedFunctionNames?.filter((name) => name.startsWith("mcp--"))).toEqual(declarations);
        }
    });
    const toolOrders = [
        [2, 5, 9],
        [2, 9, 5],
        [5, 2, 9],
        [5, 9, 2],
        [9, 2, 5],
        [9, 5, 2],
    ];
    it.each(toolOrders)("sends attach order %j when the catalog order changes", async (...order) => {
        const savedNames = order.map((index) => `mcp--catalog--tool_${index}`);
        const { server, options } = setup(100, savedNames);
        const build = async () => {
            const result = await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
            return names(result.tools).filter((name) => name.startsWith("mcp--"));
        };
        expect(await build()).toEqual(savedNames);
        server.tools = [...(server.tools ?? [])].reverse();
        expect(await build()).toEqual(savedNames);
    });
    it("starts routing at exactly 51 tools", async () => {
        const { task, options } = setup(51);
        const result = await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        expect(names(result.tools).filter((name) => name.startsWith("mcp--"))).toHaveLength(30);
        expect(task.initializeAttachedMcpTools).toHaveBeenCalledTimes(1);
    });
    it("defaults polluted runtime settings instead of bypassing the gate", async () => {
        const { options } = setup(100);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({
                "mcp.dynamicLoad.threshold": NaN,
                "mcp.dynamicLoad.initialK": Infinity,
                "mcp.dynamicLoad.searchTurns": NaN,
            }),
            includeAllToolsWithRestrictions,
        });
        expect(names(result.tools).filter((name) => name.startsWith("mcp--"))).toHaveLength(30);
    });
    it.each([
        { searchTurns: 0, advertised: 100, ranked: false },
        { searchTurns: 1, advertised: 30, ranked: true },
    ])("advertises $advertised tools when searchTurns is $searchTurns", async ({ searchTurns, advertised, ranked }) => {
        const { task, options } = setup(100);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.searchTurns": searchTurns }),
            includeAllToolsWithRestrictions,
        });
        expect(names(result.tools).filter((name) => name.startsWith("mcp--"))).toHaveLength(advertised);
        expect(task.initializeAttachedMcpTools).toHaveBeenCalledTimes(ranked ? 1 : 0);
    });
    it("uses a configured threshold, including zero", async () => {
        const { options, task } = setup(2);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.threshold": 0, "mcp.dynamicLoad.initialK": 1 }),
            includeAllToolsWithRestrictions,
        });
        expect(names(result.tools).filter((name) => name.startsWith("mcp--"))).toHaveLength(1);
        expect(task.initializeAttachedMcpTools).toHaveBeenCalledTimes(1);
    });
    it("ranks only the mode's allowed servers and prompt-enabled tools", async () => {
        const { options, servers, server, task } = setup(100);
        servers.push({ ...server, name: "forbidden" });
        server.tools?.push({ name: "hidden", description: "tickets", enabledForPrompt: false });
        await buildNativeToolsArrayWithRestrictions({
            ...options,
            mode: "scoped",
            includeAllToolsWithRestrictions,
            customModes: [
                {
                    slug: "scoped",
                    name: "Scoped",
                    roleDefinition: "Scoped",
                    groups: ["mcp"],
                    allowedMcpServers: ["catalog"],
                },
            ],
        });
        const scope = vi.mocked(task.initializeAttachedMcpTools).mock.calls[0][0];
        expect(scope).toHaveLength(100);
        expect(scope.every((tool) => tool.serverName === "catalog" && tool.toolName !== "hidden")).toBe(true);
    });
    it("does not rank MCP tools when policy disables them", async () => {
        const { options, task } = setup(100);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            disabledTools: ["use_mcp_tool"],
            includeAllToolsWithRestrictions,
        });
        expect(task.initializeAttachedMcpTools).not.toHaveBeenCalled();
        const callable = result.allowedFunctionNames ?? names(result.tools);
        expect(callable.some((name) => name.startsWith("mcp--"))).toBe(false);
    });
});
describe.each([false, true])("mcp_load (all definitions: %s)", (includeAllToolsWithRestrictions) => {
    const slackTool = { name: "slack_send", description: "send a slack message" };
    it.each([
        { count: 50, searchTurns: undefined, declared: false },
        { count: 51, searchTurns: undefined, declared: true },
        { count: 100, searchTurns: 0, declared: false },
        { count: 100, searchTurns: 1, declared: true },
    ])("declares mcp_load $declared for $count tools and searchTurns $searchTurns", async ({ count, searchTurns, declared }) => {
        const { task, options } = setup(count);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.searchTurns": searchTurns }),
            includeAllToolsWithRestrictions,
        });
        expect(names(result.tools).includes("mcp_load")).toBe(declared);
        expect(result.allowedFunctionNames?.includes("mcp_load")).toBe(includeAllToolsWithRestrictions ? declared : undefined);
        if (!declared)
            expect(await task.loadMcpTools("slack")).toBeUndefined();
    });
    it("does not declare mcp_load when policy disables it", async () => {
        const { options } = setup(100);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            disabledTools: ["mcp_load"],
            includeAllToolsWithRestrictions,
        });
        expect(names(result.tools).includes("mcp_load")).toBe(includeAllToolsWithRestrictions);
        expect(result.allowedFunctionNames?.includes("mcp_load")).toBe(includeAllToolsWithRestrictions ? false : undefined);
    });
    it("declares a loaded tool in the next build and saves it", async () => {
        const { server, task, options } = setup(100);
        server.tools?.push(slackTool);
        const build = () => buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        const first = await build();
        expect(names(first.tools)).not.toContain("mcp--catalog--slack_send");
        const matches = await task.loadMcpTools("send a slack message");
        expect(matches?.[0]).toEqual({
            name: "mcp--catalog--slack_send",
            description: slackTool.description,
            added: true,
        });
        expect(task["saveClineMessages"]).toHaveBeenCalledTimes(2);
        const second = await build();
        expect(names(second.tools)).toContain("mcp--catalog--slack_send");
        if (includeAllToolsWithRestrictions)
            expect(second.allowedFunctionNames).toContain("mcp--catalog--slack_send");
        expect(task.mcpToolStatus.value?.attachedToolNames).toContain("mcp--catalog--slack_send");
    });
    it.each([
        { searchK: undefined, expected: 10 },
        { searchK: 2, expected: 2 },
    ])("attaches $expected tools for searchK $searchK", async ({ searchK, expected }) => {
        const { task, options } = setup(100, undefined, { "mcp.dynamicLoad.searchK": searchK });
        await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.initialK": 3 }),
            includeAllToolsWithRestrictions,
        });
        const matches = await task.loadMcpTools("search tickets");
        expect(matches).toHaveLength(expected);
    });
    it.each([
        { change: "the scope drops to the threshold", keep: 50 },
        { change: "policy disables MCP tools", disabledTools: ["use_mcp_tool"] },
    ])("returns only scoped tools after an ungated build when $change", async ({ keep, disabledTools }) => {
        const { server, task, options } = setup(100);
        server.tools?.push(slackTool);
        await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        server.tools = server.tools?.slice(0, keep);
        const ungated = await buildNativeToolsArrayWithRestrictions({
            ...options,
            disabledTools,
            includeAllToolsWithRestrictions,
        });
        const scoped = ungated.allowedFunctionNames ?? names(ungated.tools);
        const matches = (await task.loadMcpTools("send a slack message")) ?? [];
        expect(matches.map(({ name }) => name).filter((name) => !scoped.includes(name))).toEqual([]);
    });
    it("returns no tools when an ungated build ends during the load", async () => {
        const { server, task, options } = setup(100);
        server.tools?.push(slackTool);
        await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        const router = ToolRouter.getInstance();
        const rankNow = router.attachInitial.bind(router);
        let release = () => { };
        const released = new Promise((resolve) => (release = resolve));
        const rank = vi.spyOn(router, "attachInitial").mockImplementation(async (...args) => {
            await released;
            return rankNow(...args);
        });
        const load = task.loadMcpTools("send a slack message");
        await vi.waitFor(() => expect(rank).toHaveBeenCalled());
        await buildNativeToolsArrayWithRestrictions({
            ...options,
            disabledTools: ["use_mcp_tool"],
            includeAllToolsWithRestrictions,
        });
        release();
        expect(await load).toBeUndefined();
        expect(task.attachedMcpToolNames).not.toContain("mcp--catalog--slack_send");
    });
    it("lists attached matches when a gated build attaches every scoped tool", async () => {
        const { task, options } = setup(3);
        const result = await buildNativeToolsArrayWithRestrictions({
            ...options,
            mcpDynamicLoad: limits({ "mcp.dynamicLoad.threshold": 0, "mcp.dynamicLoad.initialK": 3 }),
            includeAllToolsWithRestrictions,
        });
        expect(names(result.tools)).toContain("mcp_load");
        expect(task.mcpToolStatus.value).toBeNull();
        const matches = await task.loadMcpTools("search tickets");
        expect(matches).toHaveLength(3);
        expect(matches?.every(({ added }) => !added)).toBe(true);
    });
    it("returns no tools when the task is cancelled during the save", async () => {
        const { server, task, options } = setup(100);
        server.tools?.push(slackTool);
        await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        vi.mocked(task["saveClineMessages"]).mockImplementation(async () => {
            task.requestAbort(false);
            return true;
        });
        expect(await task.loadMcpTools("send a slack message")).toBeUndefined();
    });
    it.each(["getState", "rank"])("returns no tools when the task is cancelled during %s", async (stage) => {
        const { server, task, options, provider } = setup(100);
        server.tools?.push(slackTool);
        await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        let release = () => { };
        const released = new Promise((resolve) => (release = resolve));
        const router = ToolRouter.getInstance();
        const rankNow = router.attachInitial.bind(router);
        const stateNow = provider.getState.bind(provider);
        const blocked = stage === "getState"
            ? vi.spyOn(provider, "getState").mockImplementation(async () => {
                await released;
                return stateNow();
            })
            : vi.spyOn(router, "attachInitial").mockImplementation(async (...args) => {
                await released;
                return rankNow(...args);
            });
        const saves = vi.mocked(task["saveClineMessages"]).mock.calls.length;
        const load = task.loadMcpTools("send a slack message");
        await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
        task.requestAbort(false);
        release();
        expect(await load).toBeUndefined();
        expect(task.attachedMcpToolNames).not.toContain("mcp--catalog--slack_send");
        expect(task["saveClineMessages"]).toHaveBeenCalledTimes(saves);
    });
    it.each(["abort", "abandon"])("returns no tools when the task is cancelled before the load: %s", async (cancel) => {
        const { server, task, options, provider } = setup(100);
        server.tools?.push(slackTool);
        await buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        const saves = vi.mocked(task["saveClineMessages"]).mock.calls.length;
        const getState = vi.spyOn(provider, "getState");
        if (cancel === "abort")
            task.requestAbort(false);
        else
            task.requestAbandon();
        expect(await task.loadMcpTools("send a slack message")).toBeUndefined();
        expect(getState).not.toHaveBeenCalled();
        expect(task.attachedMcpToolNames).not.toContain("mcp--catalog--slack_send");
        expect(task["saveClineMessages"]).toHaveBeenCalledTimes(saves);
    });
    it("drops a loaded tool that leaves the scope", async () => {
        const { server, task, options } = setup(100);
        server.tools?.push(slackTool);
        const build = () => buildNativeToolsArrayWithRestrictions({ ...options, includeAllToolsWithRestrictions });
        await build();
        await task.loadMcpTools("send a slack message");
        server.tools = server.tools?.filter((tool) => tool !== slackTool);
        const result = await build();
        expect(names(result.tools)).not.toContain("mcp--catalog--slack_send");
        expect(result.allowedFunctionNames ?? []).not.toContain("mcp--catalog--slack_send");
    });
});
//# sourceMappingURL=build-tools-dynamic-load.integration.spec.js.map