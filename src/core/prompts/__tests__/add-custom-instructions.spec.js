// npx vitest core/prompts/__tests__/add-custom-instructions.spec.ts
vi.mock("os", () => ({
    default: {
        homedir: () => "/home/user",
        platform: () => "linux",
        arch: () => "x64",
        type: () => "Linux",
        release: () => "5.4.0",
        hostname: () => "test-host",
        tmpdir: () => "/tmp",
        endianness: () => "LE",
        loadavg: () => [0, 0, 0],
        totalmem: () => 8589934592,
        freemem: () => 4294967296,
        cpus: () => [],
        networkInterfaces: () => ({}),
        userInfo: () => ({ username: "test", uid: 1000, gid: 1000, shell: "/bin/bash", homedir: "/home/user" }),
    },
    homedir: () => "/home/user",
    platform: () => "linux",
    arch: () => "x64",
    type: () => "Linux",
    release: () => "5.4.0",
    hostname: () => "test-host",
    tmpdir: () => "/tmp",
    endianness: () => "LE",
    loadavg: () => [0, 0, 0],
    totalmem: () => 8589934592,
    freemem: () => 4294967296,
    cpus: () => [],
    networkInterfaces: () => ({}),
    userInfo: () => ({ username: "test", uid: 1000, gid: 1000, shell: "/bin/bash", homedir: "/home/user" }),
}));
vi.mock("os-name", () => ({
    default: () => "Linux",
}));
vi.mock("fs/promises");
import { SYSTEM_PROMPT } from "../system";
import { defaultModeSlug, modes } from "../../../shared/modes";
import "../../../utils/path";
import { addCustomInstructions } from "../sections/custom-instructions";
// Mock the sections
vi.mock("../sections/modes", () => ({
    getModesSection: vi.fn().mockImplementation(async () => `====\n\nMODES\n\n- Test modes section`),
}));
// Mock the custom instructions
vi.mock("../sections/custom-instructions", () => {
    const addCustomInstructions = vi.fn();
    return {
        addCustomInstructions,
        __setMockImplementation: (impl) => {
            addCustomInstructions.mockImplementation(impl);
        },
    };
});
// Set up default mock implementation
const customInstructionsMock = vi.mocked(await import("../sections/custom-instructions"));
const { __setMockImplementation } = customInstructionsMock;
__setMockImplementation(async (modeCustomInstructions, globalCustomInstructions, _cwd, mode, options) => {
    const sections = [];
    // Add language preference if provided
    if (options?.language) {
        sections.push(`Language Preference:\nYou should always speak and think in the "${options.language}" language.`);
    }
    // Add global instructions first
    if (globalCustomInstructions?.trim()) {
        sections.push(`Global Instructions:\n${globalCustomInstructions.trim()}`);
    }
    // Add mode-specific instructions after
    if (modeCustomInstructions?.trim()) {
        sections.push(`Mode-specific Instructions:\n${modeCustomInstructions}`);
    }
    // Add rules
    const rules = [];
    if (mode) {
        rules.push(`# Rules from .clinerules-${mode}:\nMock mode-specific rules`);
    }
    rules.push(`# Rules from .clinerules:\nMock generic rules`);
    if (rules.length > 0) {
        sections.push(`Rules:\n${rules.join("\n")}`);
    }
    const joinedSections = sections.join("\n\n");
    return joinedSections
        ? `\n====\n\nUSER'S CUSTOM INSTRUCTIONS\n\nThe following additional instructions are provided by the user, and should be followed to the best of your ability without interfering with the TOOL USE guidelines.\n\n${joinedSections}`
        : "";
});
// Mock vscode language
vi.mock("vscode", () => ({
    env: {
        language: "en",
    },
    workspace: {
        workspaceFolders: [{ uri: { fsPath: "/test/path" } }],
        getWorkspaceFolder: vi.fn().mockReturnValue({ uri: { fsPath: "/test/path" } }),
    },
    window: {
        activeTextEditor: undefined,
    },
    EventEmitter: vi.fn().mockImplementation(function () {
        return {
            event: vi.fn(),
            fire: vi.fn(),
            dispose: vi.fn(),
        };
    }),
}));
vi.mock("../../../utils/shell", () => ({
    getShell: () => "/bin/zsh",
}));
// Create a mock ExtensionContext
const mockContext = {
    extensionPath: "/mock/extension/path",
    globalStoragePath: "/mock/storage/path",
    storagePath: "/mock/storage/path",
    logPath: "/mock/log/path",
    subscriptions: [],
    workspaceState: {
        get: () => undefined,
        update: () => Promise.resolve(),
    },
    globalState: {
        get: () => undefined,
        update: () => Promise.resolve(),
        setKeysForSync: () => { },
    },
    extensionUri: { fsPath: "/mock/extension/path" },
    globalStorageUri: { fsPath: "/mock/settings/path" },
    asAbsolutePath: (relativePath) => `/mock/extension/path/${relativePath}`,
    extension: {
        packageJSON: {
            version: "1.0.0",
        },
    },
};
// Instead of extending McpHub, create a mock that implements just what we need
const createMockMcpHub = (withServers = false) => ({
    getServers: () => withServers
        ? [
            {
                name: "test-server",
                disabled: false,
                resources: [{ uri: "test://resource", name: "Test Resource" }],
            },
        ]
        : [],
    getMcpServersPath: async () => "/mock/mcp/path",
    getMcpSettingsFilePath: async () => "/mock/settings/path",
    dispose: async () => { },
    // Add other required public methods with no-op implementations
    restartConnection: async () => { },
    readResource: async () => ({ contents: [] }),
    callTool: async () => ({ content: [] }),
    toggleServerDisabled: async () => { },
    toggleToolAlwaysAllow: async () => { },
    isConnecting: false,
    connections: [],
});
describe("addCustomInstructions", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("should generate correct prompt for architect mode", async () => {
        const prompt = await SYSTEM_PROMPT(mockContext, "/test/path", false, // supportsImages
        undefined, // mcpHub
        undefined, // diffStrategy
        "architect", // mode
        undefined, // customModePrompts
        undefined, // customModes
        undefined, // globalCustomInstructions
        undefined, // experiments
        undefined, // language
        undefined, // rooIgnoreInstructions
        undefined);
        expect(prompt).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/architect-mode-prompt.snap");
    });
    it("should generate correct prompt for ask mode", async () => {
        const prompt = await SYSTEM_PROMPT(mockContext, "/test/path", false, // supportsImages
        undefined, // mcpHub
        undefined, // diffStrategy
        "ask", // mode
        undefined, // customModePrompts
        undefined, // customModes
        undefined, // globalCustomInstructions
        undefined, // experiments
        undefined, // language
        undefined, // rooIgnoreInstructions
        undefined);
        expect(prompt).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/ask-mode-prompt.snap");
    });
    it("should generate the prompt when the MCP hub has no servers", async () => {
        const mockMcpHub = createMockMcpHub(false);
        const prompt = await SYSTEM_PROMPT(mockContext, "/test/path", false, // supportsImages
        mockMcpHub, // mcpHub
        undefined, // diffStrategy
        defaultModeSlug, // mode
        undefined, // customModePrompts
        undefined, // customModes,
        undefined, // globalCustomInstructions
        undefined, // experiments
        undefined, // language
        undefined, // rooIgnoreInstructions
        undefined);
        expect(prompt).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/no-mcp-servers.snap");
    });
    it("should prioritize mode-specific rules for code mode", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/code-mode-rules.snap");
    });
    it("should prioritize mode-specific rules for ask mode", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", modes[2].slug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/ask-mode-rules.snap");
    });
    it("should prioritize mode-specific rules for architect mode", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", modes[1].slug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/architect-mode-rules.snap");
    });
    it("should prioritize mode-specific rules for test engineer mode", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", "test");
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/test-engineer-mode-rules.snap");
    });
    it("should prioritize mode-specific rules for code reviewer mode", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", "review");
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/code-reviewer-mode-rules.snap");
    });
    it("should fall back to generic rules when mode-specific rules not found", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/generic-rules-fallback.snap");
    });
    it("should include preferred language when provided", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", defaultModeSlug, {
            language: "es",
        });
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/with-preferred-language.snap");
    });
    it("should include custom instructions when provided", async () => {
        const instructions = await addCustomInstructions("Custom test instructions", "", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/with-custom-instructions.snap");
    });
    it("should combine all custom instructions", async () => {
        const instructions = await addCustomInstructions("Custom test instructions", "", "/test/path", defaultModeSlug, { language: "fr" });
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/combined-custom-instructions.snap");
    });
    it("should handle undefined mode-specific instructions", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/undefined-mode-instructions.snap");
    });
    it("should trim mode-specific instructions", async () => {
        const instructions = await addCustomInstructions("  Custom mode instructions  ", "", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/trimmed-mode-instructions.snap");
    });
    it("should handle empty mode-specific instructions", async () => {
        const instructions = await addCustomInstructions("", "", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/empty-mode-instructions.snap");
    });
    it("should combine global and mode-specific instructions", async () => {
        const instructions = await addCustomInstructions("Mode-specific instructions", "Global instructions", "/test/path", defaultModeSlug);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/global-and-mode-instructions.snap");
    });
    it("should prioritize mode-specific instructions after global ones", async () => {
        const instructions = await addCustomInstructions("Second instruction", "First instruction", "/test/path", defaultModeSlug);
        const instructionParts = instructions.split("\n\n");
        const globalIndex = instructionParts.findIndex((part) => part.includes("First instruction"));
        const modeSpecificIndex = instructionParts.findIndex((part) => part.includes("Second instruction"));
        expect(globalIndex).toBeLessThan(modeSpecificIndex);
        expect(instructions).toMatchFileSnapshot("./__snapshots__/add-custom-instructions/prioritized-instructions-order.snap");
    });
});
//# sourceMappingURL=add-custom-instructions.spec.js.map