import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { McpOAuthClientProvider } from "../McpOAuthClientProvider"
import type { SecretStorageService } from "../SecretStorageService"

vi.mock("vscode", () => ({
	env: { openExternal: vi.fn() },
	Uri: { parse: vi.fn() },
	window: { showInformationMessage: vi.fn() },
}))

it("the real SDK sends a saved token but starts no second discovery after a 401", async () => {
	const serverUrl = "https://mcp.example.com/mcp"
	// The provider reads only getOAuthData in this case.
	const storage = {
		getOAuthData: vi.fn().mockResolvedValue({
			tokens: { access_token: "saved-token", refresh_token: "private-refresh", token_type: "Bearer" },
			expires_at: Date.now() + 60 * 60 * 1000,
			issuer: "https://auth.example.com",
		}),
	} as unknown as SecretStorageService
	const provider = await McpOAuthClientProvider.create(serverUrl, storage, undefined, { skipDiscovery: true })
	const fetchRequest = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
	const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
		authProvider: provider,
		fetch: fetchRequest,
	})

	await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toBeInstanceOf(UnauthorizedError)
	expect(fetchRequest).toHaveBeenCalledTimes(1)
	expect(String(fetchRequest.mock.calls[0][0])).toBe(serverUrl)
	expect(new Headers(fetchRequest.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer saved-token")
	expect(await provider.tokens()).toEqual({ access_token: "saved-token", token_type: "Bearer" })
	await provider.close()
})
