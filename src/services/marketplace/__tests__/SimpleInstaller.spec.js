// npx vitest services/marketplace/__tests__/SimpleInstaller.spec.ts
import { SimpleInstaller } from "../SimpleInstaller";
import * as fs from "fs/promises";
import { existsSync } from "fs";
import { safeWriteJson } from "../../../utils/safeWriteJson";
import * as yaml from "yaml";
import * as os from "os";
import { mcpMarketplaceItemSchema } from "@roo-code/types";
import { z } from "zod";
import * as path from "path";
import { fileExistsAtPath } from "../../../utils/fs";
vi.mock("fs", () => ({ existsSync: vi.fn() }));
vi.mock("fs/promises", () => ({
    access: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    rm: vi.fn(),
}));
// Keep filesystem assertions while applying the lock-held merge to the latest read.
vi.mock("../../../utils/safeWriteJson", () => ({
    SKIP_JSON_WRITE: Symbol.for("skip-json-write-test"),
    safeWriteJson: vi.fn(async (filePath, data, options) => {
        let existing = null;
        try {
            existing = JSON.parse(await fs.readFile(filePath, "utf-8"));
        }
        catch (error) {
            const missing = error && typeof error === "object" && "code" in error && error.code === "ENOENT";
            if (!(error instanceof SyntaxError) && !missing)
                throw error;
        }
        const merged = options?.merge ? options.merge(existing, data) : data;
        if (merged !== Symbol.for("skip-json-write-test"))
            await fs.writeFile(filePath, JSON.stringify(merged), "utf-8");
    }),
}));
vi.mock("os");
vi.mock("vscode", () => ({
    workspace: {
        workspaceFolders: [
            {
                uri: { fsPath: "/test/workspace" },
                name: "test",
                index: 0,
            },
        ],
    },
}));
vi.mock("../../../utils/globalContext");
vi.mock("../../../utils/fs");
const mockFs = vi.mocked(fs);
describe("SimpleInstaller", () => {
    let installer;
    let mockContext;
    let mockCustomModesManager;
    beforeEach(() => {
        mockContext = {};
        mockCustomModesManager = {
            deleteCustomMode: vi.fn().mockResolvedValue(undefined),
            importModeWithRules: vi.fn().mockResolvedValue({ success: true }),
            getCustomModes: vi.fn().mockResolvedValue([]),
        };
        installer = new SimpleInstaller(mockContext, mockCustomModesManager);
        vi.clearAllMocks();
        mockFs.readFile.mockReset();
        vi.mocked(existsSync).mockReturnValue(false);
        // Mock mkdir to always succeed
        mockFs.mkdir.mockResolvedValue(undefined);
        // Mock rm to always succeed
        mockFs.rm.mockResolvedValue(undefined);
        // Mock os.homedir
        vi.mocked(os.homedir).mockReturnValue("/home/user");
        // Mock fileExistsAtPath to return false by default
        vi.mocked(fileExistsAtPath).mockResolvedValue(false);
    });
    describe("installMode", () => {
        const mockModeItem = {
            id: "test-mode",
            name: "Test Mode",
            description: "A test mode for testing",
            type: "mode",
            content: yaml.stringify({
                slug: "test",
                name: "Test Mode",
                roleDefinition: "Test role",
                groups: ["read"],
            }),
        };
        it("should install mode using CustomModesManager", async () => {
            // Mock file not found error for getModeFilePath
            const notFoundError = new Error("File not found");
            notFoundError.code = "ENOENT";
            mockFs.readFile.mockRejectedValueOnce(notFoundError);
            const result = await installer.installItem(mockModeItem, { target: "project" });
            expect(result.filePath).toBe(path.join("/test/workspace", ".roomodes"));
            expect(mockCustomModesManager.importModeWithRules).toHaveBeenCalled();
            // Verify the import was called with correct YAML structure
            const importCall = mockCustomModesManager.importModeWithRules.mock.calls[0];
            const importedYaml = importCall[0];
            const importedData = yaml.parse(importedYaml);
            expect(importedData.customModes).toHaveLength(1);
            expect(importedData.customModes[0].slug).toBe("test");
        });
        it("should handle import failure from CustomModesManager", async () => {
            mockCustomModesManager.importModeWithRules = vi.fn().mockResolvedValue({
                success: false,
                error: "Import failed",
            });
            await expect(installer.installItem(mockModeItem, { target: "project" })).rejects.toThrow("Import failed");
        });
        it("should throw error for array content in mode", async () => {
            const arrayContentMode = {
                ...mockModeItem,
                content: ["content1", "content2"],
            };
            await expect(installer.installItem(arrayContentMode, { target: "project" })).rejects.toThrow("Mode content should not be an array");
        });
        it("should throw error for missing content", async () => {
            const noContentMode = {
                ...mockModeItem,
                content: undefined,
            };
            await expect(installer.installItem(noContentMode, { target: "project" })).rejects.toThrow("Mode item missing content");
        });
        it("should work without CustomModesManager (fallback)", async () => {
            const installerWithoutManager = new SimpleInstaller(mockContext);
            // Mock file not found
            const notFoundError = new Error("File not found");
            notFoundError.code = "ENOENT";
            mockFs.readFile.mockRejectedValueOnce(notFoundError);
            mockFs.writeFile.mockResolvedValueOnce(undefined);
            const result = await installerWithoutManager.installItem(mockModeItem, { target: "project" });
            expect(result.filePath).toBe(path.join("/test/workspace", ".roomodes"));
            expect(mockFs.writeFile).toHaveBeenCalled();
        });
    });
    describe("installMcp", () => {
        const mockMcpItem = {
            id: "test-mcp",
            name: "Test MCP",
            description: "A test MCP server for testing",
            type: "mcp",
            url: "https://example.com/mcp",
            content: JSON.stringify({
                command: "test-server",
                args: ["--test"],
            }),
        };
        // Invariant: McpSettingsWriters.KeepToggle. Each writer uses the locked settings value.
        it.each(["install", "remove"])("keeps a sibling toggle during %s", async (writer) => {
            const before = {
                mcpServers: { sibling: { command: "node", disabled: false }, "test-mcp": { command: "node" } },
            };
            const latest = { mcpServers: { ...before.mcpServers, sibling: { command: "node", disabled: true } } };
            mockFs.readFile.mockResolvedValue(JSON.stringify(before));
            const write = vi.mocked(safeWriteJson).getMockImplementation();
            vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
                mockFs.readFile.mockResolvedValue(JSON.stringify(latest));
                await write(...args);
            });
            if (writer === "install")
                await installer.installItem(mockMcpItem, { target: "project" });
            else
                await installer.removeItem(mockMcpItem, { target: "project" });
            const written = JSON.parse(String(mockFs.writeFile.mock.calls[0][1]));
            expect(written).toMatchObject({ mcpServers: { sibling: { disabled: true } } });
            if (writer === "remove")
                expect(written).not.toHaveProperty("mcpServers.test-mcp");
        });
        it.each([null, undefined])("installs with an empty mcpServers value %s", async (mcpServers) => {
            mockFs.readFile.mockResolvedValue(JSON.stringify({ custom: true, mcpServers }));
            await installer.installItem(mockMcpItem, { target: "project" });
            expect(JSON.parse(String(mockFs.writeFile.mock.calls[0][1]))).toMatchObject({
                custom: true,
                mcpServers: { "test-mcp": { command: "test-server" } },
            });
        });
        it.each(["permission", "malformed", "missing", "absent"])("handles removal with %s settings", async (input) => {
            if (input === "permission")
                mockFs.readFile.mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
            else if (input === "missing")
                mockFs.access.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
            else
                mockFs.readFile.mockResolvedValue(input === "malformed" ? "{" : JSON.stringify({ mcpServers: {} }));
            const removing = installer.removeItem(mockMcpItem, { target: "project" });
            if (input === "permission" || input === "malformed")
                await expect(removing).rejects.toThrow();
            else
                await removing;
            expect(mockFs.writeFile).not.toHaveBeenCalled();
        });
        // Invariant: McpSettingsWriters.RemovedStays. A deleted document cannot restore old siblings.
        it("does not restore an old snapshot when settings disappear before the lock", async () => {
            mockFs.readFile.mockResolvedValue(JSON.stringify({ mcpServers: { old: { command: "node" } } }));
            const write = vi.mocked(safeWriteJson).getMockImplementation();
            vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
                mockFs.readFile.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
                await write(...args);
            });
            await installer.installItem(mockMcpItem, { target: "project" });
            const written = JSON.parse(String(mockFs.writeFile.mock.calls[0][1]));
            expect(written).toMatchObject({ mcpServers: { "test-mcp": { command: "test-server" } } });
            expect(written).not.toHaveProperty("mcpServers.old");
            expect(mockFs.readFile).toHaveBeenCalledTimes(1);
        });
        it("should install MCP when mcp.json file does not exist", async () => {
            const notFoundError = new Error("File not found");
            notFoundError.code = "ENOENT";
            mockFs.readFile.mockRejectedValueOnce(notFoundError);
            mockFs.writeFile.mockResolvedValueOnce(undefined);
            const result = await installer.installItem(mockMcpItem, { target: "project" });
            expect(result.filePath).toBe(path.join("/test/workspace", ".roo", "mcp.json"));
            expect(mockFs.writeFile).toHaveBeenCalled();
            // Verify the written content contains the new server
            const writtenContent = mockFs.writeFile.mock.calls[0][1];
            const writtenData = JSON.parse(writtenContent);
            expect(writtenData.mcpServers["test-mcp"]).toBeDefined();
        });
        it("accepts every bundled MCP template before substitution", async () => {
            const actualFs = await vi.importActual("fs/promises");
            const catalog = z
                .object({ items: z.array(mcpMarketplaceItemSchema) })
                .parse(yaml.parse(await actualFs.readFile(new URL("../../../assets/marketplace/mcps.yml", import.meta.url), "utf8")));
            for (const entry of catalog.items) {
                const methods = Array.isArray(entry.content) ? entry.content : [{ content: entry.content }];
                for (const [index, method] of methods.entries()) {
                    mockFs.readFile.mockResolvedValueOnce('{"mcpServers":{"existing":{"command":"keep"}}}');
                    await installer.installItem({ ...entry, type: "mcp" }, { target: "project", selectedIndex: index });
                    const written = JSON.parse(String(mockFs.writeFile.mock.lastCall?.[1]));
                    expect(written, `${entry.id}, method ${index}`).toEqual({
                        mcpServers: { existing: { command: "keep" }, [entry.id]: JSON.parse(method.content) },
                    });
                }
            }
        });
        it.each([
            ["single template", undefined],
            ["selectedIndex", 1],
            ["parameter selection", 2],
        ])("keeps parameter data inside string values for %s", async (_name, selection) => {
            const template = {
                command: "trusted-server",
                args: ["{{path}}", "{{path}}"],
                env: { TOKEN: "prefix {{api.key}} {{path}} suffix", "{{path}}": "fixed" },
                disabled: false,
                timeout: 60,
                nested: [null, { value: "{{missing}}" }],
            };
            const parameters = [{ name: "Path", key: "path", optional: false }];
            const methodParameters = [{ name: "Token", key: "api.key", optional: false }];
            const item = {
                ...mockMcpItem,
                parameters: selection === undefined ? [...parameters, ...methodParameters] : parameters,
                content: selection === undefined
                    ? JSON.stringify(template)
                    : [
                        { name: "Default", content: '{"command":"other-server"}' },
                        { name: "Selected", content: JSON.stringify(template), parameters: methodParameters },
                    ],
            };
            const payloads = [
                '"], "command": "attacker", "args": ["injected',
                "C:\\Users\\test\\database.sqlite",
                'quotes " and newline\n and tab\t',
                "$& $` $' $$",
                "{{api.key}}",
                "",
            ];
            for (const payload of payloads) {
                mockFs.readFile.mockResolvedValueOnce('{"mcpServers":{"existing":{"command":"keep"}}}');
                await installer.installItem(item, {
                    target: "project",
                    selectedIndex: selection === 1 ? 1 : undefined,
                    parameters: {
                        path: payload,
                        "api.key": payload,
                        ...(selection === 2 ? { _selectedIndex: 1 } : {}),
                    },
                });
                const written = JSON.parse(String(mockFs.writeFile.mock.lastCall?.[1]));
                expect(written).toEqual({
                    mcpServers: {
                        existing: { command: "keep" },
                        "test-mcp": {
                            ...template,
                            args: [payload, payload],
                            env: { TOKEN: `prefix ${payload} ${payload} suffix`, "{{path}}": "fixed" },
                        },
                    },
                });
            }
        });
        it("does not substitute placeholders inserted by an earlier parameter", async () => {
            mockFs.readFile.mockResolvedValueOnce('{"mcpServers":{}}');
            await installer.installItem({
                ...mockMcpItem,
                content: JSON.stringify({ command: "trusted", args: ["{{first}}", "{{second}}"] }),
                parameters: [
                    { name: "First", key: "first", optional: false },
                    { name: "Second", key: "second", optional: false },
                ],
            }, { target: "project", parameters: { first: "{{second}}", second: "literal-second" } });
            const written = JSON.parse(String(mockFs.writeFile.mock.lastCall?.[1]));
            expect(written).toEqual({
                mcpServers: { "test-mcp": { command: "trusted", args: ["{{second}}", "literal-second"] } },
            });
        });
        it.each([
            { key: "a+b", lookalike: "aaab" },
            { key: "[token]", lookalike: "t" },
            { key: "api.key", lookalike: "apiXkey" },
        ])("matches the parameter key $key literally", async ({ key, lookalike }) => {
            mockFs.readFile.mockResolvedValueOnce('{"mcpServers":{}}');
            await installer.installItem({
                ...mockMcpItem,
                content: JSON.stringify({ command: "trusted", args: [`{{${key}}}`, `{{${lookalike}}}`] }),
                parameters: [{ name: "Token", key, optional: false }],
            }, { target: "project", parameters: { [key]: "literal-value" } });
            const written = JSON.parse(String(mockFs.writeFile.mock.lastCall?.[1]));
            expect(written).toEqual({
                mcpServers: { "test-mcp": { command: "trusted", args: ["literal-value", `{{${lookalike}}}`] } },
            });
        });
        it("rejects an invalid template before filesystem access", async () => {
            await expect(installer.installItem({ ...mockMcpItem, content: '{"command":' }, { target: "project" })).rejects.toThrow(SyntaxError);
            expect(mockFs.readFile).not.toHaveBeenCalled();
            expect(mockFs.mkdir).not.toHaveBeenCalled();
            expect(mockFs.writeFile).not.toHaveBeenCalled();
        });
        it.each([
            [-1, -1, "first"],
            [-1, 0, "first"],
            [-1, 1, "second"],
            [-1, 99, "first"],
            [0, -1, "first"],
            [0, 0, "first"],
            [0, 1, "second"],
            [0, 99, "first"],
            [1, -1, "second"],
            [1, 0, "first"],
            [1, 1, "second"],
            [1, 99, "second"],
            [99, -1, "first"],
            [99, 0, "first"],
            [99, 1, "second"],
            [99, 99, "first"],
        ])("selects method %s with override %s as %s", async (selectedIndex, override, expected) => {
            mockFs.readFile.mockResolvedValueOnce('{"mcpServers":{}}');
            await installer.installItem({
                ...mockMcpItem,
                content: [
                    { name: "First", content: '{"command":"first","args":["{{token}}"]}' },
                    { name: "Second", content: '{"command":"second","args":["{{token}}"]}' },
                ],
                parameters: [{ name: "Token", key: "token", optional: false }],
            }, { target: "project", selectedIndex, parameters: { _selectedIndex: override, token: "value" } });
            const written = JSON.parse(String(mockFs.writeFile.mock.lastCall?.[1]));
            expect(written).toEqual({ mcpServers: { "test-mcp": { command: expected, args: ["value"] } } });
        });
        it("preserves a prototype-named template key as data", async () => {
            mockFs.readFile.mockResolvedValueOnce('{"mcpServers":{}}');
            await installer.installItem({
                ...mockMcpItem,
                content: '{"command":"trusted","env":{"__proto__":"{{token}}","{{token}}":"fixed"}}',
                parameters: [{ name: "Token", key: "token", optional: false }],
            }, { target: "project", parameters: { token: "value" } });
            const written = JSON.parse(String(mockFs.writeFile.mock.lastCall?.[1]));
            expect(written).toEqual({
                mcpServers: {
                    "test-mcp": { command: "trusted", env: { ["__proto__"]: "value", "{{token}}": "fixed" } },
                },
            });
        });
        it("should throw error when mcp.json contains invalid JSON", async () => {
            const invalidJson = '{ "mcpServers": { invalid json';
            mockFs.readFile.mockResolvedValueOnce(invalidJson);
            vi.mocked(existsSync).mockReturnValue(true);
            await expect(installer.installItem(mockMcpItem, { target: "project" })).rejects.toThrow("Cannot install MCP server: The .roo/mcp.json file contains invalid JSON");
            // Should NOT write to file
            expect(mockFs.writeFile).not.toHaveBeenCalled();
        });
        it("should install MCP when mcp.json contains valid JSON", async () => {
            const existingContent = JSON.stringify({
                mcpServers: {
                    "existing-server": { command: "existing", args: [] },
                },
            });
            mockFs.readFile.mockResolvedValueOnce(existingContent);
            mockFs.writeFile.mockResolvedValueOnce(undefined);
            await installer.installItem(mockMcpItem, { target: "project" });
            const writtenContent = mockFs.writeFile.mock.calls[0][1];
            const writtenData = JSON.parse(writtenContent);
            // Should contain both existing and new server
            expect(Object.keys(writtenData.mcpServers)).toHaveLength(2);
            expect(writtenData.mcpServers["existing-server"]).toBeDefined();
            expect(writtenData.mcpServers["test-mcp"]).toBeDefined();
        });
    });
    describe("removeMode", () => {
        const mockModeItem = {
            id: "test-mode",
            name: "Test Mode",
            description: "A test mode for testing",
            type: "mode",
            content: yaml.stringify({
                slug: "test",
                name: "Test Mode",
                roleDefinition: "Test role",
                groups: ["read"],
            }),
        };
        it("should use CustomModesManager to delete mode and clean up rules folder", async () => {
            // Mock that the mode exists with project source
            vi.mocked(mockCustomModesManager.getCustomModes).mockResolvedValueOnce([
                { slug: "test", name: "Test Mode", source: "project" },
            ]);
            await installer.removeItem(mockModeItem, { target: "project" });
            // Should call deleteCustomMode with fromMarketplace flag set to true
            expect(mockCustomModesManager.deleteCustomMode).toHaveBeenCalledWith("test", true);
            // The rules folder deletion is now handled by CustomModesManager, not SimpleInstaller
            expect(fileExistsAtPath).not.toHaveBeenCalled();
            expect(mockFs.rm).not.toHaveBeenCalled();
        });
        it("should handle global mode removal with rules cleanup", async () => {
            // Mock that the mode exists with global source
            vi.mocked(mockCustomModesManager.getCustomModes).mockResolvedValueOnce([
                { slug: "test", name: "Test Mode", source: "global" },
            ]);
            await installer.removeItem(mockModeItem, { target: "global" });
            // Should call deleteCustomMode with fromMarketplace flag set to true
            expect(mockCustomModesManager.deleteCustomMode).toHaveBeenCalledWith("test", true);
            // The rules folder deletion is now handled by CustomModesManager, not SimpleInstaller
            expect(fileExistsAtPath).not.toHaveBeenCalled();
            expect(mockFs.rm).not.toHaveBeenCalled();
        });
        it("should handle case when rules folder does not exist", async () => {
            // Mock that the mode exists
            vi.mocked(mockCustomModesManager.getCustomModes).mockResolvedValueOnce([
                { slug: "test", name: "Test Mode", source: "project" },
            ]);
            await installer.removeItem(mockModeItem, { target: "project" });
            // Should call deleteCustomMode with fromMarketplace flag set to true
            expect(mockCustomModesManager.deleteCustomMode).toHaveBeenCalledWith("test", true);
            // The rules folder deletion is now handled by CustomModesManager, not SimpleInstaller
            expect(fileExistsAtPath).not.toHaveBeenCalled();
            expect(mockFs.rm).not.toHaveBeenCalled();
        });
        it("should throw error if deleteCustomMode fails", async () => {
            // Mock that the mode exists
            vi.mocked(mockCustomModesManager.getCustomModes).mockResolvedValueOnce([
                { slug: "test", name: "Test Mode", source: "project" },
            ]);
            // Mock that deleteCustomMode fails
            mockCustomModesManager.deleteCustomMode = vi.fn().mockRejectedValueOnce(new Error("Permission denied"));
            // Should throw the error from deleteCustomMode
            await expect(installer.removeItem(mockModeItem, { target: "project" })).rejects.toThrow("Permission denied");
            expect(mockCustomModesManager.deleteCustomMode).toHaveBeenCalledWith("test", true);
        });
        it("should handle mode not found in custom modes list", async () => {
            // Mock that the mode doesn't exist in the list
            vi.mocked(mockCustomModesManager.getCustomModes).mockResolvedValueOnce([]);
            await installer.removeItem(mockModeItem, { target: "project" });
            expect(mockCustomModesManager.deleteCustomMode).toHaveBeenCalledWith("test", true);
            // Should not attempt to delete rules folder
            expect(fileExistsAtPath).not.toHaveBeenCalled();
            expect(mockFs.rm).not.toHaveBeenCalled();
        });
        it("should throw error when mode content is invalid YAML", async () => {
            const invalidModeItem = {
                ...mockModeItem,
                content: "invalid: yaml: content: {",
            };
            await expect(installer.removeItem(invalidModeItem, { target: "project" })).rejects.toThrow("Invalid mode content: unable to parse YAML");
            expect(mockCustomModesManager.deleteCustomMode).not.toHaveBeenCalled();
        });
        it("should throw error when mode has no slug", async () => {
            const noSlugModeItem = {
                ...mockModeItem,
                content: yaml.stringify({
                    name: "Test Mode",
                    roleDefinition: "Test role",
                    groups: ["read"],
                }),
            };
            await expect(installer.removeItem(noSlugModeItem, { target: "project" })).rejects.toThrow("Mode missing slug identifier");
            expect(mockCustomModesManager.deleteCustomMode).not.toHaveBeenCalled();
        });
        it("should handle array content format", async () => {
            const arrayContentItem = {
                ...mockModeItem,
                content: [
                    {
                        content: yaml.stringify({
                            slug: "test-array",
                            name: "Test Array Mode",
                            roleDefinition: "Test role",
                            groups: ["read"],
                        }),
                    },
                ],
            };
            await installer.removeItem(arrayContentItem, { target: "project" });
            expect(mockCustomModesManager.deleteCustomMode).toHaveBeenCalledWith("test-array", true);
        });
        it("should throw error when CustomModesManager is not available", async () => {
            const installerWithoutManager = new SimpleInstaller(mockContext);
            await expect(installerWithoutManager.removeItem(mockModeItem, { target: "project" })).rejects.toThrow("CustomModesManager is not available");
        });
    });
});
//# sourceMappingURL=SimpleInstaller.spec.js.map