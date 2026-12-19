import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import { existsSync } from "fs";
import * as yaml from "yaml";
import { z } from "zod";
import { safeWriteJson, SKIP_JSON_WRITE } from "../../utils/safeWriteJson";
import { getErrorCode } from "../../utils/errorCode";
import { GlobalFileNames } from "../../shared/globalFileNames";
import { ensureSettingsDirectoryExists } from "../../utils/globalContext";
const McpSettingsFileSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()).nullish() }).passthrough();
export class SimpleInstaller {
    context;
    customModesManager;
    constructor(context, customModesManager) {
        this.context = context;
        this.customModesManager = customModesManager;
    }
    async installItem(item, options) {
        const { target } = options;
        switch (item.type) {
            case "mode":
                return await this.installMode(item, target);
            case "mcp":
                return await this.installMcp(item, target, options);
            default:
                throw new Error(`Unsupported item type: ${item.type}`);
        }
    }
    async installMode(item, target) {
        if (!item.content) {
            throw new Error("Mode item missing content");
        }
        // Modes should always have string content, not array
        if (Array.isArray(item.content)) {
            throw new Error("Mode content should not be an array");
        }
        // If CustomModesManager is available, use importModeWithRules
        if (this.customModesManager) {
            // Transform marketplace content to import format (wrap in customModes array)
            const importData = {
                customModes: [yaml.parse(item.content)],
            };
            const importYaml = yaml.stringify(importData);
            // Call customModesManager.importModeWithRules
            const result = await this.customModesManager.importModeWithRules(importYaml, target);
            if (!result.success) {
                throw new Error(result.error || "Failed to import mode");
            }
            // Return the file path and line number for VS Code to open
            const filePath = await this.getModeFilePath(target);
            // Try to find the line number where the mode was added
            let line;
            try {
                const fileContent = await fs.readFile(filePath, "utf-8");
                const lines = fileContent.split("\n");
                const modeData = yaml.parse(item.content);
                // Find the line containing the slug of the added mode
                if (modeData?.slug) {
                    const slugLineIndex = lines.findIndex((l) => l.includes(`slug: ${modeData.slug}`) || l.includes(`slug: "${modeData.slug}"`));
                    if (slugLineIndex >= 0) {
                        line = slugLineIndex + 1; // Convert to 1-based line number
                    }
                }
            }
            catch {
                // If we can't find the line number, that's okay
            }
            return { filePath, line };
        }
        // Fallback to original implementation if CustomModesManager is not available
        const filePath = await this.getModeFilePath(target);
        const modeData = yaml.parse(item.content);
        // Read existing file or create new structure
        let existingData = { customModes: [] };
        try {
            const existing = await fs.readFile(filePath, "utf-8");
            const parsed = yaml.parse(existing);
            // Ensure we have a valid object with customModes array
            existingData = parsed && typeof parsed === "object" ? parsed : { customModes: [] };
        }
        catch (error) {
            if (error.code === "ENOENT") {
                // File doesn't exist, use default structure - this is fine
                existingData = { customModes: [] };
            }
            else if (error.name === "YAMLParseError" || error.message?.includes("YAML")) {
                // YAML parsing error - don't overwrite the file!
                const fileName = target === "project" ? ".roomodes" : "custom-modes.yaml";
                throw new Error(`Cannot install mode: The ${fileName} file contains invalid YAML. ` +
                    `Please fix the syntax errors in the file before installing new modes.`);
            }
            else {
                // Other unexpected errors - re-throw
                throw error;
            }
        }
        // Ensure customModes array exists
        if (!existingData.customModes) {
            existingData.customModes = [];
        }
        // The content is now a single mode object directly
        if (!modeData.slug) {
            throw new Error("Invalid mode content: mode missing slug");
        }
        // Remove existing mode with same slug if it exists
        existingData.customModes = existingData.customModes.filter((mode) => mode.slug !== modeData.slug);
        // Add the new mode
        existingData.customModes.push(modeData);
        const addedModeIndex = existingData.customModes.length - 1;
        // Write back to file
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const yamlContent = yaml.stringify(existingData, { lineWidth: 0 });
        await fs.writeFile(filePath, yamlContent, "utf-8");
        // Calculate approximate line number where the new mode was added
        let line;
        if (addedModeIndex >= 0) {
            const lines = yamlContent.split("\n");
            // Find the line containing the slug of the added mode
            const addedMode = existingData.customModes[addedModeIndex];
            if (addedMode?.slug) {
                const slugLineIndex = lines.findIndex((l) => l.includes(`slug: ${addedMode.slug}`) || l.includes(`slug: "${addedMode.slug}"`));
                if (slugLineIndex >= 0) {
                    line = slugLineIndex + 1; // Convert to 1-based line number
                }
            }
        }
        return { filePath, line };
    }
    async installMcp(item, target, options) {
        if (!item.content) {
            throw new Error("MCP item missing content");
        }
        // Select the method once, before parsing or substituting values.
        let contentToUse;
        let methodParameters = [];
        if (Array.isArray(item.content)) {
            const override = options?.parameters?._selectedIndex;
            const method = override !== undefined && override >= 0 && override < item.content.length
                ? item.content[override]
                : item.content[options?.selectedIndex ?? 0] || item.content[0];
            contentToUse = method.content;
            methodParameters = method.parameters || [];
        }
        else {
            contentToUse = item.content;
        }
        const itemParameters = item.type === "mcp" ? item.parameters || [] : [];
        const parameters = new Map();
        for (const param of [...itemParameters, ...methodParameters]) {
            const value = options?.parameters?.[param.key];
            if (value !== undefined) {
                parameters.set(`{{${param.key}}}`, String(value));
            }
        }
        const placeholders = new RegExp(Array.from(parameters.keys(), (key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
        // Parse first so parameter data cannot change JSON keys, types, or structure.
        // A callback keeps replacement tokens literal and avoids substituting inserted values again.
        const mcpData = JSON.parse(contentToUse, (_key, value) => typeof value === "string" && parameters.size > 0
            ? value.replace(placeholders, (placeholder) => parameters.get(placeholder))
            : value);
        const filePath = await this.getMcpFilePath(target);
        const serverName = item.id;
        let jsonContent = "";
        // Read the latest settings under the same lock as the write.
        await safeWriteJson(filePath, {}, {
            prettyPrint: true,
            allowedRoot: target === "project" ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath : undefined,
            merge: (existing) => {
                if (existing === null && existsSync(filePath)) {
                    const fileName = target === "project" ? ".roo/mcp.json" : "mcp-settings.json";
                    throw new Error(`Cannot install MCP server: The ${fileName} file contains invalid JSON. ` +
                        "Please fix the syntax errors in the file before installing new servers.");
                }
                const latest = McpSettingsFileSchema.parse(existing ?? {});
                const updated = { ...latest, mcpServers: { ...latest.mcpServers, [serverName]: mcpData } };
                jsonContent = JSON.stringify(updated, null, 2);
                return updated;
            },
        });
        // Calculate approximate line number where the new server was added
        let line;
        if (serverName) {
            const lines = jsonContent.split("\n");
            // Find the line containing the server name
            const serverLineIndex = lines.findIndex((l) => l.includes(`"${serverName}"`));
            if (serverLineIndex >= 0) {
                line = serverLineIndex + 1; // Convert to 1-based line number
            }
        }
        return { filePath, line };
    }
    async removeItem(item, options) {
        const { target } = options;
        switch (item.type) {
            case "mode":
                await this.removeMode(item, target);
                break;
            case "mcp":
                await this.removeMcp(item, target);
                break;
            default:
                throw new Error(`Unsupported item type: ${item.type}`);
        }
    }
    async removeMode(item, _target) {
        if (!this.customModesManager) {
            throw new Error("CustomModesManager is not available");
        }
        // Parse the item content to get the slug
        let content;
        if (Array.isArray(item.content)) {
            // Array of McpInstallationMethod objects - use first method
            content = item.content[0].content;
        }
        else {
            content = item.content || "";
        }
        let modeSlug;
        try {
            const modeData = yaml.parse(content);
            modeSlug = modeData.slug;
        }
        catch {
            throw new Error("Invalid mode content: unable to parse YAML");
        }
        if (!modeSlug) {
            throw new Error("Mode missing slug identifier");
        }
        // Use CustomModesManager to delete the mode configuration
        // This also handles rules folder deletion
        await this.customModesManager.deleteCustomMode(modeSlug, true);
    }
    async removeMcp(item, target) {
        const filePath = await this.getMcpFilePath(target);
        try {
            await fs.access(filePath);
            await safeWriteJson(filePath, {}, {
                prettyPrint: true,
                allowedRoot: target === "project" ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath : undefined,
                merge: (existing) => {
                    const parsed = McpSettingsFileSchema.safeParse(existing);
                    if (!parsed.success)
                        throw new Error("Invalid MCP settings structure: expected an object with an mcpServers object");
                    const latest = parsed.data;
                    if (!latest.mcpServers || !Object.hasOwn(latest.mcpServers, item.id))
                        return SKIP_JSON_WRITE;
                    delete latest.mcpServers[item.id];
                    return latest;
                },
            });
        }
        catch (error) {
            if (getErrorCode(error) !== "ENOENT")
                throw error;
        }
    }
    async getModeFilePath(target) {
        if (target === "project") {
            const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
            if (!workspaceFolder) {
                throw new Error("No workspace folder found");
            }
            return path.join(workspaceFolder.uri.fsPath, ".roomodes");
        }
        else {
            const globalSettingsPath = await ensureSettingsDirectoryExists(this.context);
            return path.join(globalSettingsPath, GlobalFileNames.customModes);
        }
    }
    async getMcpFilePath(target) {
        if (target === "project") {
            const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
            if (!workspaceFolder) {
                throw new Error("No workspace folder found");
            }
            return path.join(workspaceFolder.uri.fsPath, ".roo", "mcp.json");
        }
        else {
            const globalSettingsPath = await ensureSettingsDirectoryExists(this.context);
            return path.join(globalSettingsPath, GlobalFileNames.mcpSettings);
        }
    }
}
//# sourceMappingURL=SimpleInstaller.js.map