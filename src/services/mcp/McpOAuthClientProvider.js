import * as vscode from "vscode";
import { TOKEN_EXPIRY_BUFFER_MS } from "./constants";
import { AUTHORIZATION_CODE_GRANT_TYPE, buildMcpOAuthClientMetadata, REFRESH_TOKEN_GRANT_TYPE, selectMcpOAuthGrantTypes, } from "./oauthMetadata";
import { getMcpOAuthStorageKey } from "./SecretStorageService";
import { startCallbackServer, stopCallbackServer } from "./utils/callbackServer";
import { fetchOAuthAuthServerMetadata, isSafeOAuthUrl } from "./utils/oauth";
/**
 * Implements the MCP SDK's OAuthClientProvider interface for VS Code.
 *
 * Responsibilities:
 *  - Stores/loads OAuth tokens via VS Code SecretStorage
 *  - Runs a local HTTP callback server to receive the authorization code
 *  - Opens the browser for the authorization redirect
 *  - Provides PKCE code verifier round-trip storage
 *
 * Usage pattern in McpHub:
 *  1. `const authProvider = await McpOAuthClientProvider.create(url, secretStorage)`
 *  2. Pass `authProvider` to `StreamableHTTPClientTransport({ authProvider })`
 *  3. `await client.connect(transport)` — may throw `UnauthorizedError`
 *  4. On `UnauthorizedError`: `code = await authProvider.waitForAuthCode()`
 *  5. `await transport.finishAuth(code)` then retry `client.connect(transport)`
 *  6. `await authProvider.close()` when done (success or permanent failure)
 */
export class McpOAuthClientProvider {
    _serverUrl;
    _secretStorage;
    _server;
    _port;
    _authCodePromise;
    _cancelCallbackServer;
    _tokenEndpointAuthMethod;
    _grantTypes;
    _scopes;
    _scopeConfigured;
    _state;
    _authServerMeta;
    _resourceIndicator;
    _resourceDisabled;
    _clientName;
    _configuredRedirectUri;
    _configuredClientId;
    // ── Static negative cache ────────────────────────────────────────────────
    // Remembers servers that returned no OAuth metadata so we can skip the
    // discovery probe on subsequent connection attempts (reconnect, restart).
    static _nonOAuthCache = new Map(); // serverUrl → timestamp
    static NON_OAUTH_TTL_MS = 30 * 60 * 1000; // 30 minutes
    static isKnownNonOAuth(serverUrl) {
        const ts = McpOAuthClientProvider._nonOAuthCache.get(serverUrl);
        if (ts === undefined)
            return false;
        if (Date.now() - ts > McpOAuthClientProvider.NON_OAUTH_TTL_MS) {
            McpOAuthClientProvider._nonOAuthCache.delete(serverUrl);
            return false;
        }
        return true;
    }
    static markNonOAuth(serverUrl) {
        McpOAuthClientProvider._nonOAuthCache.set(serverUrl, Date.now());
    }
    static clearNonOAuthCache(serverUrl) {
        if (serverUrl) {
            McpOAuthClientProvider._nonOAuthCache.delete(serverUrl);
        }
        else {
            McpOAuthClientProvider._nonOAuthCache.clear();
        }
    }
    // ── Instance fields ──────────────────────────────────────────────────────
    _codeVerifier;
    // Client info is kept in-memory only (not persisted) to avoid stale registrations
    // when the redirect URI port changes between sessions.
    _clientInfo;
    /** Stored by redirectToAuthorization(); opened on-demand via openBrowser(). */
    _pendingAuthorizationUrl = null;
    /** Resource used by the authorization request and subsequent token requests. */
    _effectiveResourceIndicator;
    /** Deduplicates concurrent _ensureCallbackServer() calls. */
    _ensureServerPromise = null;
    /** Callback promise most recently returned to a waitForAuthCode() caller. */
    _awaitedAuthCodePromise = null;
    /**
     * Rejected callback promise of a listener that failed while no caller was waiting.
     * The next waitForAuthCode() call reports it once instead of starting another listener.
     */
    _unreportedAuthCodeFailure = null;
    /** Stops a detached listener. A replacement listener waits for it because it may reuse the port. */
    _listenerCleanup = null;
    constructor(_serverUrl, _secretStorage, _server, _port, _authCodePromise, _cancelCallbackServer, _tokenEndpointAuthMethod, _grantTypes, _scopes, _scopeConfigured, _state, _authServerMeta, _resourceIndicator, _resourceDisabled, _clientName, _configuredRedirectUri, _configuredClientId) {
        this._serverUrl = _serverUrl;
        this._secretStorage = _secretStorage;
        this._server = _server;
        this._port = _port;
        this._authCodePromise = _authCodePromise;
        this._cancelCallbackServer = _cancelCallbackServer;
        this._tokenEndpointAuthMethod = _tokenEndpointAuthMethod;
        this._grantTypes = _grantTypes;
        this._scopes = _scopes;
        this._scopeConfigured = _scopeConfigured;
        this._state = _state;
        this._authServerMeta = _authServerMeta;
        this._resourceIndicator = _resourceIndicator;
        this._resourceDisabled = _resourceDisabled;
        this._clientName = _clientName;
        this._configuredRedirectUri = _configuredRedirectUri;
        this._configuredClientId = _configuredClientId;
        this._effectiveResourceIndicator = _resourceIndicator;
    }
    /**
     * Factory — discovers OAuth Authorization Server metadata once (RFC 9728 +
     * RFC 8414), starts the local callback server, and returns a ready provider.
     *
     * Discovery and callback-server startup both happen here so that:
     *  - `redirectUrl` (used by the SDK to build the authorization URL) is
     *    stable before any connect attempt.
     *  - The same metadata object is reused for client registration without a
     *    second network round-trip.
     */
    static async create(serverUrl, secretStorage, serverName, options) {
        let authServerMeta = null;
        let resourceIndicator = null;
        if (!options?.skipDiscovery) {
            // Fetch auth server metadata once.  Reused for:
            //  - selecting token_endpoint_auth_method / grant_types / scopes
            //  - pre-registering the client (registration_endpoint)
            //  - RFC 8707 resource indicator (injected into authorization URL)
            const discovery = await fetchOAuthAuthServerMetadata(serverUrl);
            authServerMeta = discovery?.authServerMeta ?? null;
            resourceIndicator = resolveResourceIndicator(options?.resource, discovery?.resourceIndicator);
            // Cache the result so subsequent connections can skip the probe.
            if (!authServerMeta) {
                McpOAuthClientProvider.markNonOAuth(serverUrl);
            }
        }
        // Extract auth-method preferences.
        // Supported methods: "none", "client_secret_post", and "client_secret_basic".
        const authMethods = authServerMeta?.token_endpoint_auth_methods_supported ?? [];
        const tokenEndpointAuthMethod = authMethods.includes("none")
            ? "none"
            : authMethods.includes("client_secret_basic") && !authMethods.includes("client_secret_post")
                ? "client_secret_basic"
                : "client_secret_post";
        const grantTypes = selectMcpOAuthGrantTypes(authServerMeta?.grant_types_supported);
        const configuredScope = options?.scope;
        const scopeConfigured = configuredScope !== undefined;
        const scopes = scopeConfigured
            ? configuredScope.split(/\s+/).filter((scope) => scope.length > 0)
            : (authServerMeta?.scopes_supported ?? []);
        const storedData = await secretStorage.getOAuthData(serverUrl, options?.clientId);
        const issuerMatches = typeof storedData?.issuer === "string" && storedData.issuer === authServerMeta?.issuer;
        const storedResourceIndicator = !resourceIndicator && options?.resource !== false && issuerMatches
            ? storedData?.resource_indicator
            : undefined;
        // Generate a CSRF state token for the OAuth flow.
        const state = Array.from(crypto.getRandomValues(new Uint8Array(16)))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        // We start the callback server lazily in `redirectToAuthorization()` or `waitForAuthCode()`.
        // We use a default port (0) initially; it will be updated when the server starts.
        const provider = new McpOAuthClientProvider(serverUrl, secretStorage, null, 0, null, null, tokenEndpointAuthMethod, grantTypes, scopes, scopeConfigured, state, authServerMeta, resourceIndicator, options?.resource === false, serverName || "Roo Code", options?.redirectUri, options?.clientId);
        if (storedResourceIndicator) {
            provider._effectiveResourceIndicator = storedResourceIndicator;
        }
        if (options?.clientId) {
            if (options.redirectUri) {
                getCallbackAddress(options.redirectUri);
            }
            else {
                // A static client skips DCR, which normally starts the callback server.
                // Start it here so the SDK never receives port 0 as redirect_uri.
                await provider._ensureCallbackServer();
            }
            provider._clientInfo = {
                client_id: options.clientId,
                redirect_uris: [provider.redirectUrl],
                token_endpoint_auth_method: "none",
            };
        }
        return provider;
    }
    // ── OAuthClientProvider interface ────────────────────────────────────────
    /** Whether this provider was created with OAuth metadata (discovery succeeded). */
    get hasMetadata() {
        return this._authServerMeta !== null;
    }
    get redirectUrl() {
        return this._configuredRedirectUri ?? `http://127.0.0.1:${this._port}/callback`;
    }
    _ensureCallbackServer() {
        // Guard against concurrent callers (e.g. redirectToAuthorization + registerClientIfNeeded
        // called in parallel) both passing the "server not yet started" check and each launching
        // their own startCallbackServer(), which would bind two ports and lose one handle.
        if (this._server)
            return Promise.resolve();
        if (!this._ensureServerPromise) {
            this._ensureServerPromise = this._doStartCallbackServer().finally(() => {
                this._ensureServerPromise = null;
            });
        }
        return this._ensureServerPromise;
    }
    async _doStartCallbackServer() {
        // A new listener belongs to a new authorization attempt, so an earlier failure no longer applies.
        this._unreportedAuthCodeFailure = null;
        if (this._listenerCleanup) {
            await this._listenerCleanup;
        }
        const { port: configuredPort, host, path } = getCallbackAddress(this._configuredRedirectUri);
        const { server, port, result, cancel } = await startCallbackServer(configuredPort ?? this._port, this._state, host, path);
        this._server = server;
        this._port = port;
        this._cancelCallbackServer = cancel;
        const authCodePromise = result.then((r) => {
            if (r.error)
                throw new Error(`OAuth authorization failed: ${r.error}`);
            if (!r.code)
                throw new Error("No authorization code received in callback");
            return r.code;
        });
        this._authCodePromise = authCodePromise;
        // Static clients can start this promise before waitForAuthCode() observes it.
        // Observe rejection now to prevent an unhandled rejection. A caller that is already
        // waiting receives the error from this promise; otherwise keep the rejected promise so
        // the next waitForAuthCode() call reports it instead of waiting on a new listener.
        void authCodePromise.catch(() => {
            // close() detaches this promise before it cancels the listener and stops it itself.
            if (this._authCodePromise !== authCodePromise)
                return;
            if (this._awaitedAuthCodePromise !== authCodePromise) {
                this._unreportedAuthCodeFailure = authCodePromise;
            }
            // Detach only the failed listener so a later authorization attempt starts a fresh one.
            // Keep the failed promise current for callers that are still resuming from startup.
            this._server = null;
            this._cancelCallbackServer = null;
            this._stopDetachedListener(server, cancel);
        });
    }
    /** Stops a listener that is no longer attached. A replacement listener waits because it may reuse the port. */
    _stopDetachedListener(server, cancel) {
        const cleanup = stopCallbackServerIgnoringErrors(server, cancel).finally(() => {
            if (this._listenerCleanup === cleanup) {
                this._listenerCleanup = null;
            }
        });
        this._listenerCleanup = cleanup;
    }
    state() {
        return this._state;
    }
    get clientMetadata() {
        return buildMcpOAuthClientMetadata({
            clientName: this._clientName,
            redirectUrl: this.redirectUrl,
            grantTypes: this._grantTypes,
            tokenEndpointAuthMethod: this._tokenEndpointAuthMethod,
        });
    }
    async clientInformation() {
        return this._clientInfo;
    }
    async saveClientInformation(info) {
        this._clientInfo = info;
    }
    /**
     * Registers this client with the authorization server if a
     * `registration_endpoint` is present in the pre-fetched auth server
     * metadata.  No-ops if already registered or if the server doesn't
     * support dynamic client registration.
     *
     * Called by McpHub before the first `client.connect()` attempt so that
     * `clientInformation()` returns a valid client_id and the SDK skips its
     * own registration step — which fails for issuers with path components
     * due to the same metadata discovery bug (see utils/oauth.ts for
     * upstream issue links).
     */
    async registerClientIfNeeded() {
        if (this._clientInfo)
            return; // already registered
        // Check if we have a cached client_id from previous registration
        const cachedData = await this._secretStorage.getOAuthData(this._serverUrl, this._configuredClientId);
        // Reuse the cached registration only for the issuer that created it. Otherwise
        // the stored client_secret would go to an authorization server the MCP server chose.
        if (cachedData?.client_info && cachedData.issuer === this._authServerMeta?.issuer) {
            // The SDK can start an authorization for a cached client without going
            // through DCR, so start the listener here too. redirectUrl then carries
            // the active port instead of 0, and redirectToAuthorization() keeps the
            // authorization URL's redirect_uri in sync with that port.
            // Preserve the cached client even if the callback listener cannot bind.
            this._clientInfo = cachedData.client_info;
            await this._ensureCallbackServer();
            // Use the full DCR response, override redirect_uris with the
            // current port (which may have changed between sessions).
            this._clientInfo = {
                ...cachedData.client_info,
                redirect_uris: [this.redirectUrl],
            };
            return;
        }
        if (!this._authServerMeta?.registration_endpoint)
            return; // DCR not supported
        assertSafeTokenEndpoint(this._authServerMeta.registration_endpoint);
        // For Dynamic Client Registration, we MUST have a stable redirect URI.
        // Ensure the callback server is started so we have a real port.
        await this._ensureCallbackServer();
        const response = await fetch(this._authServerMeta.registration_endpoint, {
            method: "POST",
            redirect: "manual",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
            },
            body: JSON.stringify(this.clientMetadata),
        });
        if (!response.ok) {
            throw new Error(`Dynamic client registration failed: HTTP ${response.status}`);
        }
        this._clientInfo = (await response.json());
    }
    /**
     * Returns the tokens without the refresh token. After a 401 the SDK refreshes at a server that
     * it discovers from server-controlled metadata, so only this provider uses the refresh token.
     */
    async tokens() {
        const tokens = await this._loadTokens();
        if (!tokens)
            return undefined;
        const { refresh_token: _refreshToken, ...accessTokens } = tokens;
        return accessTokens;
    }
    async _loadTokens() {
        const data = await this._secretStorage.getOAuthData(this._serverUrl, this._configuredClientId);
        if (!data)
            return undefined;
        // If the access token is still valid (with 5m buffer), return it.
        if (Date.now() < data.expires_at - TOKEN_EXPIRY_BUFFER_MS) {
            return data.tokens;
        }
        return this._refreshStoredTokens(data);
    }
    /** Refreshes once when the server rejects the stored access token before it expires. */
    async refreshRejectedAccessToken(rejectedAccessToken) {
        const data = await this._secretStorage.getOAuthData(this._serverUrl, this._configuredClientId);
        if (data?.tokens.access_token !== rejectedAccessToken)
            return undefined;
        return this._refreshStoredTokens(data);
    }
    async _refreshStoredTokens(data) {
        const refreshToken = data.tokens.refresh_token;
        if (!refreshToken)
            return undefined;
        // Without discovery the issuer is unknown. Keep the data for a later attempt.
        if (!this._authServerMeta) {
            console.warn("[MCP OAuth] Token refresh deferred: authorization server discovery is not available");
            return undefined;
        }
        // Keep credentials when this provider has different or older discovery data.
        // Only the issuer that issued the refresh token may receive it.
        if (data.issuer !== this._authServerMeta.issuer) {
            console.warn("[MCP OAuth] Token refresh deferred: stored and discovered issuers differ");
            return undefined;
        }
        // Restore the authorization resource after a restart only when the current
        // configuration or discovery did not already select one.
        if (!this._effectiveResourceIndicator && !this._resourceDisabled) {
            this._effectiveResourceIndicator = data.resource_indicator ?? null;
        }
        // Providers in this window share one refresh for the same stored credential.
        const refreshes = this._secretStorage.pendingRefreshes;
        const credential = JSON.stringify([
            getMcpOAuthStorageKey(this._serverUrl, this._configuredClientId),
            data.issuer,
            refreshToken,
        ]);
        let refresh = refreshes.get(credential);
        if (!refresh) {
            refresh = this.refreshAccessToken(refreshToken, data.client_info)
                .catch(async (error) => {
                console.error(`Failed to refresh MCP OAuth token for ${this._serverUrl}:`, error);
                // Delete only the stored token that the server rejected.
                if (error instanceof RefreshTokenRejectedError) {
                    const current = await this._secretStorage.getOAuthData(this._serverUrl, this._configuredClientId);
                    if (current?.tokens.refresh_token === refreshToken) {
                        await this._secretStorage.deleteOAuthData(this._serverUrl, this._configuredClientId);
                    }
                }
                return undefined;
            })
                .finally(() => {
                refreshes.delete(credential);
            });
            refreshes.set(credential, refresh);
        }
        return refresh;
    }
    async saveTokens(tokens, clientInfoOverride) {
        const expires_at = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : Date.now() + 3600 * 1000; // default 1 hour when server omits expires_in
        const clientInfo = clientInfoOverride ?? this._clientInfo;
        await this._secretStorage.saveOAuthData(this._serverUrl, {
            tokens,
            expires_at,
            ...(this._authServerMeta?.issuer ? { issuer: this._authServerMeta.issuer } : {}),
            ...(this._effectiveResourceIndicator ? { resource_indicator: this._effectiveResourceIndicator } : {}),
            ...(clientInfo ? { client_info: clientInfo } : {}),
        }, this._configuredClientId);
    }
    async redirectToAuthorization(authorizationUrl) {
        // Ensure the callback server is running so redirectUrl has a real port.
        // The server must be started here because the SDK calls this method as
        // part of its internal auth flow (before throwing UnauthorizedError back
        // to our caller).  We do NOT open the browser here — that is deferred to
        // openBrowser(), which McpHub calls only after the user confirms the toast.
        await this._ensureCallbackServer();
        // The listener can restart after the SDK builds this URL. Use its active port.
        // Cached registration also starts the listener before authorization.
        authorizationUrl.searchParams.set("redirect_uri", this.redirectUrl);
        // Workaround for SDK metadata discovery bug (see utils/oauth.ts for issue links).
        // The SDK's discoverOAuthMetadata() builds a wrong well-known URL for issuers
        // with path components, causing it to fall back to a default "/authorize" path.
        // We correct the URL using our pre-fetched metadata:
        //  1. Replace the origin+pathname with the real authorization_endpoint.
        //  2. Preserve all SDK-generated query params (client_id, code_challenge, etc.).
        //  3. Override SDK scopes when the configuration explicitly supplies a scope.
        //  4. Set an explicit or discovered RFC 8707 `resource` parameter. Preserve
        //     an SDK-generated value unless the configuration disables it.
        if (this._resourceIndicator) {
            authorizationUrl.searchParams.set("resource", this._resourceIndicator);
            this._effectiveResourceIndicator = this._resourceIndicator;
        }
        else if (this._resourceDisabled) {
            authorizationUrl.searchParams.delete("resource");
            this._effectiveResourceIndicator = null;
        }
        else {
            const sdkResourceIndicator = authorizationUrl.searchParams.get("resource");
            if (sdkResourceIndicator) {
                this._effectiveResourceIndicator = sdkResourceIndicator;
            }
            else if (this._effectiveResourceIndicator) {
                authorizationUrl.searchParams.set("resource", this._effectiveResourceIndicator);
            }
        }
        let correctedUrl = authorizationUrl;
        if (this._authServerMeta?.authorization_endpoint) {
            try {
                const fixed = new URL(this._authServerMeta.authorization_endpoint);
                // Validate the authorization_endpoint origin matches the issuer to prevent
                // a compromised metadata document from redirecting users to a phishing page.
                const expectedOrigin = this._authServerMeta.issuer
                    ? new URL(this._authServerMeta.issuer).origin
                    : new URL(this._serverUrl).origin;
                if (fixed.origin !== expectedOrigin) {
                    // Fall through and use the SDK-supplied URL unchanged
                    throw new Error(`authorization_endpoint origin mismatch: expected ${expectedOrigin}, got ${fixed.origin}`);
                }
                // Copy all query params generated by the SDK
                authorizationUrl.searchParams.forEach((value, key) => {
                    fixed.searchParams.set(key, value);
                });
                correctedUrl = fixed;
            }
            catch {
                // Fall through and use the original URL if correction fails
            }
        }
        if (this._scopeConfigured) {
            if (this._scopes.length > 0) {
                correctedUrl.searchParams.set("scope", this._scopes.join(" "));
            }
            else {
                correctedUrl.searchParams.delete("scope");
            }
        }
        else if (!correctedUrl.searchParams.has("scope") && this._scopes.length > 0) {
            correctedUrl.searchParams.set("scope", this._scopes.join(" "));
        }
        // Store the (possibly corrected) URL; it will be opened by openBrowser()
        // once the user confirms the "Authenticate" toast in McpHub.
        this._pendingAuthorizationUrl = correctedUrl;
    }
    /**
     * Opens the pending OAuth authorization URL in the system browser.
     * Must be called after `redirectToAuthorization()` has been invoked by the SDK.
     * McpHub calls this only after the user confirms the authentication toast.
     */
    async openBrowser() {
        const url = this._pendingAuthorizationUrl;
        if (!url) {
            throw new Error("No pending authorization URL — redirectToAuthorization() was not called");
        }
        // The server controls the metadata, so open only a web address.
        if (url.protocol !== "https:" && url.protocol !== "http:") {
            throw new Error(`The authorization URL uses an unsupported scheme: ${url.protocol}`);
        }
        try {
            await vscode.env.openExternal(vscode.Uri.parse(url.toString()));
        }
        catch {
            void vscode.window.showInformationMessage(`Please open this URL in your browser to authenticate: ${url}`);
        }
    }
    async saveCodeVerifier(codeVerifier) {
        this._codeVerifier = codeVerifier;
    }
    async codeVerifier() {
        if (!this._codeVerifier)
            throw new Error("No PKCE code verifier saved");
        return this._codeVerifier;
    }
    // ── Extra helpers for McpHub ─────────────────────────────────────────────
    /**
     * Resolves with the authorization code once the user completes the OAuth
     * browser flow and the local callback server receives the redirect.
     * Rejects on error or 5-minute timeout.
     *
     * If the listener failed before any caller waited, the first call rejects with
     * that failure without starting another listener. A later call starts a fresh one.
     */
    async waitForAuthCode() {
        if (!this._unreportedAuthCodeFailure && (!this._authCodePromise || !this._server)) {
            await this._ensureCallbackServer();
        }
        const unreportedFailure = this._unreportedAuthCodeFailure;
        if (unreportedFailure) {
            this._unreportedAuthCodeFailure = null;
            return unreportedFailure;
        }
        // A caller that waited for listener startup receives that listener's result, even when
        // another caller already took the failure while this caller was resuming.
        const authCodePromise = this._authCodePromise;
        this._awaitedAuthCodePromise = authCodePromise;
        return authCodePromise;
    }
    /**
     * Exchanges an authorization code for tokens by POSTing directly to the
     * `token_endpoint` from our pre-fetched metadata.
     *
     * This bypasses the SDK's `transport.finishAuth()` which internally re-runs
     * `discoverOAuthMetadata()` and hits the same broken URL construction for
     * issuers with path components (see utils/oauth.ts for upstream issue links).
     *
     * After a successful exchange the tokens are persisted via `saveTokens()`
     * so the next `client.connect()` call finds them in SecretStorage and
     * connects without another OAuth round-trip.
     *
     * @param authorizationCode  The code received in the OAuth callback redirect.
     * @param canSave  Returns false when a delete, disable, or cancel ended the sign-in during the request.
     * @throws When the token endpoint is unknown or the exchange request fails.
     */
    async exchangeCodeForTokens(authorizationCode, canSave = () => true) {
        if (!this._authServerMeta?.token_endpoint) {
            throw new Error("No token_endpoint in auth server metadata — cannot exchange code");
        }
        if (!this._clientInfo) {
            throw new Error("No client information — registerClientIfNeeded() must be called first");
        }
        assertSafeTokenEndpoint(this._authServerMeta.token_endpoint);
        const codeVerifier = await this.codeVerifier();
        // Build the token request body per RFC 6749 §4.1.3 + RFC 7636 §4.5.
        const params = {
            grant_type: AUTHORIZATION_CODE_GRANT_TYPE,
            code: authorizationCode,
            redirect_uri: this.redirectUrl,
            client_id: this._clientInfo.client_id,
            code_verifier: codeVerifier,
        };
        // RFC 8707: include resource indicator so servers that bind token requests
        // to a specific resource can validate the exchange.
        if (this._effectiveResourceIndicator) {
            params.resource = this._effectiveResourceIndicator;
        }
        const headers = { ...TOKEN_REQUEST_HEADERS };
        addClientAuthentication(headers, params, this._clientInfo, this._tokenEndpointAuthMethod);
        const response = await fetch(this._authServerMeta.token_endpoint, {
            method: "POST",
            redirect: "manual",
            headers,
            body: new URLSearchParams(params).toString(),
        });
        if (!response.ok) {
            throw new Error(`Token exchange failed: HTTP ${response.status}`);
        }
        const tokens = (await response.json());
        // A deleted, disabled, or cancelled sign-in must not save its token.
        if (!canSave())
            return;
        await this.saveTokens(tokens);
    }
    /**
     * Refreshes the access token using a refresh token.
     *
     * @param refreshToken The refresh token to use.
     * @param clientInfoOverride The registration stored with the refresh token.
     * @returns The new tokens.
     */
    async refreshAccessToken(refreshToken, clientInfoOverride) {
        if (!this._authServerMeta?.token_endpoint) {
            throw new Error("No token_endpoint in auth server metadata — cannot refresh token");
        }
        assertSafeTokenEndpoint(this._authServerMeta.token_endpoint);
        const clientInfo = clientInfoOverride ?? this._clientInfo;
        const clientId = clientInfo?.client_id;
        if (!clientInfo || !clientId) {
            throw new Error("No client information — registerClientIfNeeded() must be called first");
        }
        const params = {
            grant_type: REFRESH_TOKEN_GRANT_TYPE,
            refresh_token: refreshToken,
            client_id: clientId,
        };
        // RFC 8707: include resource indicator in refresh requests too.
        if (this._effectiveResourceIndicator) {
            params.resource = this._effectiveResourceIndicator;
        }
        const headers = { ...TOKEN_REQUEST_HEADERS };
        addClientAuthentication(headers, params, clientInfo, this._tokenEndpointAuthMethod);
        const response = await fetch(this._authServerMeta.token_endpoint, {
            method: "POST",
            redirect: "manual",
            headers,
            body: new URLSearchParams(params).toString(),
        });
        if (!response.ok) {
            const errorBody = await response.text().catch(() => "");
            let errorCode;
            try {
                const body = JSON.parse(errorBody);
                if (body && typeof body === "object" && "error" in body)
                    errorCode = body.error;
            }
            catch {
                // A non-JSON response is not an OAuth rejection.
            }
            if (response.status === 400 && errorCode === "invalid_grant")
                throw new RefreshTokenRejectedError();
            const oauthError = typeof errorCode === "string" ? ` (${errorCode})` : "";
            throw new Error(`Token refresh failed: HTTP ${response.status}${oauthError}`);
        }
        const tokens = (await response.json());
        const mergedTokens = {
            ...tokens,
            refresh_token: tokens.refresh_token ?? refreshToken,
        };
        const current = await this._secretStorage.getOAuthData(this._serverUrl, this._configuredClientId);
        if (current?.tokens.refresh_token !== refreshToken) {
            throw new Error("OAuth token refresh is no longer current");
        }
        await this.saveTokens(mergedTokens, clientInfo);
        return mergedTokens;
    }
    /** Close the local callback server. Always call this when done. */
    async close() {
        // If a server startup is in flight, wait for it to finish so we don't
        // close before _server is set (which would leave a dangling server).
        if (this._ensureServerPromise) {
            await this._ensureServerPromise.catch(() => { });
        }
        // A closed flow must not report its failure to a later flow.
        this._unreportedAuthCodeFailure = null;
        const server = this._server;
        if (server) {
            const cancel = this._cancelCallbackServer ?? (() => { });
            // Detach before cancelling so the rejection handler does not record the cancellation.
            this._server = null;
            this._cancelCallbackServer = null;
            this._authCodePromise = null;
            this._stopDetachedListener(server, cancel);
        }
        if (this._listenerCleanup) {
            await this._listenerCleanup;
        }
    }
}
/** Stops a callback listener. A cleanup error must not replace the callback error. */
async function stopCallbackServerIgnoringErrors(server, cancel) {
    try {
        await stopCallbackServer(server, cancel);
    }
    catch {
        // The callback result, not the cleanup result, is the error that callers report.
    }
}
function resolveResourceIndicator(configured, discovered) {
    if (configured === false)
        return null;
    if (configured && configured !== "auto")
        return configured;
    return discovered ?? null;
}
function getCallbackAddress(redirectUri) {
    if (!redirectUri)
        return { host: "127.0.0.1", path: "/callback" };
    const url = new URL(redirectUri);
    if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
        throw new Error("MCP OAuth redirectUri must use a loopback host");
    }
    if (url.protocol !== "http:") {
        throw new Error("MCP OAuth redirectUri must use HTTP on a loopback host");
    }
    // Authorization servers with pre-registered clients may require a specific path.
    if (url.pathname === "/") {
        throw new Error("MCP OAuth redirectUri must specify a callback path");
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new Error("MCP OAuth redirectUri must not contain credentials, a query, or a fragment");
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("MCP OAuth redirectUri must specify a valid port");
    }
    return { port, host: url.hostname, path: url.pathname };
}
/** A token endpoint rejected the refresh grant with a structured HTTP 400 response. */
class RefreshTokenRejectedError extends Error {
    constructor() {
        super("OAuth refresh grant rejected");
    }
}
export class UnsafeOAuthEndpointError extends Error {
}
/** Checks transport before a token request sends credentials. */
function assertSafeTokenEndpoint(value) {
    if (!isSafeOAuthUrl(new URL(value)))
        throw new UnsafeOAuthEndpointError("Unsafe OAuth endpoint");
}
const TOKEN_REQUEST_HEADERS = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
};
/** Adds the client credentials to the headers or the body, with one method for code exchange and refresh. */
function addClientAuthentication(headers, params, client, fallback) {
    const method = client.token_endpoint_auth_method ?? fallback;
    if (!client.client_secret)
        return;
    if (method === "client_secret_post")
        params.client_secret = client.client_secret;
    if (method !== "client_secret_basic")
        return;
    const encode = (value) => new URLSearchParams({ value }).toString().slice("value=".length);
    headers.Authorization = `Basic ${Buffer.from(`${encode(client.client_id)}:${encode(client.client_secret)}`).toString("base64")}`;
}
//# sourceMappingURL=McpOAuthClientProvider.js.map