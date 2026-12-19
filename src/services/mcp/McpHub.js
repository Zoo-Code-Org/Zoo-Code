import * as fs from "fs/promises";
import * as path from "path";
import { EventEmitter } from "node:events";
import * as vscode from "vscode";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import ReconnectingEventSource from "reconnecting-eventsource";
import { CallToolResultSchema, ListResourcesResultSchema, ListResourceTemplatesResultSchema, ListToolsResultSchema, ReadResourceResultSchema, } from "@modelcontextprotocol/sdk/types.js";
import { Mutex } from "async-mutex";
import chokidar from "chokidar";
import delay from "delay";
import deepEqual from "fast-deep-equal";
import { z } from "zod";
import { t } from "../../i18n";
import { GlobalFileNames } from "../../shared/globalFileNames";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { fileExistsAtPath } from "../../utils/fs";
import { OAUTH_FLOW_TIMEOUT_MS, OAUTH_TOKEN_RETRY_BASE_DELAY_MS, OAUTH_TOKEN_RETRY_MAX_ATTEMPTS, OAUTH_TOKEN_RETRY_MAX_DELAY_MS, TOKEN_EXPIRY_BUFFER_MS, } from "./constants";
import { McpOAuthFlow } from "./McpOAuthFlow";
import { McpOAuthClientProvider, UnsafeOAuthEndpointError } from "./McpOAuthClientProvider";
import { arePathsEqual, getWorkspacePath } from "../../utils/path";
import { injectVariables } from "../../utils/config";
import { safeWriteJson, SKIP_JSON_WRITE } from "../../utils/safeWriteJson";
import { sanitizeMcpName, toolNamesMatch } from "../../utils/mcp-name";
import { ToolRouter } from "../tools/ToolRouter";
// Enum for disable reasons
export var DisableReason;
(function (DisableReason) {
    DisableReason["MCP_DISABLED"] = "mcpDisabled";
    DisableReason["SERVER_DISABLED"] = "serverDisabled";
})(DisableReason || (DisableReason = {}));
// Base configuration schema for common settings
const BaseConfigSchema = z.object({
    disabled: z.boolean().optional(),
    timeout: z.number().min(1).max(3600).optional().default(60),
    alwaysAllow: z.array(z.string()).default([]),
    watchPaths: z.array(z.string()).optional(), // paths to watch for changes and restart server
    disabledTools: z.array(z.string()).default([]),
});
// Custom error messages for better user feedback
const typeErrorMessage = "Server type must be 'stdio', 'sse', or 'streamable-http'";
const stdioFieldsErrorMessage = "For 'stdio' type servers, you must provide a 'command' field and can optionally include 'args' and 'env'";
const sseFieldsErrorMessage = "For 'sse' type servers, you must provide a 'url' field and can optionally include 'headers'";
const streamableHttpFieldsErrorMessage = "For 'streamable-http' type servers, you must provide a 'url' field and can optionally include 'headers' and 'oauth'";
const mixedFieldsErrorMessage = "Cannot mix 'stdio' and ('sse' or 'streamable-http') fields. For 'stdio' use 'command', 'args', and 'env'. For 'sse'/'streamable-http' use 'url' and 'headers'";
const missingFieldsErrorMessage = "Server configuration must include either 'command' (for stdio) or 'url' (for sse/streamable-http) and a corresponding 'type' if 'url' is used.";
// Helper function to create a refined schema with better error messages
const createServerTypeSchema = () => {
    return z.union([
        // Stdio config (has command field)
        BaseConfigSchema.extend({
            type: z.enum(["stdio"]).optional(),
            command: z.string().min(1, "Command cannot be empty"),
            args: z.array(z.string()).optional(),
            cwd: z.string().default(() => vscode.workspace.workspaceFolders?.at(0)?.uri.fsPath ?? process.cwd()),
            env: z.record(z.string(), z.string()).optional(),
            // Ensure no SSE fields are present
            url: z.undefined().optional(),
            headers: z.undefined().optional(),
            oauth: z.undefined().optional(),
        })
            .transform((data) => ({
            ...data,
            type: "stdio",
        }))
            .refine((data) => data.type === undefined || data.type === "stdio", { message: typeErrorMessage }),
        // SSE config (has url field)
        BaseConfigSchema.extend({
            type: z.enum(["sse"]).optional(),
            url: z.string().url("URL must be a valid URL format"),
            headers: z.record(z.string(), z.string()).optional(),
            oauth: z.undefined().optional(),
            // Ensure no stdio fields are present
            command: z.undefined().optional(),
            args: z.undefined().optional(),
            env: z.undefined().optional(),
        })
            .transform((data) => ({
            ...data,
            type: "sse",
        }))
            .refine((data) => data.type === undefined || data.type === "sse", { message: typeErrorMessage }),
        // StreamableHTTP config (has url field)
        BaseConfigSchema.extend({
            type: z.enum(["streamable-http"]).optional(),
            url: z.string().url("URL must be a valid URL format"),
            headers: z.record(z.string(), z.string()).optional(),
            oauth: z
                .object({
                clientId: z.string().min(1, "OAuth clientId cannot be empty"),
                scope: z.string().optional(),
                redirectUri: z.string().url("OAuth redirectUri must be a valid URL").optional(),
                resource: z.union([z.literal("auto"), z.literal(false), z.string().url()]).optional(),
            })
                .optional(),
            // Ensure no stdio fields are present
            command: z.undefined().optional(),
            args: z.undefined().optional(),
            env: z.undefined().optional(),
        })
            .transform((data) => ({
            ...data,
            type: "streamable-http",
        }))
            .refine((data) => data.type === undefined || data.type === "streamable-http", {
            message: typeErrorMessage,
        }),
    ]);
};
// Server configuration schema with automatic type inference and validation
export const ServerConfigSchema = createServerTypeSchema();
// Settings schema
const McpSettingsSchema = z.object({
    mcpServers: z.record(z.string(), ServerConfigSchema),
});
// Writers preserve fields that this extension does not read.
const McpSettingsDocumentSchema = z
    .object({
    mcpServers: z.record(z.string(), z.record(z.string(), z.unknown())),
})
    .passthrough();
export class McpHub {
    serverListEvents = new EventEmitter();
    serverListKey;
    onServerListChanged(listener) {
        const safeListener = () => {
            try {
                void Promise.resolve(listener()).catch((error) => {
                    console.error("[McpHub] Server-list change listener failed:", error);
                });
            }
            catch (error) {
                console.error("[McpHub] Server-list change listener failed:", error);
            }
        };
        this.serverListEvents.on("changed", safeListener);
        return {
            dispose: () => {
                this.serverListEvents.off("changed", safeListener);
            },
        };
    }
    providerRef;
    disposables = [];
    settingsWatcher;
    fileWatchers = new Map();
    projectMcpWatcher;
    isDisposed = false;
    connections = [];
    isConnecting = false;
    refCount = 0; // Reference counter for active clients
    configChangeDebounceTimers = new Map();
    configLocks = { global: new Mutex(), project: new Mutex() };
    sanitizedNameRegistry = new Map();
    initializationPromise;
    secretStorage;
    oauthFlows = new Map();
    connectionRemovals = new Map();
    serverToggleLocks = new Map();
    refreshRun;
    refreshAgain = false;
    /** Rejected-token retries by server and source. A successful tool call or a user restart clears the count. */
    oauthTokenRetries = new Map();
    constructor(provider, secretStorage) {
        this.providerRef = new WeakRef(provider);
        this.disposables.push(ToolRouter.getInstance().registerHub(this));
        if (secretStorage) {
            this.secretStorage = secretStorage;
        }
        void this.watchMcpSettingsFile().catch((error) => {
            console.error("[McpHub] Failed to watch MCP settings file:", error);
        });
        this.watchProjectMcpFile().catch(console.error);
        this.setupWorkspaceFoldersWatcher();
        this.initializationPromise = Promise.all([
            this.withConfigOperation("global", () => this.initializeMcpServers("global")),
            this.withConfigOperation("project", () => this.initializeMcpServers("project")),
        ]).then(() => { });
    }
    /**
     * Waits until all MCP servers have finished their initial connection attempts.
     * Each server individually handles its own timeout, so this will not block indefinitely.
     */
    async waitUntilReady() {
        await this.initializationPromise;
    }
    /**
     * Registers a client (e.g., ClineProvider) using this hub.
     * Increments the reference count.
     */
    registerClient() {
        this.refCount++;
    }
    /**
     * Unregisters a client. Decrements the reference count.
     * If the count reaches zero, disposes the hub.
     */
    async unregisterClient() {
        this.refCount--;
        if (this.refCount <= 0) {
            console.log("McpHub: Last client unregistered. Disposing hub.");
            await this.dispose();
        }
    }
    /**
     * Validates and normalizes server configuration
     * @param config The server configuration to validate
     * @param serverName Optional server name for error messages
     * @returns The validated configuration
     * @throws Error if the configuration is invalid
     */
    validateServerConfig(config, serverName) {
        // Detect configuration issues before validation
        const hasStdioFields = config.command !== undefined;
        const hasUrlFields = config.url !== undefined; // Covers sse and streamable-http
        // Check for mixed fields (stdio vs url-based)
        if (hasStdioFields && hasUrlFields) {
            throw new Error(mixedFieldsErrorMessage);
        }
        // Infer type for stdio if not provided
        if (!config.type && hasStdioFields) {
            config.type = "stdio";
        }
        // For url-based configs, type must be provided by the user
        if (hasUrlFields && !config.type) {
            throw new Error("Configuration with 'url' must explicitly specify 'type' as 'sse' or 'streamable-http'.");
        }
        // Validate type if provided
        if (config.type && !["stdio", "sse", "streamable-http"].includes(config.type)) {
            throw new Error(typeErrorMessage);
        }
        // Check for type/field mismatch
        if (config.type === "stdio" && !hasStdioFields) {
            throw new Error(stdioFieldsErrorMessage);
        }
        if (config.type === "sse" && !hasUrlFields) {
            throw new Error(sseFieldsErrorMessage);
        }
        if (config.type === "streamable-http" && !hasUrlFields) {
            throw new Error(streamableHttpFieldsErrorMessage);
        }
        // If neither command nor url is present (type alone is not enough)
        if (!hasStdioFields && !hasUrlFields) {
            throw new Error(missingFieldsErrorMessage);
        }
        // Validate the config against the schema
        try {
            return ServerConfigSchema.parse(config);
        }
        catch (validationError) {
            if (validationError instanceof z.ZodError) {
                // Extract and format validation errors
                const errorMessages = validationError.issues
                    .map((err) => `${err.path.join(".")}: ${err.message}`)
                    .join("; ");
                throw new Error(serverName
                    ? `Invalid configuration for server "${serverName}": ${errorMessages}`
                    : `Invalid server configuration: ${errorMessages}`);
            }
            throw validationError;
        }
    }
    /**
     * Formats and displays error messages to the user
     * @param message The error message prefix
     * @param error The error object
     */
    showErrorMessage(message, error) {
        console.error(`${message}:`, error);
    }
    setupWorkspaceFoldersWatcher() {
        // Skip if test environment is detected
        if (process.env.NODE_ENV === "test") {
            return;
        }
        this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(async () => {
            await this.updateProjectMcpServers();
            await this.watchProjectMcpFile();
        }));
    }
    /**
     * Debounced wrapper for handling config file changes
     */
    debounceConfigChange(filePath, source) {
        const key = `${source}-${filePath}`;
        // Clear existing timer if any
        const existingTimer = this.configChangeDebounceTimers.get(key);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }
        // Set new timer
        const timer = setTimeout(async () => {
            this.configChangeDebounceTimers.delete(key);
            await this.handleConfigFileChange(filePath, source);
        }, 500); // 500ms debounce
        this.configChangeDebounceTimers.set(key, timer);
    }
    /**
     * Serializes watcher applies and local writes for each settings source.
     * A watcher holds this queue through connection setup. Same-source edits, disables,
     * and deletions wait for setup to finish or time out, so an older apply cannot restore them.
     */
    withConfigOperation(source, operation) {
        const queuedAt = Date.now();
        return this.configLocks[source].runExclusive(async () => {
            const waited = Date.now() - queuedAt;
            if (waited >= 1000)
                console.info(`[MCP] ${source} settings operation waited ${waited} ms for connection setup or a prior edit`);
            await operation();
        });
    }
    handleConfigFileChange(filePath, source) {
        return this.withConfigOperation(source, () => this.applyConfigFileChange(filePath, source));
    }
    async applyConfigFileChange(filePath, source) {
        try {
            const content = await fs.readFile(filePath, "utf-8");
            let config;
            try {
                config = JSON.parse(content);
            }
            catch (parseError) {
                const errorMessage = t("mcp:errors.invalid_settings_syntax");
                console.error(errorMessage, parseError);
                vscode.window.showErrorMessage(errorMessage);
                return;
            }
            const result = McpSettingsSchema.safeParse(config);
            if (!result.success) {
                const errorMessages = result.error.issues
                    .map((err) => `${err.path.join(".")}: ${err.message}`)
                    .join("\n");
                console.error(t("mcp:errors.invalid_settings_validation", { errorMessages }));
                vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }));
                return;
            }
            await this.updateServerConnections(result.data.mcpServers || {}, source);
        }
        catch (error) {
            // Check if the error is because the file doesn't exist
            if (error.code === "ENOENT" && source === "project") {
                // File was deleted, clean up project MCP servers
                await this.cleanupProjectMcpServers();
                await this.notifyWebviewOfServerChanges();
                vscode.window.showInformationMessage(t("mcp:info.project_config_deleted"));
            }
            else {
                this.showErrorMessage(t("mcp:errors.failed_update_project"), error);
            }
        }
    }
    async watchProjectMcpFile() {
        // Skip if test environment is detected or VSCode APIs are not available
        if (process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
            return;
        }
        // Clean up existing project MCP watcher if it exists
        if (this.projectMcpWatcher) {
            this.projectMcpWatcher.dispose();
            this.projectMcpWatcher = undefined;
        }
        if (!vscode.workspace.workspaceFolders?.length) {
            return;
        }
        const workspaceFolder = this.providerRef.deref()?.cwd ?? getWorkspacePath();
        const projectMcpPattern = new vscode.RelativePattern(workspaceFolder, ".roo/mcp.json");
        // Create a file system watcher for the project MCP file pattern
        this.projectMcpWatcher = vscode.workspace.createFileSystemWatcher(projectMcpPattern);
        // Watch for file changes
        const changeDisposable = this.projectMcpWatcher.onDidChange((uri) => {
            this.debounceConfigChange(uri.fsPath, "project");
        });
        // Watch for file creation
        const createDisposable = this.projectMcpWatcher.onDidCreate((uri) => {
            this.debounceConfigChange(uri.fsPath, "project");
        });
        // Watch for file deletion
        const deleteDisposable = this.projectMcpWatcher.onDidDelete(async () => {
            // Clean up all project MCP servers when the file is deleted
            await this.withConfigOperation("project", async () => {
                await this.cleanupProjectMcpServers();
                await this.notifyWebviewOfServerChanges();
            });
            vscode.window.showInformationMessage(t("mcp:info.project_config_deleted"));
        });
        this.disposables.push(vscode.Disposable.from(changeDisposable, createDisposable, deleteDisposable, this.projectMcpWatcher));
    }
    async updateProjectMcpServers() {
        const projectMcpPath = await this.getProjectMcpPath();
        if (projectMcpPath)
            await this.handleConfigFileChange(projectMcpPath, "project");
    }
    async cleanupProjectMcpServers() {
        // Disconnect and remove all project MCP servers
        const projectConnections = this.connections.filter((conn) => conn.server.source === "project");
        for (const conn of projectConnections) {
            await this.deleteConnection(conn.server.name, "project");
        }
        // Clear project servers from the connections list
        await this.updateServerConnections({}, "project", false);
    }
    getServers() {
        // Only return enabled servers, deduplicating by name with project servers taking priority
        const enabledConnections = this.connections.filter((conn) => !conn.server.disabled);
        // Deduplicate by server name: project servers take priority over global servers
        const serversByName = new Map();
        for (const conn of enabledConnections) {
            const existing = serversByName.get(conn.server.name);
            if (!existing) {
                serversByName.set(conn.server.name, conn.server);
            }
            else if (conn.server.source === "project" && existing.source !== "project") {
                // Project server overrides global server with the same name
                serversByName.set(conn.server.name, conn.server);
            }
            // If existing is project and current is global, keep existing (project wins)
        }
        return Array.from(serversByName.values());
    }
    getAllServers() {
        // Return all servers regardless of state
        return this.connections.map((conn) => conn.server);
    }
    async getMcpServersPath() {
        const provider = this.providerRef.deref();
        if (!provider) {
            throw new Error("Provider not available");
        }
        const mcpServersPath = await provider.ensureMcpServersDirectoryExists();
        return mcpServersPath;
    }
    async getMcpSettingsFilePath() {
        const provider = this.providerRef.deref();
        if (!provider) {
            throw new Error("Provider not available");
        }
        const mcpSettingsFilePath = path.join(await provider.ensureSettingsDirectoryExists(), GlobalFileNames.mcpSettings);
        const fileExists = await fileExistsAtPath(mcpSettingsFilePath);
        if (!fileExists) {
            // Create the default settings file under the advisory lock. The merge
            // callback preserves any config a concurrent process wrote between the
            // existence check above and the locked read, instead of blindly
            // truncating it (see #1371).
            await safeWriteJson(mcpSettingsFilePath, { mcpServers: {} }, {
                prettyPrint: true,
                merge: (existing) => {
                    const parsed = existing;
                    // Arrays satisfy `typeof === "object"` but are not a valid
                    // mcpServers map; preserve only a plain object, otherwise the
                    // file would be rewritten with a value McpSettingsSchema
                    // rejects on the next load.
                    if (parsed &&
                        parsed.mcpServers &&
                        !Array.isArray(parsed.mcpServers) &&
                        typeof parsed.mcpServers === "object") {
                        return existing;
                    }
                    return { mcpServers: {} };
                },
            });
        }
        return mcpSettingsFilePath;
    }
    async watchMcpSettingsFile() {
        // Skip if test environment is detected or VSCode APIs are not available
        if (process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
            return;
        }
        // Clean up existing settings watcher if it exists
        if (this.settingsWatcher) {
            this.settingsWatcher.dispose();
            this.settingsWatcher = undefined;
        }
        const settingsPath = await this.getMcpSettingsFilePath();
        const settingsPattern = new vscode.RelativePattern(path.dirname(settingsPath), path.basename(settingsPath));
        // Create a file system watcher for the global MCP settings file
        this.settingsWatcher = vscode.workspace.createFileSystemWatcher(settingsPattern);
        // Watch for file changes
        const changeDisposable = this.settingsWatcher.onDidChange((uri) => {
            if (arePathsEqual(uri.fsPath, settingsPath)) {
                this.debounceConfigChange(settingsPath, "global");
            }
        });
        // Watch for file creation
        const createDisposable = this.settingsWatcher.onDidCreate((uri) => {
            if (arePathsEqual(uri.fsPath, settingsPath)) {
                this.debounceConfigChange(settingsPath, "global");
            }
        });
        this.disposables.push(vscode.Disposable.from(changeDisposable, createDisposable, this.settingsWatcher));
    }
    async initializeMcpServers(source) {
        try {
            const configPath = source === "global" ? await this.getMcpSettingsFilePath() : await this.getProjectMcpPath();
            if (!configPath) {
                return;
            }
            const content = await fs.readFile(configPath, "utf-8");
            const config = JSON.parse(content);
            const result = McpSettingsSchema.safeParse(config);
            if (result.success) {
                // Pass all servers including disabled ones - they'll be handled in updateServerConnections
                await this.updateServerConnections(result.data.mcpServers || {}, source, false);
            }
            else {
                const errorMessages = result.error.issues
                    .map((err) => `${err.path.join(".")}: ${err.message}`)
                    .join("\n");
                console.error(`Invalid ${source} MCP settings format:`, errorMessages);
                vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }));
                if (source === "global") {
                    // Still try to connect with the raw config, but show warnings
                    try {
                        await this.updateServerConnections(config.mcpServers || {}, source, false);
                    }
                    catch (error) {
                        this.showErrorMessage(`Failed to initialize ${source} MCP servers with raw config`, error);
                    }
                }
            }
        }
        catch (error) {
            if (error instanceof SyntaxError) {
                const errorMessage = t("mcp:errors.invalid_settings_syntax");
                console.error(errorMessage, error);
                vscode.window.showErrorMessage(errorMessage);
            }
            else {
                this.showErrorMessage(`Failed to initialize ${source} MCP servers`, error);
            }
        }
    }
    // Get project-level MCP configuration path
    async getProjectMcpPath() {
        const workspacePath = this.providerRef.deref()?.cwd ?? getWorkspacePath();
        const projectMcpDir = path.join(workspacePath, ".roo");
        const projectMcpPath = path.join(projectMcpDir, "mcp.json");
        try {
            await fs.access(projectMcpPath);
            return projectMcpPath;
        }
        catch {
            return null;
        }
    }
    /**
     * Creates a disconnected row for a disabled or stopped server.
     * @param name The server name
     * @param config The server configuration
     * @param source The source of the server (global or project)
     * @param reason The optional reason for disabling the server
     * @returns A placeholder DisconnectedMcpConnection object
     */
    createPlaceholderConnection(name, config, source, reason) {
        return {
            type: "disconnected",
            server: {
                name,
                config: JSON.stringify(config),
                status: "disconnected",
                disabled: reason === DisableReason.SERVER_DISABLED ? true : config.disabled,
                source,
                projectPath: source === "project" ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath : undefined,
                errorHistory: [],
            },
            client: null,
            transport: null,
        };
    }
    /**
     * Checks if MCP is globally enabled
     * @returns Promise<boolean> indicating if MCP is enabled
     */
    async isMcpEnabled() {
        const provider = this.providerRef.deref();
        if (!provider) {
            return true; // Default to enabled if provider is not available
        }
        const state = await provider.getState();
        return state.mcpEnabled ?? true;
    }
    async expandServerConfig(config) {
        return injectVariables(config, {
            env: process.env,
            workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
        });
    }
    async connectToServer(name, config, source = "global", preservedFlow) {
        // A later removal also cancels setup before a connection exists.
        const removal = this.deleteConnection(name, source, preservedFlow);
        const revision = this.connectionRemovals.get(connectionKey(name, source));
        const isCurrentAttempt = () => !this.isDisposed &&
            preservedFlow?.phase !== "ended" &&
            this.connectionRemovals.get(connectionKey(name, source)) === revision;
        await removal;
        if (!isCurrentAttempt())
            return;
        // Register the sanitized name for O(1) lookup
        const sanitizedName = sanitizeMcpName(name);
        this.sanitizedNameRegistry.set(sanitizedName, name);
        // Check if MCP is globally enabled
        const mcpEnabled = await this.isMcpEnabled();
        if (!isCurrentAttempt())
            return;
        if (!mcpEnabled) {
            // Still create a connection object to track the server, but don't actually connect
            const connection = this.createPlaceholderConnection(name, config, source, DisableReason.MCP_DISABLED);
            this.connections.push(connection);
            return;
        }
        // Skip connecting to disabled servers
        if (config.disabled) {
            // Still create a connection object to track the server, but don't actually connect
            const connection = this.createPlaceholderConnection(name, config, source, DisableReason.SERVER_DISABLED);
            this.connections.push(connection);
            return;
        }
        // Set up file watchers for enabled servers
        this.setupFileWatcher(name, config, source);
        let pendingAuthProvider;
        try {
            const client = new Client({
                name: "Roo Code",
                version: this.providerRef.deref()?.context.extension?.packageJSON?.version ?? "1.0.0",
            }, {
                capabilities: {},
            });
            let transport;
            let skippedOAuthDiscovery = false;
            let streamableHttpAuthProvider;
            // Inject variables to the config (environment, magic variables,...)
            const configInjected = await this.expandServerConfig(config);
            if (configInjected.type === "stdio") {
                // On Windows, wrap commands with cmd.exe to handle non-exe executables like npx.ps1
                // This is necessary for node version managers (fnm, nvm-windows, volta) that implement
                // commands as PowerShell scripts rather than executables.
                // Note: This adds a small overhead as commands go through an additional shell layer.
                const isWindows = process.platform === "win32";
                // Check if command is already cmd.exe to avoid double-wrapping
                const isAlreadyWrapped = configInjected.command.toLowerCase() === "cmd.exe" || configInjected.command.toLowerCase() === "cmd";
                const command = isWindows && !isAlreadyWrapped ? "cmd.exe" : configInjected.command;
                const args = isWindows && !isAlreadyWrapped
                    ? ["/c", configInjected.command, ...(configInjected.args || [])]
                    : configInjected.args;
                transport = new StdioClientTransport({
                    command,
                    args,
                    cwd: configInjected.cwd,
                    env: {
                        ...getDefaultEnvironment(),
                        ...(configInjected.env || {}),
                    },
                    stderr: "pipe",
                });
                // Set up stdio specific error handling
                transport.onerror = async (error) => {
                    console.error(`Transport error for "${name}":`, error);
                    const connection = this.findTransportConnection(name, source, transport);
                    if (!connection)
                        return;
                    connection.server.status = "disconnected";
                    this.appendErrorMessage(connection, error);
                    await this.notifyWebviewOfServerChanges();
                };
                transport.onclose = async () => {
                    const connection = this.findTransportConnection(name, source, transport);
                    if (!connection)
                        return;
                    connection.server.status = "disconnected";
                    await this.notifyWebviewOfServerChanges();
                };
                // transport.stderr is only available after the process has been started. However we can't start it separately from the .connect() call because it also starts the transport. And we can't place this after the connect call since we need to capture the stderr stream before the connection is established, in order to capture errors during the connection process.
                // As a workaround, we start the transport ourselves, and then monkey-patch the start method to no-op so that .connect() doesn't try to start it again.
                await transport.start();
                const stderrStream = transport.stderr;
                if (stderrStream) {
                    stderrStream.on("data", async (data) => {
                        const output = data.toString();
                        // Check if output contains INFO level log
                        const isInfoLog = /INFO/i.test(output);
                        if (isInfoLog) {
                            // Log normal informational messages
                            console.log(`Server "${name}" info:`, output);
                        }
                        else {
                            // Treat as error log
                            console.error(`Server "${name}" stderr:`, output);
                            const connection = this.findTransportConnection(name, source, transport);
                            if (connection) {
                                this.appendErrorMessage(connection, output);
                                if (connection.server.status === "disconnected") {
                                    await this.notifyWebviewOfServerChanges();
                                }
                            }
                        }
                    });
                }
                else {
                    console.error(`No stderr stream for ${name}`);
                }
            }
            else if (configInjected.type === "streamable-http") {
                if (!this.secretStorage) {
                    throw new Error("SecretStorageService not initialized — call setSecretStorage() before connecting");
                }
                // Decide whether to perform OAuth discovery (RFC 9728 + RFC 8414)
                // upfront or skip it to avoid a wasted network round-trip for
                // non-OAuth servers.
                //
                // Three cases:
                //  1. SecretStorage has OAuth data → known OAuth server → discover
                //  2. In-memory negative cache says non-OAuth → skip discovery
                //  3. Unknown server (first connection) → discover once, cache result
                const oauthClientId = configInjected.oauth?.clientId;
                const hasOAuthData = await this.secretStorage.hasOAuthData(configInjected.url, oauthClientId);
                const knownNonOAuth = McpOAuthClientProvider.isKnownNonOAuth(configInjected.url);
                const skipDiscovery = !oauthClientId && !hasOAuthData && knownNonOAuth;
                skippedOAuthDiscovery = skipDiscovery;
                const authProvider = await McpOAuthClientProvider.create(configInjected.url, this.secretStorage, name, {
                    skipDiscovery,
                    ...configInjected.oauth,
                });
                pendingAuthProvider = authProvider;
                if (this.isDisposed) {
                    await authProvider.close();
                    return;
                }
                // Pre-register the OAuth client so the SDK can skip its own
                // registration step (broken for path-prefixed issuers — see
                // utils/oauth.ts for upstream issue links).
                // Skip when discovery was skipped — there's no metadata to register with.
                if (!skipDiscovery && !oauthClientId) {
                    try {
                        await authProvider.registerClientIfNeeded();
                    }
                    catch (error) {
                        console.error("[MCP OAuth] Client registration failed:", error);
                        if (error instanceof UnsafeOAuthEndpointError)
                            throw error;
                        // The SDK can retry a supported registration endpoint.
                    }
                }
                transport = new StreamableHTTPClientTransport(new URL(configInjected.url), {
                    authProvider,
                    requestInit: { headers: configInjected.headers },
                });
                // Set up Streamable HTTP specific error handling
                transport.onerror = async (error) => {
                    const connection = this.findTransportConnection(name, source, transport);
                    if (!connection || !this.isCurrentOAuthConnection(connection))
                        return;
                    console.error(`Transport error for "${name}" (streamable-http):`, error);
                    if (error instanceof UnauthorizedError) {
                        if (connection.server.status === "connecting")
                            return;
                        connection.server.status = "connecting";
                        void this._initiateOAuthFlow(name, source, JSON.parse(connection.server.config), authProvider, connection);
                        return;
                    }
                    if (connection.server.status === "connecting")
                        return;
                    connection.server.status = "disconnected";
                    this.appendErrorMessage(connection, error);
                    await this.notifyWebviewOfServerChanges();
                };
                transport.onclose = async () => {
                    const connection = this.findTransportConnection(name, source, transport);
                    if (!connection || !this.isCurrentOAuthConnection(connection))
                        return;
                    // If OAuth is in progress, don't overwrite "connecting" with "disconnected".
                    // The transport will close/retry while we await the browser flow or poll;
                    // the reconnect path (deleteConnection + connectToServer) handles cleanup.
                    if (connection.server.status === "connecting")
                        return;
                    connection.server.status = "disconnected";
                    await this.notifyWebviewOfServerChanges();
                };
                // Keep a reference so the UnauthorizedError handler can use it.
                streamableHttpAuthProvider = authProvider;
            }
            else if (configInjected.type === "sse") {
                // SSE connection
                const sseOptions = {
                    requestInit: {
                        headers: configInjected.headers,
                    },
                };
                // Configure ReconnectingEventSource options
                const reconnectingEventSourceOptions = {
                    max_retry_time: 5000, // Maximum retry time in milliseconds
                    withCredentials: configInjected.headers?.["Authorization"] ? true : false, // Enable credentials if Authorization header exists
                    fetch: (url, init) => {
                        const headers = new Headers({ ...(init?.headers || {}), ...(configInjected.headers || {}) });
                        return fetch(url, {
                            ...init,
                            headers,
                        });
                    },
                };
                global.EventSource = ReconnectingEventSource;
                transport = new SSEClientTransport(new URL(configInjected.url), {
                    ...sseOptions,
                    eventSourceInit: reconnectingEventSourceOptions,
                });
                // Set up SSE specific error handling
                transport.onerror = async (error) => {
                    console.error(`Transport error for "${name}":`, error);
                    const connection = this.findTransportConnection(name, source, transport);
                    if (!connection)
                        return;
                    connection.server.status = "disconnected";
                    this.appendErrorMessage(connection, error);
                    await this.notifyWebviewOfServerChanges();
                };
                transport.onclose = async () => {
                    const connection = this.findTransportConnection(name, source, transport);
                    if (!connection)
                        return;
                    connection.server.status = "disconnected";
                    await this.notifyWebviewOfServerChanges();
                };
            }
            else {
                // Should not happen if validateServerConfig is correct
                throw new Error(`Unsupported MCP server type: ${configInjected.type}`);
            }
            // Only override transport.start for stdio transports that have already been started
            if (configInjected.type === "stdio") {
                transport.start = async () => { };
            }
            // Create a connected connection
            const connection = {
                type: "connected",
                server: {
                    name,
                    config: JSON.stringify(config),
                    status: "connecting",
                    disabled: configInjected.disabled,
                    source,
                    projectPath: source === "project" ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath : undefined,
                    errorHistory: [],
                },
                client,
                transport,
                authProvider: streamableHttpAuthProvider,
            };
            if (!isCurrentAttempt()) {
                await transport.close();
                await client.close();
                await pendingAuthProvider?.close();
                return;
            }
            this.connections.push(connection);
            pendingAuthProvider = undefined;
            // Connect (this will automatically start the transport)
            try {
                await client.connect(transport);
            }
            catch (connectError) {
                if (connectError instanceof UnauthorizedError && streamableHttpAuthProvider && configInjected.url) {
                    // The server requires OAuth.
                    McpOAuthClientProvider.clearNonOAuthCache(configInjected.url);
                    // If discovery was skipped (provider has no metadata), we need to
                    // tear down and reconnect with full discovery now that we know
                    // this is an OAuth server. The reconnect will do discovery since
                    // the negative cache was cleared and no SecretStorage data exists yet.
                    if (!streamableHttpAuthProvider.hasMetadata && skippedOAuthDiscovery) {
                        await streamableHttpAuthProvider.close();
                        await this.reconnectOAuthConnection(connection, config);
                        return;
                    }
                    // Mark this connection as "connecting" and detach the toast +
                    // browser flow from the initialization path so that
                    // waitUntilReady() resolves immediately and the MCP panel can load.
                    connection.server.status = "connecting";
                    void this._initiateOAuthFlow(name, source, config, streamableHttpAuthProvider, connection);
                    return;
                }
                // Non-OAuth error — let the outer catch handle it.
                await streamableHttpAuthProvider?.close();
                throw connectError;
            }
            // Successful connection — close callback server if it was started.
            // We keep the authProvider on the connection so it can handle mid-session 401s.
            await streamableHttpAuthProvider?.close();
            if (!isCurrentAttempt() || !this.isCurrentOAuthConnection(connection))
                return;
            connection.server.status = "connected";
            connection.server.error = "";
            connection.server.instructions = client.getInstructions();
            // The list requests below can each take up to the request timeout. Update
            // the panel now so the server shows connected immediately, then update it
            // again when the tool, resource, and template lists arrive.
            await this.tryNotifyWebview();
            // Initial fetch of tools and resources
            connection.server.tools = await this.fetchToolsList(name, source);
            connection.server.resources = await this.fetchResourcesList(name, source);
            connection.server.resourceTemplates = await this.fetchResourceTemplatesList(name, source);
            await this.tryNotifyWebview();
        }
        catch (error) {
            await pendingAuthProvider?.close();
            // Update status with error
            const connection = this.findConnection(name, source);
            if (isCurrentAttempt()) {
                if (connection) {
                    connection.server.status = "disconnected";
                    this.appendErrorMessage(connection, error);
                }
                else if (error instanceof UnsafeOAuthEndpointError) {
                    this.addStoppedConnection(name, config, source, error.message);
                }
            }
            throw error;
        }
    }
    /** Returns the row that owns the transport, so a replaced transport cannot change a new row. */
    findTransportConnection(name, source, transport) {
        const connection = this.findConnection(name, source);
        return connection?.type === "connected" && connection.transport === transport ? connection : undefined;
    }
    isCurrentOAuthConnection(connection) {
        return (!this.isDisposed &&
            !connection.server.disabled &&
            this.findConnection(connection.server.name, connection.server.source) === connection);
    }
    /** Replaces a cancelled reconnect attempt with an error row, unless a later removal owns the name. */
    stopOAuthReconnect(name, source, config, revision) {
        if (this.connectionRemovals.get(connectionKey(name, source)) !== revision)
            return;
        const current = this.findConnection(name, source);
        if (current && current.server.status !== "connecting")
            return;
        // Detach first, then publish the error row before resource cleanup can yield.
        void this.deleteConnection(name, source);
        this.addStoppedConnection(name, config, source, t("mcp:oauth.flow.cancelled"));
        void this.tryNotifyWebview();
    }
    /** Adds a disconnected row that shows the error and permits a restart. */
    addStoppedConnection(name, config, source, error) {
        const stopped = this.createPlaceholderConnection(name, config, source);
        this.appendErrorMessage(stopped, error);
        this.connections.push(stopped);
        this.sanitizedNameRegistry.set(sanitizeMcpName(name), name);
    }
    async reconnectOAuthConnection(connection, config, flow) {
        const isFlowActive = () => flow?.phase !== "ended";
        const canContinue = () => isFlowActive() && this.isCurrentOAuthConnection(connection);
        if (!canContinue())
            return false;
        await connection.authProvider?.close();
        if (!canContinue())
            return false;
        const { name } = connection.server;
        const source = connection.server.source ?? "global";
        const validatedConfig = this.validateServerConfig(config, name);
        const key = connectionKey(name, source);
        const removal = this.deleteConnection(name, source, flow);
        const revision = this.connectionRemovals.get(key);
        await removal;
        if (this.isDisposed ||
            !isFlowActive() ||
            connection.server.disabled ||
            this.connectionRemovals.get(key) !== revision)
            return false;
        const reconnect = this.connectToServer(name, validatedConfig, source, flow);
        const reconnectRevision = this.connectionRemovals.get(key);
        // A cancellation stops this setup. Other outcomes come from an owner that already handles the row.
        flow?.addCleanup((outcome) => {
            if (outcome === "cancelled")
                this.stopOAuthReconnect(name, source, validatedConfig, reconnectRevision);
        });
        let replacement;
        try {
            await reconnect;
            replacement = this.findConnection(name, source);
        }
        catch (error) {
            console.error(`[McpHub] OAuth reconnect failed for "${name}" (${source}):`, error);
            // A failure before the new row exists must not remove the server from the panel.
            if (isFlowActive() &&
                !this.isDisposed &&
                this.connectionRemovals.get(key) === reconnectRevision &&
                !this.findConnection(name, source)) {
                this.addStoppedConnection(name, validatedConfig, source, error);
            }
            throw error;
        }
        finally {
            await this.tryNotifyWebview();
        }
        return (replacement?.type === "connected" &&
            isFlowActive() &&
            replacement.server.status === "connected" &&
            this.isCurrentOAuthConnection(replacement));
    }
    createOAuthFlow(connection, authProvider) {
        const replaced = [...this.oauthFlows].filter(([owner]) => owner.server.name === connection.server.name && owner.server.source === connection.server.source);
        const flow = new McpOAuthFlow();
        this.oauthFlows.set(connection, flow);
        for (const [, active] of replaced)
            active.finish("removed");
        flow.addCleanup(() => {
            if (this.oauthFlows.get(connection) === flow)
                this.oauthFlows.delete(connection);
            void authProvider
                .close()
                .catch((error) => console.error("[McpHub] OAuth provider cleanup failed:", error));
        });
        return flow;
    }
    /** Starts or joins the OAuth attempt owned by this connection. */
    _initiateOAuthFlow(name, source, config, authProvider, connection) {
        const existing = this.oauthFlows.get(connection);
        if (existing)
            return existing.promise;
        if (!this.isCurrentOAuthConnection(connection))
            return Promise.resolve("removed");
        const flow = this.createOAuthFlow(connection, authProvider);
        void this.performOAuthFlow(name, source, config, authProvider, connection, flow)
            .catch(async (error) => {
            console.error(`[McpHub] OAuth flow failed for "${name}":`, error);
            await this._failOAuthFlow(connection, flow, error);
        })
            .finally(() => flow.finish("failed"));
        return flow.promise;
    }
    async performOAuthFlow(name, source, config, authProvider, connection, flow) {
        const expanded = await this.expandServerConfig(config);
        const serverUrl = "url" in expanded ? expanded.url : undefined;
        const oauthClientId = expanded.type === "streamable-http" ? expanded.oauth?.clientId : undefined;
        // The caller ends a flow that returns without an outcome as "failed".
        if (!serverUrl || !this.secretStorage)
            return;
        let tokenChangedDuringRead = false;
        const unsubscribe = flow.addCleanup(this.secretStorage.onDidChange(serverUrl, () => {
            tokenChangedDuringRead = true;
        }, oauthClientId));
        let tokenToUse;
        try {
            tokenToUse = await this.secretStorage.getOAuthData(serverUrl, oauthClientId);
            if (flow.phase !== "ended" && tokenChangedDuringRead) {
                tokenToUse = await this.secretStorage.getOAuthData(serverUrl, oauthClientId);
            }
        }
        finally {
            unsubscribe();
        }
        if (flow.phase === "ended" || !this.isCurrentOAuthConnection(connection)) {
            flow.finish("removed");
            return;
        }
        if (tokenToUse && this.isFreshToken(tokenToUse)) {
            const retryKey = connectionKey(name, source);
            const attempt = (this.oauthTokenRetries.get(retryKey) ?? 0) + 1;
            if (attempt > OAUTH_TOKEN_RETRY_MAX_ATTEMPTS) {
                console.warn(`[McpHub] OAuth token retries exhausted for "${name}" (${source})`);
                await this._failOAuthFlow(connection, flow, t("mcp:oauth.flow.retriesExhausted", { name }));
                return;
            }
            // A new token keeps this budget, because another window's refresh changes the token at any time.
            this.oauthTokenRetries.set(retryKey, attempt);
            console.info(`[McpHub] OAuth token retry ${attempt} for "${name}" (${source})`);
            const rejectedAccessToken = tokenToUse.tokens?.access_token;
            if (rejectedAccessToken)
                await authProvider.refreshRejectedAccessToken(rejectedAccessToken);
            await delay(Math.min(OAUTH_TOKEN_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), OAUTH_TOKEN_RETRY_MAX_DELAY_MS));
            const connected = await this.reconnectOAuthConnection(connection, config, flow);
            flow.finish(connected ? "connected" : "failed");
            return;
        }
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: t("mcp:oauth.flow.authenticating", { name }),
            cancellable: true,
        }, (progress, cancellationToken) => this._runOAuthFlow(name, source, config, serverUrl, authProvider, connection, progress, cancellationToken, oauthClientId, flow));
    }
    isFreshToken(data) {
        return Date.now() < data.expires_at - TOKEN_EXPIRY_BUFFER_MS;
    }
    /** Shows the error and ends the flow in one synchronous step, then waits for the panel update. */
    async _failOAuthFlow(connection, flow, error, outcome = "failed") {
        if (flow.phase === "ended")
            return;
        const visible = this.isCurrentOAuthConnection(connection) && connection.server.status !== "connected";
        if (visible) {
            connection.server.status = "disconnected";
            this.appendErrorMessage(connection, error);
        }
        flow.finish(outcome);
        if (visible)
            await this.tryNotifyWebview();
    }
    async tryNotifyWebview() {
        await this.notifyWebviewOfServerChanges().catch((error) => console.error("[McpHub] Failed to update the MCP panel:", error));
    }
    _runOAuthFlow(name, source, config, serverUrl, authProvider, connection, progress, cancellationToken, oauthClientId, flow) {
        if (!this.isCurrentOAuthConnection(connection))
            return Promise.resolve();
        const fail = (error, outcome) => this._failOAuthFlow(connection, flow, error, outcome);
        const run = (work) => {
            if (!flow.claim())
                return;
            void work().then((connected) => flow.finish(connected ? "connected" : "failed"), fail);
        };
        flow.addCleanup(this.secretStorage.onDidChange(serverUrl, () => {
            if (flow.phase !== "waiting")
                return;
            void this.secretStorage.getOAuthData(serverUrl, oauthClientId).then((data) => {
                if (data && this.isFreshToken(data)) {
                    run(() => this.reconnectOAuthConnection(connection, config, flow));
                }
            }, (error) => {
                // A claimed flow has another owner, so a late read error must not end it.
                if (flow.phase !== "waiting")
                    return;
                return fail(error);
            });
        }, oauthClientId));
        flow.setWaitingTimeout(() => {
            void fail(t("mcp:oauth.flow.timedOut"), "timed-out");
        }, OAUTH_FLOW_TIMEOUT_MS);
        const cancellation = cancellationToken.onCancellationRequested(() => {
            void fail(t("mcp:oauth.flow.cancelled"), "cancelled");
        });
        flow.addCleanup(() => cancellation.dispose());
        if (cancellationToken.isCancellationRequested) {
            void fail(t("mcp:oauth.flow.cancelled"), "cancelled");
        }
        if (process.env.MCP_OAUTH_TEST_MODE === "true") {
            run(() => this._completeOAuthFlow(authProvider, connection, flow));
        }
        else {
            const authenticateLabel = t("mcp:oauth.flow.authenticateButton");
            void Promise.resolve(vscode.window.showInformationMessage(t("mcp:oauth.flow.clickAuthenticate", { name }), authenticateLabel)).then((choice) => {
                if (flow.phase !== "waiting")
                    return;
                if (choice !== authenticateLabel) {
                    progress.report({ message: t("mcp:oauth.flow.dismissedHint") });
                    return;
                }
                run(async () => {
                    const tokens = await this.secretStorage.getOAuthData(serverUrl, oauthClientId);
                    if (flow.phase === "ended")
                        return false;
                    if (tokens && this.isFreshToken(tokens))
                        return this.reconnectOAuthConnection(connection, config, flow);
                    return this._completeOAuthFlow(authProvider, connection, flow);
                });
            }, fail);
        }
        return flow.promise.then(() => { });
    }
    async _completeOAuthFlow(authProvider, connection, flow) {
        const canContinue = () => flow.phase !== "ended" && this.isCurrentOAuthConnection(connection);
        if (!canContinue())
            return false;
        try {
            const authorization = async () => {
                await authProvider.openBrowser();
                if (!canContinue())
                    return undefined;
                return authProvider.waitForAuthCode();
            };
            // A cancel, removal, or dispose ends the flow and releases this wait.
            const code = await Promise.race([authorization(), flow.promise.then(() => undefined)]);
            if (!canContinue() || !code)
                return false;
            await authProvider.exchangeCodeForTokens(code, canContinue);
            if (!canContinue())
                return false;
            const connected = await this.reconnectOAuthConnection(connection, JSON.parse(connection.server.config), flow);
            if (connected && flow.phase !== "ended") {
                const { name } = connection.server;
                void vscode.window.showInformationMessage(t("mcp:oauth.flow.connected", { name }));
            }
            return connected;
        }
        catch (error) {
            await this._failOAuthFlow(connection, flow, error);
            return false;
        }
    }
    appendErrorMessage(connection, cause, level = "error") {
        const error = cause instanceof Error ? cause.message : String(cause);
        const MAX_ERROR_LENGTH = 1000;
        const truncatedError = error.length > MAX_ERROR_LENGTH
            ? `${error.substring(0, MAX_ERROR_LENGTH)}...(error message truncated)`
            : error;
        // Add to error history
        if (!connection.server.errorHistory) {
            connection.server.errorHistory = [];
        }
        connection.server.errorHistory.push({
            message: truncatedError,
            timestamp: Date.now(),
            level,
        });
        // Keep only the last 100 errors
        if (connection.server.errorHistory.length > 100) {
            connection.server.errorHistory = connection.server.errorHistory.slice(-100);
        }
        // Update current error display
        connection.server.error = truncatedError;
    }
    /**
     * Helper method to find a connection by server name and source
     * @param serverName The name of the server to find
     * @param source Optional source to filter by (global or project)
     * @returns The matching connection or undefined if not found
     */
    findConnection(serverName, source) {
        // If source is specified, only find servers with that source
        if (source !== undefined) {
            return this.connections.find((conn) => conn.server.name === serverName && conn.server.source === source);
        }
        // If no source is specified, first look for project servers, then global servers
        // This ensures that when servers have the same name, project servers are prioritized
        const projectConn = this.connections.find((conn) => conn.server.name === serverName && conn.server.source === "project");
        if (projectConn)
            return projectConn;
        // If no project server is found, look for global servers
        return this.connections.find((conn) => conn.server.name === serverName && (conn.server.source === "global" || !conn.server.source));
    }
    /**
     * Find a connection by sanitized server name.
     * This is used when parsing MCP tool responses where the server name has been
     * sanitized (e.g., hyphens replaced with underscores) for API compliance.
     * Uses fuzzy matching to handle cases where models convert hyphens to underscores.
     * @param sanitizedServerName The sanitized server name from the API tool call
     * @returns The original server name if found, or null if no match
     */
    findServerNameBySanitizedName(sanitizedServerName) {
        // First, check for an exact match
        const exactMatch = this.connections.find((conn) => conn.server.name === sanitizedServerName);
        if (exactMatch) {
            return exactMatch.server.name;
        }
        // Check the registry for sanitized name mapping
        const registryMatch = this.sanitizedNameRegistry.get(sanitizedServerName);
        if (registryMatch) {
            return registryMatch;
        }
        // Use fuzzy matching: treat hyphens and underscores as equivalent
        const fuzzyMatch = this.connections.find((conn) => toolNamesMatch(conn.server.name, sanitizedServerName));
        if (fuzzyMatch) {
            return fuzzyMatch.server.name;
        }
        return null;
    }
    async fetchToolsList(serverName, source) {
        try {
            // Use the helper method to find the connection
            const connection = this.findConnection(serverName, source);
            if (!connection || connection.type !== "connected") {
                return [];
            }
            const response = await connection.client.request({ method: "tools/list" }, ListToolsResultSchema);
            // Determine the actual source of the server
            const actualSource = connection.server.source || "global";
            let configPath;
            let alwaysAllowConfig = [];
            let disabledToolsList = [];
            // Read from the appropriate config file based on the actual source
            try {
                let serverConfigData = {};
                if (actualSource === "project") {
                    // Get project MCP config path
                    const projectMcpPath = await this.getProjectMcpPath();
                    if (projectMcpPath) {
                        configPath = projectMcpPath;
                        const content = await fs.readFile(configPath, "utf-8");
                        serverConfigData = JSON.parse(content);
                    }
                }
                else {
                    // Get global MCP settings path
                    configPath = await this.getMcpSettingsFilePath();
                    const content = await fs.readFile(configPath, "utf-8");
                    serverConfigData = JSON.parse(content);
                }
                if (serverConfigData) {
                    alwaysAllowConfig = serverConfigData.mcpServers?.[serverName]?.alwaysAllow || [];
                    disabledToolsList = serverConfigData.mcpServers?.[serverName]?.disabledTools || [];
                }
            }
            catch (error) {
                console.error(`Failed to read tool configuration for ${serverName}:`, error);
                // Continue with empty configs
            }
            // Check if wildcard "*" is in the alwaysAllow config
            const hasWildcard = alwaysAllowConfig.includes("*");
            // Mark tools as always allowed and enabled for prompt based on settings
            const tools = (response?.tools || []).map((tool) => ({
                ...tool,
                alwaysAllow: hasWildcard || alwaysAllowConfig.includes(tool.name),
                enabledForPrompt: !disabledToolsList.includes(tool.name),
            }));
            return tools;
        }
        catch (error) {
            console.error(`Failed to fetch tools for ${serverName}:`, error);
            return [];
        }
    }
    async fetchResourcesList(serverName, source) {
        try {
            const connection = this.findConnection(serverName, source);
            if (!connection || connection.type !== "connected") {
                return [];
            }
            const response = await connection.client.request({ method: "resources/list" }, ListResourcesResultSchema);
            return response?.resources || [];
        }
        catch {
            // console.error(`Failed to fetch resources for ${serverName}:`, error)
            return [];
        }
    }
    async fetchResourceTemplatesList(serverName, source) {
        try {
            const connection = this.findConnection(serverName, source);
            if (!connection || connection.type !== "connected") {
                return [];
            }
            const response = await connection.client.request({ method: "resources/templates/list" }, ListResourceTemplatesResultSchema);
            return response?.resourceTemplates || [];
        }
        catch {
            // console.error(`Failed to fetch resource templates for ${serverName}:`, error)
            return [];
        }
    }
    /** Precondition: the removal revision rises before the first await. Callers read it right after the call. */
    async deleteConnection(name, source, preservedFlow) {
        for (const [connection, flow] of this.oauthFlows) {
            if (connection.server.name === name &&
                (!source || connection.server.source === source) &&
                flow !== preservedFlow)
                flow.finish("removed");
        }
        this.removeFileWatchersForServer(name, source);
        const connections = this.connections.filter((connection) => connection.server.name === name && (!source || connection.server.source === source));
        for (const serverSource of source ? [source] : ["global", "project"]) {
            const key = connectionKey(name, serverSource);
            this.connectionRemovals.set(key, (this.connectionRemovals.get(key) ?? 0) + 1);
        }
        // Detach before cleanup yields. Identity checks now reject every closing connection.
        this.connections = this.connections.filter((connection) => !connections.includes(connection));
        if (!this.connections.some((connection) => connection.server.name === name))
            this.sanitizedNameRegistry.delete(sanitizeMcpName(name));
        for (const connection of connections) {
            if (connection.type !== "connected")
                continue;
            try {
                await connection.transport.close();
                await connection.client.close();
                await connection.authProvider?.close();
            }
            catch (error) {
                console.error(`Failed to close transport or auth provider for ${name}:`, error);
            }
        }
    }
    async updateServerConnections(newServers, source = "global", manageConnectingState = true) {
        if (manageConnectingState) {
            this.isConnecting = true;
        }
        // Filter connections by source
        const currentConnections = this.connections.filter((conn) => conn.server.source === source || (!conn.server.source && source === "global"));
        const currentNames = new Set(currentConnections.map((conn) => conn.server.name));
        const newNames = new Set(Object.keys(newServers));
        // Delete removed servers. A server in setup has no row yet, but it has a removal revision.
        const attemptedNames = [...this.connectionRemovals.keys()]
            .filter((key) => key.endsWith(`:${source}`))
            .map((key) => key.slice(0, -(source.length + 1)));
        for (const name of new Set([...currentNames, ...attemptedNames])) {
            if (!newNames.has(name)) {
                await this.deleteConnection(name, source);
            }
        }
        // Update or add servers
        for (const [name, config] of Object.entries(newServers)) {
            // Only consider connections that match the current source
            const currentConnection = this.findConnection(name, source);
            // Validate and transform the config
            let validatedConfig;
            try {
                validatedConfig = this.validateServerConfig(config, name);
            }
            catch (error) {
                this.showErrorMessage(`Invalid configuration for MCP server "${name}"`, error);
                continue;
            }
            if (!currentConnection || !deepEqual(JSON.parse(currentConnection.server.config), validatedConfig)) {
                try {
                    if (currentConnection)
                        await this.deleteConnection(name, source);
                    await this.connectToServer(name, validatedConfig, source);
                }
                catch (error) {
                    this.showErrorMessage(currentConnection
                        ? `Failed to reconnect MCP server ${name}`
                        : `Failed to connect to new MCP server ${name}`, error);
                }
            }
            // If server exists with same config, do nothing
        }
        await this.notifyWebviewOfServerChanges();
        if (manageConnectingState) {
            this.isConnecting = false;
        }
    }
    setupFileWatcher(name, config, source = "global") {
        const key = connectionKey(name, source);
        // Initialize an empty array for this server if it doesn't exist
        if (!this.fileWatchers.has(key)) {
            this.fileWatchers.set(key, []);
        }
        const watchers = this.fileWatchers.get(key) || [];
        // Only stdio type has args
        if (config.type === "stdio") {
            // Setup watchers for custom watchPaths if defined
            if (config.watchPaths && config.watchPaths.length > 0) {
                const watchPathsWatcher = chokidar.watch(config.watchPaths, {
                // persistent: true,
                // ignoreInitial: true,
                // awaitWriteFinish: true,
                });
                watchPathsWatcher.on("change", async (changedPath) => {
                    try {
                        // Pass the source from the config to restartConnection
                        await this.restartConnection(name, source);
                    }
                    catch (error) {
                        console.error(`Failed to restart server ${name} after change in ${changedPath}:`, error);
                    }
                });
                watchers.push(watchPathsWatcher);
            }
            // Also setup the fallback build/index.js watcher if applicable
            const filePath = config.args?.find((arg) => arg.includes("build/index.js"));
            if (filePath) {
                // we use chokidar instead of onDidSaveTextDocument because it doesn't require the file to be open in the editor
                const indexJsWatcher = chokidar.watch(filePath, {
                // persistent: true,
                // ignoreInitial: true,
                // awaitWriteFinish: true, // This helps with atomic writes
                });
                indexJsWatcher.on("change", async () => {
                    try {
                        // Pass the source from the config to restartConnection
                        await this.restartConnection(name, source);
                    }
                    catch (error) {
                        console.error(`Failed to restart server ${name} after change in ${filePath}:`, error);
                    }
                });
                watchers.push(indexJsWatcher);
            }
            // Update the fileWatchers map with all watchers for this server
            if (watchers.length > 0) {
                this.fileWatchers.set(key, watchers);
            }
        }
    }
    removeAllFileWatchers() {
        this.fileWatchers.forEach((watchers) => watchers.forEach((watcher) => watcher.close()));
        this.fileWatchers.clear();
    }
    removeFileWatchersForServer(serverName, source) {
        for (const serverSource of source ? [source] : ["global", "project"]) {
            const key = connectionKey(serverName, serverSource);
            const watchers = this.fileWatchers.get(key);
            if (watchers) {
                watchers.forEach((watcher) => watcher.close());
                this.fileWatchers.delete(key);
            }
        }
    }
    async restartConnection(serverName, source) {
        this.isConnecting = true;
        // Check if MCP is globally enabled
        const mcpEnabled = await this.isMcpEnabled();
        if (!mcpEnabled) {
            this.isConnecting = false;
            return;
        }
        // Get existing connection and update its status
        const connection = this.findConnection(serverName, source);
        const config = connection?.server.config;
        if (config) {
            vscode.window.showInformationMessage(t("mcp:info.server_restarting", { serverName }));
            connection.server.status = "connecting";
            connection.server.error = "";
            await this.notifyWebviewOfServerChanges();
            await delay(500); // artificial delay to show user that server is restarting
            // A disable or removal during the delay wins over the restart.
            if (this.findConnection(serverName, connection.server.source) !== connection ||
                connection.server.disabled) {
                this.isConnecting = false;
                return;
            }
            try {
                const removal = this.deleteConnection(serverName, connection.server.source);
                const key = connectionKey(serverName, connection.server.source ?? "global");
                const revision = this.connectionRemovals.get(key);
                await removal;
                // Parse the config to validate it
                const parsedConfig = JSON.parse(config);
                try {
                    // Validate the config
                    const validatedConfig = this.validateServerConfig(parsedConfig, serverName);
                    // Clear OAuth tokens for streamable-http servers on restart
                    if (validatedConfig.type === "streamable-http" && this.secretStorage) {
                        const expandedConfig = await this.expandServerConfig(validatedConfig);
                        await this.secretStorage.deleteOAuthData(expandedConfig.url, expandedConfig.oauth?.clientId);
                        this.oauthTokenRetries.delete(key);
                    }
                    if (this.connectionRemovals.get(key) !== revision) {
                        this.isConnecting = false;
                        return;
                    }
                    // Try to connect again using validated config
                    await this.connectToServer(serverName, validatedConfig, connection.server.source || "global");
                    vscode.window.showInformationMessage(t("mcp:info.server_connected", { serverName }));
                }
                catch (validationError) {
                    this.showErrorMessage(`Invalid configuration for MCP server "${serverName}"`, validationError);
                }
            }
            catch (error) {
                this.showErrorMessage(`Failed to restart ${serverName} MCP server connection`, error);
            }
        }
        await this.notifyWebviewOfServerChanges();
        this.isConnecting = false;
    }
    /** A call during a refresh runs one more refresh, so it reads the latest enabled state. */
    refreshAllConnections() {
        if (this.refreshRun) {
            this.refreshAgain = true;
            return this.refreshRun;
        }
        if (this.isConnecting)
            return Promise.resolve();
        this.refreshRun = this.runRefreshes();
        return this.refreshRun;
    }
    async runRefreshes() {
        do {
            this.refreshAgain = false;
            await this.refreshOnce();
        } while (this.refreshAgain);
        this.refreshRun = undefined;
    }
    async refreshOnce() {
        this.isConnecting = true;
        try {
            for (const source of ["global", "project"]) {
                await this.withConfigOperation(source, async () => {
                    const connections = this.connections.filter((connection) => (connection.server.source ?? "global") === source);
                    for (const connection of connections)
                        await this.deleteConnection(connection.server.name, source);
                    // Initialization also keeps placeholder rows when MCP is disabled.
                    await this.initializeMcpServers(source);
                });
            }
            await delay(100);
            await this.notifyWebviewOfServerChanges();
        }
        catch (error) {
            this.showErrorMessage("Failed to refresh MCP servers", error);
        }
        finally {
            this.isConnecting = false;
        }
    }
    async notifyWebviewOfServerChanges() {
        // Notify internal consumers before filesystem or webview work can fail.
        const key = JSON.stringify(this.connections.map(({ server }) => ({
            name: server.name,
            source: server.source,
            config: server.config,
            status: server.status,
            disabled: server.disabled,
            tools: server.tools,
        })));
        if (key !== this.serverListKey) {
            this.serverListKey = key;
            this.serverListEvents.emit("changed");
        }
        // Get global server order from settings file
        const settingsPath = await this.getMcpSettingsFilePath();
        const content = await fs.readFile(settingsPath, "utf-8");
        const config = JSON.parse(content);
        const globalServerOrder = Object.keys(config.mcpServers || {});
        // Get project server order if available
        const projectMcpPath = await this.getProjectMcpPath();
        let projectServerOrder = [];
        if (projectMcpPath) {
            try {
                const projectContent = await fs.readFile(projectMcpPath, "utf-8");
                const projectConfig = JSON.parse(projectContent);
                projectServerOrder = Object.keys(projectConfig.mcpServers || {});
            }
            catch {
                // Silently continue with empty project server order
            }
        }
        // Sort connections: first project servers in their defined order, then global servers in their defined order
        // This ensures that when servers have the same name, project servers are prioritized
        const sortedConnections = [...this.connections].sort((a, b) => {
            const aIsGlobal = a.server.source === "global" || !a.server.source;
            const bIsGlobal = b.server.source === "global" || !b.server.source;
            // If both are global or both are project, sort by their respective order
            if (aIsGlobal && bIsGlobal) {
                const indexA = globalServerOrder.indexOf(a.server.name);
                const indexB = globalServerOrder.indexOf(b.server.name);
                return indexA - indexB;
            }
            else if (!aIsGlobal && !bIsGlobal) {
                const indexA = projectServerOrder.indexOf(a.server.name);
                const indexB = projectServerOrder.indexOf(b.server.name);
                return indexA - indexB;
            }
            // Project servers come before global servers (reversed from original)
            return aIsGlobal ? 1 : -1;
        });
        // Send sorted servers to webview
        const targetProvider = this.providerRef.deref();
        if (targetProvider) {
            const serversToSend = sortedConnections.map((connection) => connection.server);
            const message = {
                type: "mcpServers",
                mcpServers: serversToSend,
            };
            try {
                await targetProvider.postMessageToWebview(message);
            }
            catch (error) {
                console.error("[McpHub] Error calling targetProvider.postMessageToWebview:", error);
            }
        }
        else {
            console.error("[McpHub] No target provider available (neither from getInstance nor providerRef) - cannot send mcpServers message to webview");
        }
    }
    toggleServerDisabled(serverName, disabled, source) {
        // Run the toggles for one server in request order, so the file and the row agree.
        const entry = this.serverToggleLocks.get(serverName) ?? { lock: new Mutex(), users: 0 };
        entry.users++;
        this.serverToggleLocks.set(serverName, entry);
        return entry.lock
            .runExclusive(() => this.applyServerToggle(serverName, disabled, source))
            .finally(() => {
            if (--entry.users === 0)
                this.serverToggleLocks.delete(serverName);
        });
    }
    async applyServerToggle(serverName, disabled, source) {
        try {
            // Find the connection to determine if it's a global or project server
            let connection = this.findConnection(serverName, source);
            if (!connection) {
                throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`);
            }
            const serverSource = connection.server.source || "global";
            // Block OAuth continuations while the disabled setting is saved.
            const wasDisabled = connection.server.disabled;
            if (disabled)
                connection.server.disabled = true;
            try {
                await this.updateServerConfig(serverName, { disabled }, serverSource);
            }
            catch (error) {
                connection.server.disabled = wasDisabled;
                // A connect attempt can stop while the flag blocks it. Do not leave its row "connecting".
                if (disabled &&
                    connection.server.status === "connecting" &&
                    !this.oauthFlows.has(connection) &&
                    this.findConnection(serverName, serverSource) === connection) {
                    connection.server.status = "disconnected";
                    this.appendErrorMessage(connection, error);
                    await this.notifyWebviewOfServerChanges();
                }
                throw error;
            }
            connection = this.findConnection(serverName, serverSource);
            if (!connection)
                return;
            try {
                connection.server.disabled = disabled;
                // Disconnect a server that has a live transport or an active attempt
                if (disabled && (connection.type === "connected" || connection.server.status !== "disconnected")) {
                    // Clean up file watchers when disabling
                    this.removeFileWatchersForServer(serverName, serverSource);
                    await this.deleteConnection(serverName, serverSource);
                    // Re-add as a disabled connection
                    // Re-read config from file to get updated disabled state
                    const updatedConfig = await this.readServerConfigFromFile(serverName, serverSource);
                    await this.connectToServer(serverName, updatedConfig, serverSource);
                }
                else if (!disabled && connection.server.status === "disconnected") {
                    // If enabling a disabled server, connect it
                    // Re-read config from file to get updated disabled state
                    const updatedConfig = await this.readServerConfigFromFile(serverName, serverSource);
                    await this.deleteConnection(serverName, serverSource);
                    // When re-enabling, file watchers will be set up in connectToServer
                    await this.connectToServer(serverName, updatedConfig, serverSource);
                }
                else if (connection.server.status === "connected") {
                    // Only refresh capabilities if connected
                    connection.server.tools = await this.fetchToolsList(serverName, serverSource);
                    connection.server.resources = await this.fetchResourcesList(serverName, serverSource);
                    connection.server.resourceTemplates = await this.fetchResourceTemplatesList(serverName, serverSource);
                }
            }
            catch (error) {
                console.error(`Failed to refresh capabilities for ${serverName}:`, error);
            }
            await this.notifyWebviewOfServerChanges();
        }
        catch (error) {
            this.showErrorMessage(`Failed to update server ${serverName} state`, error);
            throw error;
        }
    }
    /**
     * Helper method to read a server's configuration from the appropriate settings file
     * @param serverName The name of the server to read
     * @param source Whether to read from the global or project config
     * @returns The validated server configuration
     */
    async readServerConfigFromFile(serverName, source = "global") {
        // Determine which config file to read
        let configPath;
        if (source === "project") {
            const projectMcpPath = await this.getProjectMcpPath();
            if (!projectMcpPath) {
                throw new Error("Project MCP configuration file not found");
            }
            configPath = projectMcpPath;
        }
        else {
            configPath = await this.getMcpSettingsFilePath();
        }
        // Ensure the settings file exists and is accessible
        try {
            await fs.access(configPath);
        }
        catch (error) {
            console.error("Settings file not accessible:", error);
            throw new Error("Settings file not accessible");
        }
        // Read and parse the config file
        const content = await fs.readFile(configPath, "utf-8");
        const config = JSON.parse(content);
        // Validate the config structure
        if (!config || typeof config !== "object") {
            throw new Error("Invalid config structure: expected an object with an mcpServers object");
        }
        if (!config.mcpServers || typeof config.mcpServers !== "object") {
            throw new Error("No mcpServers section in config");
        }
        if (!config.mcpServers[serverName]) {
            throw new Error(`Server ${serverName} not found in config`);
        }
        // Validate and return the server config
        return this.validateServerConfig(config.mcpServers[serverName], serverName);
    }
    /**
     * Helper method to update a server's configuration in the appropriate settings file
     * @param serverName The name of the server to update
     * @param configUpdate The configuration updates to apply
     * @param source Whether to update the global or project config
     */
    updateServerConfig(serverName, configUpdate, source = "global") {
        return this.mutateServerConfig(serverName, source, (current) => ({
            ...configUpdate,
            alwaysAllow: configUpdate.alwaysAllow ?? current.alwaysAllow ?? [],
        }));
    }
    async writeSettings(source, change) {
        const configPath = source === "project" ? await this.getProjectMcpPath() : await this.getMcpSettingsFilePath();
        if (!configPath)
            throw new Error("Project MCP configuration file not found");
        const normalizedPath = process.platform === "win32" ? configPath.replace(/\\/g, "/") : configPath;
        try {
            await fs.access(normalizedPath);
        }
        catch {
            throw new Error("Settings file not accessible");
        }
        await safeWriteJson(normalizedPath, {}, {
            prettyPrint: true,
            allowedRoot: source === "project" ? (this.providerRef.deref()?.cwd ?? getWorkspacePath()) : undefined,
            merge: (existing) => {
                const parsed = McpSettingsDocumentSchema.safeParse(existing);
                if (!parsed.success)
                    throw new Error("Invalid config structure: expected an object with an mcpServers object");
                return change(parsed.data);
            },
        });
    }
    /** Reads and changes one server under the file lock, then updates the local readers. */
    async mutateServerConfig(serverName, source, update) {
        return this.withConfigOperation(source, () => this.applyServerConfigMutation(serverName, source, update));
    }
    async applyServerConfigMutation(serverName, source, update) {
        let appliedUpdate = {};
        await this.writeSettings(source, (config) => {
            const current = config.mcpServers[serverName];
            if (!current)
                throw new Error(`Server ${serverName} not found in config`);
            appliedUpdate = update(current);
            config.mcpServers[serverName] = { ...current, ...appliedUpdate };
            return config;
        });
        const connection = this.findConnection(serverName, source);
        if (connection)
            connection.server.config = JSON.stringify({
                ...JSON.parse(connection.server.config || "{}"),
                ...appliedUpdate,
            });
    }
    async updateServerTimeout(serverName, timeout, source) {
        try {
            // Find the connection to determine if it's a global or project server
            const connection = this.findConnection(serverName, source);
            if (!connection) {
                throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`);
            }
            // Update the server config in the appropriate file
            await this.updateServerConfig(serverName, { timeout }, connection.server.source || "global");
            await this.notifyWebviewOfServerChanges();
        }
        catch (error) {
            this.showErrorMessage(`Failed to update server ${serverName} timeout settings`, error);
            throw error;
        }
    }
    deleteServer(serverName, source) {
        const serverSource = this.findConnection(serverName, source)?.server.source ?? source ?? "global";
        return this.withConfigOperation(serverSource, () => this.applyServerDeletion(serverName, source));
    }
    async applyServerDeletion(serverName, source) {
        try {
            // Find the connection to determine if it's a global or project server
            const connection = this.findConnection(serverName, source);
            if (!connection) {
                throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`);
            }
            const serverSource = connection.server.source || "global";
            let deleted = false;
            let servers = {};
            await this.writeSettings(serverSource, (config) => {
                servers = config.mcpServers;
                deleted = Object.hasOwn(servers, serverName);
                if (!deleted)
                    return SKIP_JSON_WRITE;
                delete servers[serverName];
                return { ...config, mcpServers: servers };
            });
            if (deleted) {
                await this.updateServerConnections(servers, serverSource);
                vscode.window.showInformationMessage(t("mcp:info.server_deleted", { serverName }));
            }
            else {
                vscode.window.showWarningMessage(t("mcp:info.server_not_found", { serverName }));
            }
        }
        catch (error) {
            this.showErrorMessage(`Failed to delete MCP server ${serverName}`, error);
            throw error;
        }
    }
    async readResource(serverName, uri, source) {
        const connection = this.findConnection(serverName, source);
        if (!connection || connection.type !== "connected") {
            throw new Error(`No connection found for server: ${serverName}${source ? ` with source ${source}` : ""}`);
        }
        if (connection.server.disabled) {
            throw new Error(`Server "${serverName}" is disabled`);
        }
        return await connection.client.request({
            method: "resources/read",
            params: {
                uri,
            },
        }, ReadResourceResultSchema);
    }
    async callTool(serverName, toolName, toolArguments, source, isAborted) {
        const connection = this.findConnection(serverName, source);
        if (!connection || connection.type !== "connected") {
            throw new Error(`No connection found for server: ${serverName}${source ? ` with source ${source}` : ""}. Please make sure to use MCP servers available under 'Connected MCP Servers'.`);
        }
        if (connection.server.disabled) {
            throw new Error(`Server "${serverName}" is disabled and cannot be used`);
        }
        let timeout;
        try {
            const parsedConfig = ServerConfigSchema.parse(JSON.parse(connection.server.config));
            timeout = (parsedConfig.timeout ?? 60) * 1000;
        }
        catch (error) {
            console.error("Failed to parse server config for timeout:", error);
            // Default to 60 seconds if parsing fails
            timeout = 60 * 1000;
        }
        const retryKey = connectionKey(serverName, source ?? connection.server.source ?? "global");
        // A successful call shows that the server accepts the token, so the retry bound starts again.
        const request = async (target) => {
            const result = await target.client.request({
                method: "tools/call",
                params: {
                    name: toolName,
                    arguments: toolArguments,
                },
            }, CallToolResultSchema, {
                timeout,
            });
            this.oauthTokenRetries.delete(retryKey);
            return result;
        };
        try {
            return await request(connection);
        }
        catch (error) {
            if (error instanceof UnauthorizedError && connection.authProvider) {
                // Mid-session re-auth triggered by a tool call (401)
                connection.server.status = "connecting";
                const outcome = await this._initiateOAuthFlow(serverName, source ?? connection.server.source ?? "global", JSON.parse(connection.server.config), connection.authProvider, connection);
                // After re-auth completes, the connection has been replaced.
                // We need to find the new connection and retry the tool call.
                const newConnection = this.findConnection(serverName, source ?? connection.server.source);
                if (outcome !== "connected" ||
                    !newConnection ||
                    newConnection.type !== "connected" ||
                    newConnection.server.status !== "connected" ||
                    !this.isCurrentOAuthConnection(newConnection)) {
                    throw new Error(`Failed to reconnect to server ${serverName} after OAuth (outcome: ${outcome})`);
                }
                // The sign-in can take minutes. Do not run the tool for a task that stopped.
                if (isAborted?.()) {
                    throw new Error(`The task stopped before the tool call to server ${serverName} could run again`);
                }
                try {
                    return await request(newConnection);
                }
                catch (retryError) {
                    if (retryError instanceof UnauthorizedError) {
                        throw new Error(`Authentication succeeded but server "${serverName}" still rejected the request. ` +
                            `This may indicate a token audience mismatch or server-side configuration issue.`);
                    }
                    throw retryError;
                }
            }
            throw error;
        }
    }
    /**
     * Helper method to update a specific tool list (alwaysAllow or disabledTools)
     * in the appropriate settings file.
     * @param serverName The name of the server to update
     * @param source Whether to update the global or project config
     * @param toolName The name of the tool to add or remove
     * @param listName The name of the list to modify ("alwaysAllow" or "disabledTools")
     * @param addTool Whether to add (true) or remove (false) the tool from the list
     */
    async updateServerToolList(serverName, source, toolName, listName, addTool) {
        // Find the connection with matching name and source
        const connection = this.findConnection(serverName, source);
        if (!connection) {
            throw new Error(`Server ${serverName} with source ${source} not found`);
        }
        await this.mutateServerConfig(serverName, source, (current) => {
            const list = z.array(z.string()).optional().parse(current[listName]) ?? [];
            return {
                [listName]: addTool ? [...new Set([...list, toolName])] : list.filter((name) => name !== toolName),
            };
        });
        const current = this.findConnection(serverName, source);
        if (current)
            current.server.tools = await this.fetchToolsList(serverName, source);
        await this.notifyWebviewOfServerChanges();
    }
    async toggleToolAlwaysAllow(serverName, source, toolName, shouldAllow) {
        try {
            await this.updateServerToolList(serverName, source, toolName, "alwaysAllow", shouldAllow);
        }
        catch (error) {
            this.showErrorMessage(`Failed to toggle always allow for tool "${toolName}" on server "${serverName}" with source "${source}"`, error);
            throw error;
        }
    }
    async toggleToolEnabledForPrompt(serverName, source, toolName, isEnabled) {
        try {
            // When isEnabled is true, we want to remove the tool from the disabledTools list.
            // When isEnabled is false, we want to add the tool to the disabledTools list.
            const addToolToDisabledList = !isEnabled;
            await this.updateServerToolList(serverName, source, toolName, "disabledTools", addToolToDisabledList);
        }
        catch (error) {
            this.showErrorMessage(`Failed to update settings for tool ${toolName}`, error);
            throw error; // Re-throw to ensure the error is properly handled
        }
    }
    /**
     * Handles enabling/disabling MCP globally
     * @param enabled Whether MCP should be enabled or disabled
     * @returns Promise<void>
     */
    async handleMcpEnabledChange(enabled) {
        if (!enabled) {
            // If MCP is being disabled, disconnect all servers with error handling
            const existingConnections = [...this.connections];
            const disconnectionErrors = [];
            for (const conn of existingConnections) {
                try {
                    await this.deleteConnection(conn.server.name, conn.server.source);
                }
                catch (error) {
                    const errorMessage = error instanceof Error ? error.message : String(error);
                    disconnectionErrors.push({
                        serverName: conn.server.name,
                        error: errorMessage,
                    });
                    console.error(`Failed to disconnect MCP server ${conn.server.name}: ${errorMessage}`);
                }
            }
            // If there were errors, notify the user
            if (disconnectionErrors.length > 0) {
                const errorSummary = disconnectionErrors.map((e) => `${e.serverName}: ${e.error}`).join("\n");
                vscode.window.showWarningMessage(t("mcp:errors.disconnect_servers_partial", {
                    count: disconnectionErrors.length,
                    errors: errorSummary,
                }));
            }
            // Re-initialize servers to track them in disconnected state
            try {
                await this.refreshAllConnections();
            }
            catch (error) {
                console.error(`Failed to refresh MCP connections after disabling: ${error}`);
                vscode.window.showErrorMessage(t("mcp:errors.refresh_after_disable"));
            }
        }
        else {
            // If MCP is being enabled, reconnect all servers
            try {
                await this.refreshAllConnections();
            }
            catch (error) {
                console.error(`Failed to refresh MCP connections after enabling: ${error}`);
                vscode.window.showErrorMessage(t("mcp:errors.refresh_after_enable"));
            }
        }
    }
    async dispose() {
        // Prevent multiple disposals
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;
        // Clear all debounce timers
        for (const timer of this.configChangeDebounceTimers.values()) {
            clearTimeout(timer);
        }
        this.configChangeDebounceTimers.clear();
        for (const flow of this.oauthFlows.values())
            flow.finish("removed");
        this.oauthTokenRetries.clear();
        this.removeAllFileWatchers();
        for (const connection of this.connections) {
            try {
                await this.deleteConnection(connection.server.name, connection.server.source);
            }
            catch (error) {
                console.error(`Failed to close connection for ${connection.server.name}:`, error);
            }
        }
        this.connections = [];
        this.serverListEvents.emit("changed");
        this.serverListEvents.removeAllListeners();
        if (this.settingsWatcher) {
            this.settingsWatcher.dispose();
            this.settingsWatcher = undefined;
        }
        if (this.projectMcpWatcher) {
            this.projectMcpWatcher.dispose();
            this.projectMcpWatcher = undefined;
        }
        this.disposables.forEach((d) => d.dispose());
    }
}
/** Keeps connection ownership and retry counters in the same source namespace. */
function connectionKey(name, source) {
    return `${name}:${source}`;
}
//# sourceMappingURL=McpHub.js.map