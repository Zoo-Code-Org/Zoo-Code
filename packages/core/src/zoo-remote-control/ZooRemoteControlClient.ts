import { partitionRemoteCommands } from "./bridgeHelpers.js"
import type {
	ZooRemoteCommandAck,
	ZooRemoteCommandsResponse,
	ZooRemoteEvent,
	ZooRemotePresence,
	ZooRemoteSnapshot,
} from "./types.js"

const REQUEST_TIMEOUT_MS = 30_000
// Twice the largest valid command batch, so entries past the batch limit still arrive and can be acked.
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export type ZooRemoteControlClientOptions = {
	/** The server that issued the session token. The token goes to this address and nowhere else. */
	getBaseUrl: () => string
	getSessionToken: () => string
	fetchFn?: typeof fetch
	log?: (message: string) => void
	/** Plain HTTP to this machine, for a development build talking to a local server. */
	allowLoopbackHttp?: boolean
}

/**
 * Thin HTTP client for /api/extension/remote/* using the Zoo session token.
 * Callers treat route-missing 404 as "server not ready" and back off.
 * Ack 404 (command_not_found) must not use the same backoff path.
 */
export class ZooRemoteControlClient {
	private readonly getBaseUrl: () => string
	private readonly getSessionToken: () => string
	private readonly fetchFn: typeof fetch
	private readonly log: (message: string) => void
	private readonly allowLoopbackHttp: boolean

	constructor(options: ZooRemoteControlClientOptions) {
		this.getBaseUrl = options.getBaseUrl
		this.getSessionToken = options.getSessionToken
		this.fetchFn = options.fetchFn ?? fetch
		this.log = options.log ?? (() => {})
		this.allowLoopbackHttp = options.allowLoopbackHttp ?? false
	}

	async postPresence(presence: ZooRemotePresence): Promise<{ ok: boolean; status: number }> {
		return this.request("POST", "/api/extension/remote/presence", presence)
	}

	async postEvents(instanceId: string, events: ZooRemoteEvent[]): Promise<{ ok: boolean; status: number }> {
		return this.request("POST", "/api/extension/remote/events", { instanceId, events })
	}

	async postSnapshot(snapshot: ZooRemoteSnapshot): Promise<{ ok: boolean; status: number }> {
		return this.request("POST", "/api/extension/remote/snapshot", snapshot)
	}

	async getCommands(instanceId: string): Promise<{
		ok: boolean
		status: number
		body?: ZooRemoteCommandsResponse
	}> {
		const result = await this.requestJson(
			"GET",
			`/api/extension/remote/commands?instanceId=${encodeURIComponent(instanceId)}`,
			undefined,
			{ parse: (data: unknown) => data },
		)
		if (!result.ok || result.body === undefined) return { ok: result.ok, status: result.status }

		const batch = partitionRemoteCommands(result.body)
		if (!batch) {
			this.log(`[ZooRemoteControl] GET /api/extension/remote/commands failed: invalid command envelope`)
			return { ok: false, status: 0 }
		}
		return { ok: true, status: result.status, body: batch }
	}

	async ackCommand(ack: ZooRemoteCommandAck): Promise<{ ok: boolean; status: number }> {
		return this.request("POST", `/api/extension/remote/commands/${encodeURIComponent(ack.commandId)}/ack`, ack)
	}

	private async request(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number }> {
		const result = await this.requestJson(method, path, body)
		return { ok: result.ok, status: result.status }
	}

	private async requestJson<T>(
		method: string,
		path: string,
		body: unknown | undefined,
		schema?: { parse: (data: unknown) => T },
	): Promise<{ ok: boolean; status: number; body?: T }> {
		const token = this.getSessionToken()
		if (!token) {
			return { ok: false, status: 401 }
		}

		const baseUrl = this.getBaseUrl().replace(/\/$/, "")
		if (!isAllowedBaseUrl(baseUrl, this.allowLoopbackHttp)) {
			this.log(`[ZooRemoteControl] ${method} ${path} refused: the session token is only sent over HTTPS`)
			return { ok: false, status: 0 }
		}
		const url = `${baseUrl}${path}`

		try {
			const response = await this.fetchFn(url, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/json",
					...(body !== undefined ? { "Content-Type": "application/json" } : {}),
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				// A redirect could carry the token and body to an address that was never checked.
				redirect: "error",
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			})

			if (!response.ok) {
				releaseBody(response)
				if (response.status !== 404) {
					this.log(`[ZooRemoteControl] ${method} ${path} -> ${response.status}`)
				}
				return { ok: false, status: response.status }
			}

			if (!schema) {
				releaseBody(response)
				return { ok: true, status: response.status }
			}

			const json: unknown = JSON.parse(await readBoundedText(response, MAX_RESPONSE_BYTES))
			return { ok: true, status: response.status, body: schema.parse(json) }
		} catch (error) {
			this.log(
				`[ZooRemoteControl] ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
			)
			return { ok: false, status: 0 }
		}
	}
}

function isAllowedBaseUrl(baseUrl: string, allowLoopbackHttp: boolean) {
	try {
		const { protocol, hostname } = new URL(baseUrl)
		if (protocol === "https:") return true
		return allowLoopbackHttp && protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
	} catch {
		return false
	}
}

async function readBoundedText(response: Response, maxBytes: number) {
	const declared = Number(response.headers.get("content-length"))
	if (declared > maxBytes) {
		releaseBody(response)
		throw new Error(`response larger than ${maxBytes} bytes`)
	}
	if (!response.body) return ""

	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		total += value.byteLength
		if (total > maxBytes) {
			reader.cancel().catch(() => {})
			throw new Error(`response larger than ${maxBytes} bytes`)
		}
		chunks.push(value)
	}
	const decoder = new TextDecoder()
	return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode()
}

/** Unread bodies keep their connection busy until they are collected. Not awaited: a cloned body's cancel can stay pending. */
function releaseBody(response: Response) {
	response.body?.cancel().catch(() => {})
}
