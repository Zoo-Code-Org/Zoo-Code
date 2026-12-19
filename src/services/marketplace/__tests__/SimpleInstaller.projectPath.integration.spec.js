import * as fs from "fs/promises";
import * as path from "path";
import { tmpdir } from "os";
import * as vscode from "vscode";
import { SimpleInstaller } from "../SimpleInstaller";
vi.mock("vscode", () => ({ workspace: { workspaceFolders: [] }, Uri: { file: (fsPath) => ({ fsPath }) } }));
// Invariant: JsonWriteMetadata.WorkspaceOnly. Both marketplace writers check the resolved path.
it
    .skipIf(process.platform === "win32")
    .each(["install", "remove"].flatMap((operation) => [true, false].map((inside) => ({ operation, inside }))))("checks $operation through a project symlink, inside=$inside", async ({ operation, inside }) => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), "mcp-install-boundary-"));
    try {
        const workspace = path.join(directory, "workspace");
        await fs.mkdir(path.join(workspace, ".roo"), { recursive: true });
        Object.assign(vscode.workspace, {
            workspaceFolders: [{ uri: vscode.Uri.file(workspace), name: "test", index: 0 }],
        });
        const target = path.join(inside ? workspace : directory, "target.json");
        const before = JSON.stringify({ custom: true, mcpServers: { example: { command: "old" } } });
        await fs.writeFile(target, before);
        await fs.symlink(target, path.join(workspace, ".roo", "mcp.json"));
        // Project operations use the workspace API and do not read the extension context.
        const installer = new SimpleInstaller({});
        const item = {
            id: "example",
            name: "Example",
            description: "Test",
            type: "mcp",
            url: "https://example.com",
            content: '{"command":"new"}',
        };
        const pending = operation === "install"
            ? installer.installItem(item, { target: "project" })
            : installer.removeItem(item, { target: "project" });
        if (!inside) {
            await expect(pending).rejects.toThrow("outside the allowed root");
            expect(await fs.readFile(target, "utf8")).toBe(before);
        }
        else {
            await pending;
            const saved = JSON.parse(await fs.readFile(target, "utf8"));
            expect(saved.custom).toBe(true);
            if (operation === "install")
                expect(saved.mcpServers.example.command).toBe("new");
            else
                expect(saved.mcpServers).not.toHaveProperty("example");
        }
    }
    finally {
        Object.assign(vscode.workspace, { workspaceFolders: [] });
        await fs.rm(directory, { recursive: true, force: true });
    }
});
//# sourceMappingURL=SimpleInstaller.projectPath.integration.spec.js.map