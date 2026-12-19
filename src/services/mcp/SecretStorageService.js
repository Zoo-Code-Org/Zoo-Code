/** Returns the shared identity for storage and pending refresh requests. */
export function getMcpOAuthStorageKey(serverUrl, clientId) {
    const namespace = "mcp.oauth.";
    const url = new URL(serverUrl);
    const normalizedPath = url.pathname.replace(/\/$/, "");
    const encodedPath = Buffer.from(normalizedPath).toString("base64url");
    if (clientId) {
        const encodedClientId = Buffer.from(clientId).toString("base64url");
        const encodedResource = Buffer.from(`${normalizedPath}${url.search}`).toString("base64url");
        return `${namespace}${url.protocol}//${url.host}.p-${encodedResource}.c-${encodedClientId}.data`;
    }
    // Dynamic registrations keep the legacy key for backward compatibility.
    const pathSuffix = normalizedPath ? `.${encodedPath}` : "";
    return `${namespace}${url.host}${pathSuffix}.data`;
}
/**
 * Thin wrapper around VS Code SecretStorage for persisting MCP OAuth tokens.
 * Tokens are stored per server path and optional static client ID. Dynamic
 * registrations keep the legacy per-server key for backward compatibility.
 */
export class SecretStorageService {
    _storage;
    /** Providers in this window share one refresh for each stored credential. */
    pendingRefreshes = new Map();
    constructor(context) {
        this._storage = context.secrets;
    }
    async getOAuthData(serverUrl, clientId) {
        const raw = await this._storage.get(getMcpOAuthStorageKey(serverUrl, clientId));
        if (!raw)
            return undefined;
        try {
            return JSON.parse(raw);
        }
        catch {
            return undefined;
        }
    }
    async saveOAuthData(serverUrl, data, clientId) {
        await this._storage.store(getMcpOAuthStorageKey(serverUrl, clientId), JSON.stringify(data));
    }
    async hasOAuthData(serverUrl, clientId) {
        const raw = await this._storage.get(getMcpOAuthStorageKey(serverUrl, clientId));
        return raw !== undefined;
    }
    async deleteOAuthData(serverUrl, clientId) {
        await this._storage.delete(getMcpOAuthStorageKey(serverUrl, clientId));
    }
    /**
     * Subscribe to changes for a specific server URL's OAuth data.
     * The callback fires (in all VS Code windows) immediately when another
     * window writes or deletes the token for this server.
     *
     * @returns A dispose function — call it to stop listening.
     */
    onDidChange(serverUrl, callback, clientId) {
        const key = getMcpOAuthStorageKey(serverUrl, clientId);
        const disposable = this._storage.onDidChange((e) => {
            if (e.key === key) {
                callback();
            }
        });
        return () => disposable.dispose();
    }
}
//# sourceMappingURL=SecretStorageService.js.map