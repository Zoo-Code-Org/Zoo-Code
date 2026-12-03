import type { ExtensionContext } from "vscode"
import { z } from "zod"
import { providerIdentifiers } from "@roo-code/types"

export const KIMI_CODE_OAUTH_CONFIG = {
	authHost: "https://auth.kimi.com",
	deviceAuthorizationEndpoint: "https://auth.kimi.com/api/oauth/device_authorization",
	tokenEndpoint: "https://auth.kimi.com/api/oauth/token",
	deviceGrantType: "urn:ietf:params:oauth:grant-type:device_code",
	// Kimi Code's official public client ID for the OAuth device flow.
	// Source: Kimi Code CLI's published OAuth integration.
	clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
} as const

const KIMI_CODE_CREDENTIALS_KEY = "kimi-code-oauth-credentials"
const TOKEN_EXPIRY_BUFFER_MS = 60_000
const OAUTH_REQUEST_TIMEOUT_MS = 30_000

const credentialsSchema = z.object({
	type: z.literal(providerIdentifiers.kimiCode),
	accessToken: z.string().min(1),
	refreshToken: z.string().min(1),
	expiresAt: z.number(),
	tokenType: z.string().optional(),
})

const deviceAuthorizationSchema = z.object({
	device_code: z.string().min(1),
	user_code: z.string().min(1),
	verification_uri: z.string().url(),
	verification_uri_complete: z.string().url().optional(),
	expires_in: z.number().positive(),
	interval: z.number().positive().optional(),
})

const tokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	expires_in: z.number().positive(),
	token_type: z.string().optional(),
})

const oauthErrorSchema = z.object({
	error: z.string(),
	error_description: z.string().optional(),
})

export type KimiCodeCredentials = z.infer<typeof credentialsSchema>

export type KimiCodeOAuthState = {
	status: "idle" | "authorizing" | "polling" | "authenticated" | "error"
	userCode?: string
	verificationUri?: string
	expiresAt?: number
	error?: string
}

export type KimiCodeDeviceAuthorization = {
	userCode: string
	verificationUri: string
	verificationUriComplete?: string
	expiresAt: number
}

class KimiCodeOAuthError extends Error {
	constructor(
		message: string,
		public readonly code?: string,
	) {
		super(message)
		this.name = "KimiCodeOAuthError"
	}
}

/** The request deadline's own failure, typed so a timeout is distinguishable from a
 * cancellation without reading its message. The name follows the timeout contract the
 * repository already uses for provider timeouts (abort-signal.ts classifies a signal whose
 * reason is named "TimeoutError", and openai.ts:700 treats that name as a timeout rather
 * than a user cancellation); the message is the string the deadline already raised as a
 * plain Error, so nothing that prints it sees new text. */
class KimiCodeOAuthTimeoutError extends Error {
	constructor() {
		super("Kimi Code OAuth request timed out")
		this.name = "TimeoutError"
	}
}

/** The cancellation contract shared with the provider layer: name AbortError, cause kept. */
function createOAuthAbortError(cause?: unknown): Error {
	const error = new Error("The Kimi Code OAuth request was aborted")
	error.name = "AbortError"
	if (cause !== undefined) error.cause = cause
	return error
}

/** A form POST whose caller-stop contract ends at the response headers. postForm detaches the
 * abort forwarder as soon as the headers arrive, so an abort during the body read no longer
 * cancels the underlying response: only the request deadline bounds that read, and a pair that
 * is already on the wire is kept. `settle` clears the deadline timer and detaches whatever
 * forwarder is still registered; on the no-response path it is the only cleanup that runs. */
interface CancellingPost {
	response: Response
	settle: () => void
}

async function postForm(
	endpoint: string,
	values: Record<string, string>,
	signal?: AbortSignal,
): Promise<CancellingPost> {
	const controller = new AbortController()
	const forwardAbort = () => controller.abort(signal?.reason)
	if (signal?.aborted) forwardAbort()
	else signal?.addEventListener("abort", forwardAbort, { once: true })
	const timeout = setTimeout(() => controller.abort(new KimiCodeOAuthTimeoutError()), OAUTH_REQUEST_TIMEOUT_MS)
	const settle = () => {
		signal?.removeEventListener("abort", forwardAbort)
		clearTimeout(timeout)
	}
	try {
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams(values).toString(),
			signal: controller.signal,
		})
		// The caller's stop no longer abandons the body: only the request deadline bounds the rest of
		// the read, and a pair that is already on the wire is kept.
		signal?.removeEventListener("abort", forwardAbort)
		return { response, settle }
	} catch (error) {
		// Nothing will read a body from a POST that never produced a response, so the forwarder
		// is detached on this path and nothing else.
		settle()
		// Classify from the CALLER signal: only a rejection that came from the caller's own abort
		// is normalized. The caller's reason can be an ordinary Error and fetch forwards it
		// verbatim, and an independent OAuth/network failure that merely races the abort must be
		// thrown unchanged. The internal timeout is never normalized here: timeout errors are
		// rethrown as they are so callers can distinguish a stalled POST from a cancellation.
		const callerAborted = signal?.aborted === true
		const isCallerAbortRejection =
			callerAborted && (error === signal?.reason || (error instanceof Error && error.name === "AbortError"))
		if (isCallerAbortRejection) {
			throw createOAuthAbortError(error)
		}
		throw error
	}
}
async function readOAuthError(response: Response): Promise<KimiCodeOAuthError> {
	const text = await response.text()
	try {
		const parsed = oauthErrorSchema.parse(JSON.parse(text))
		return new KimiCodeOAuthError(parsed.error_description ?? parsed.error, parsed.error)
	} catch {
		return new KimiCodeOAuthError(`OAuth request failed: ${response.status} ${response.statusText} - ${text}`)
	}
}

export async function requestDeviceAuthorization(signal?: AbortSignal) {
	const { response, settle } = await postForm(
		KIMI_CODE_OAUTH_CONFIG.deviceAuthorizationEndpoint,
		{ client_id: KIMI_CODE_OAUTH_CONFIG.clientId },
		signal,
	)
	try {
		if (!response.ok) throw await readOAuthError(response)
		return deviceAuthorizationSchema.parse(await response.json())
	} finally {
		settle()
	}
}

async function requestDeviceToken(deviceCode: string, signal?: AbortSignal): Promise<KimiCodeCredentials> {
	const { response, settle } = await postForm(
		KIMI_CODE_OAUTH_CONFIG.tokenEndpoint,
		{
			grant_type: KIMI_CODE_OAUTH_CONFIG.deviceGrantType,
			device_code: deviceCode,
			client_id: KIMI_CODE_OAUTH_CONFIG.clientId,
		},
		signal,
	)
	try {
		if (!response.ok) throw await readOAuthError(response)
		const tokens = tokenResponseSchema.parse(await response.json())
		if (!tokens.refresh_token) throw new Error("Kimi Code OAuth did not return a refresh token")
		return {
			type: providerIdentifiers.kimiCode,
			accessToken: tokens.access_token,
			refreshToken: tokens.refresh_token,
			expiresAt: Date.now() + tokens.expires_in * 1000,
			tokenType: tokens.token_type,
		}
	} finally {
		settle()
	}
}

export async function refreshKimiCodeAccessToken(
	credentials: KimiCodeCredentials,
	signal?: AbortSignal,
): Promise<KimiCodeCredentials> {
	// The caller's signal aborts the token POST itself, not just the caller's wait: a cancelled
	// task must not keep a refresh request in flight before the server answers.
	const { response, settle } = await postForm(
		KIMI_CODE_OAUTH_CONFIG.tokenEndpoint,
		{
			grant_type: "refresh_token",
			refresh_token: credentials.refreshToken,
			client_id: KIMI_CODE_OAUTH_CONFIG.clientId,
		},
		signal,
	)
	try {
		// The provider rotated the refresh token when it answered, so the pair in this body is the
		// only copy of it. The save runs through the ownership check below.
		if (!response.ok) throw await readOAuthError(response)
		const tokens = tokenResponseSchema.parse(await response.json())
		return {
			type: providerIdentifiers.kimiCode,
			accessToken: tokens.access_token,
			refreshToken: tokens.refresh_token ?? credentials.refreshToken,
			expiresAt: Date.now() + tokens.expires_in * 1000,
			tokenType: tokens.token_type ?? credentials.tokenType,
		}
	} finally {
		settle()
	}
}

const delay = (milliseconds: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const timeout = signal.aborted
			? undefined
			: setTimeout(() => {
					signal.removeEventListener("abort", onAbort)
					resolve()
				}, milliseconds)
		const onAbort = () => {
			if (timeout) clearTimeout(timeout)
			reject(new Error("Kimi Code authorization was cancelled"))
		}
		if (signal.aborted) {
			onAbort()
			return
		}
		signal.addEventListener("abort", onAbort, { once: true })
	})

export class KimiCodeOAuthManager {
	private context: ExtensionContext | null = null
	private credentials: KimiCodeCredentials | null = null
	private state: KimiCodeOAuthState = { status: "idle" }
	// One shared refresh POST with independent waiter cancellation: each caller races the shared
	// promise against its own signal. The POST is never aborted on a detach - the server rotates the
	// refresh token when it answers, so a pair on the wire is the only copy of it.
	private refreshPromise: Promise<string | null> | null = null
	private refreshController: AbortController | null = null
	private refreshWaiters: Set<{ signal?: AbortSignal }> | null = null
	// Commit phase: the controller of the refresh whose token POST has resolved and whose rotated pair
	// is on its way to SecretStorage. It must not lose ownership of that write: the rotated refresh
	// token is issued once, so rolling back the only copy strands the next launch at the sign-in
	// screen. A replacement refresh waits for this phase to end instead of racing the store.
	private refreshCommitting: AbortController | null = null
	private credentialWrites: Promise<unknown> = Promise.resolve()
	// Sign-out fence: while credentials are being cleared no new refresh may start, so the drain
	// in clearCredentials() terminates and a caller cannot re-install what its delete removes. The
	// fence is a count rather than a flag because two sign-outs can overlap - the first one's
	// finally must not open the gate while the second is still draining its own delete.
	private clearFenceCount = 0
	private pollingPromise: Promise<KimiCodeCredentials> | null = null
	private pollingController: AbortController | null = null
	private credentialsGeneration = 0
	private authorizationGeneration = 0

	initialize(context: ExtensionContext): void {
		this.context = context
	}

	getState(): KimiCodeOAuthState {
		return { ...this.state }
	}

	private async loadCredentials(): Promise<KimiCodeCredentials | null> {
		if (this.credentials) return this.credentials
		const stored = await this.context?.secrets.get(KIMI_CODE_CREDENTIALS_KEY)
		if (!stored) return null
		try {
			this.credentials = credentialsSchema.parse(JSON.parse(stored))
			return this.credentials
		} catch {
			await this.context?.secrets.delete(KIMI_CODE_CREDENTIALS_KEY)
			return null
		}
	}

	/**
	 * Queue one task on the credential chain. SecretStorage keeps no ordering of its own, so two
	 * writes can land out of order and the earlier-issued one can overwrite the newer value. Every
	 * store, and every delete that a save decides on, runs here one at a time.
	 */
	private queueCredentialWrite<T>(task: () => Promise<T>): Promise<T> {
		const queued = this.credentialWrites.then(task)
		this.credentialWrites = queued.catch(() => false)
		return queued
	}

	private saveCredentials(credentials: KimiCodeCredentials, isCurrent: () => boolean = () => true): Promise<boolean> {
		return this.queueCredentialWrite(() => this.writeCredentials(credentials, isCurrent))
	}

	private async writeCredentials(credentials: KimiCodeCredentials, isCurrent: () => boolean): Promise<boolean> {
		if (!this.context) throw new Error("Kimi Code OAuth manager is not initialized")
		if (!isCurrent()) return false
		const serialized = JSON.stringify(credentials)
		try {
			await this.context.secrets.store(KIMI_CODE_CREDENTIALS_KEY, serialized)
		} catch (error) {
			// Ownership is re-read here: a sign-in cancelled while this store was in flight lost its
			// pair, so the fallback below must not install it or claim the manager is authenticated.
			// A refresh that still owns its result keeps the pair: the server rotated it once, and
			// dropping it would strand the next launch at the sign-in screen.
			if (!isCurrent()) throw error
			// The server already rotated the pair, so a failed store must not discard it: it stays in
			// memory, the next request keeps working, and the next save retries the store.
			this.credentials = credentials
			this.state = { status: "authenticated" }
			throw error
		}
		if (!isCurrent()) {
			// The rollback is read, compare, delete on a SecretStorage that has no compare-and-delete, so the
			// value can change after it is read. The read is repeated immediately before the delete: a newer
			// sign-in or replacement save that lands in between is caught before the delete is issued instead
			// of being removed by it. A generation re-check cannot stand in for that - this branch is only
			// reached because the caller already lost ownership - and without a CAS primitive the window
			// narrows but never closes: a write that lands after the second read, or from another extension
			// host sharing the same secret, can still be removed by the delete already in flight. The
			// credential chain orders every write this host makes; a second host sharing the secret is
			// outside it, which is the residual window this comment records.
			const stored = await this.context.secrets.get(KIMI_CODE_CREDENTIALS_KEY)
			if (stored === serialized && (await this.context.secrets.get(KIMI_CODE_CREDENTIALS_KEY)) === serialized) {
				await this.context.secrets.delete(KIMI_CODE_CREDENTIALS_KEY)
			}
			return false
		}
		// Install under a new generation: a delayed invalid_grant from an older refresh
		// (whose captured generation is now stale) can no longer clear what this save put in.
		this.credentialsGeneration++
		this.credentials = credentials
		this.state = { status: "authenticated" }
		return true
	}

	async clearCredentials(): Promise<void> {
		this.credentialsGeneration++
		this.cancelAuthorization()
		// Sign-out fences the refresh path. The capture-and-await only waited for the refresh that
		// existed at entry, so a refresh started during that await could still store credentials
		// after the delete. Holding the fence across the await closes that window instead of
		// re-polling for a refresh that cannot appear: the only startRefresh() call site is
		// getAccessToken(), downstream of the fence check below, so while the fence is held no new
		// refresh can begin and the entry-captured one is the only work the delete has to wait for.
		// A second sign-out raises the count, so its own finally is the one that opens the gate.
		this.clearFenceCount++
		try {
			const refreshPromise = this.refreshPromise
			if (refreshPromise) {
				await refreshPromise.catch(() => null)
			}
			// The delete stays outside the write chain: the fence already keeps a refresh from starting,
			// and the host's own secret sequencer orders this delete against a sign-in write (the two
			// callers cannot interleave). Putting it on the chain would invert the sign-out-wins rows.
			await this.context?.secrets.delete(KIMI_CODE_CREDENTIALS_KEY)
			this.credentials = null
			this.state = { status: "idle" }
		} finally {
			this.clearFenceCount--
		}
	}

	async isAuthenticated(): Promise<boolean> {
		return (await this.getAccessToken()) !== null
	}

	async getAccessToken(forceRefresh = false, signal?: AbortSignal): Promise<string | null> {
		// The generation is read before the credential pair, not after it. The pair arrives across
		// loadCredentials' await, and a device sign-in can install during that await: reading the
		// generation afterwards pairs an older refresh with the newer sign-in's generation, which makes
		// the older refresh look current to every ownership check below and lets its verdict delete, or
		// its rotated pair overwrite, what the sign-in just stored. Capturing it here ties the generation
		// to the pair this refresh actually posts. A refresh whose snapshot was superseded then answers
		// its caller with null even though the newer pair is valid; whether that caller should retry
		// with the newer pair is a separate decision, and it is not taken here.
		const generation = this.credentialsGeneration
		const credentials = await this.loadCredentials()
		// Cancellation is checked before any early answer, including the empty-credentials one: a caller
		// that cancelled while the secret read was pending must reach the cancellation. Answering null
		// here surfaces as the sign-in error in the caller's resolveAccessToken, and its post-preparation
		// throwIfAborted never runs because prepareRequest already threw. A caller that arrives
		// mid-sign-out has no token to be served either: starting a refresh would duplicate the one the
		// sign-out is draining and could re-install what its delete removes.
		if (signal?.aborted) throw createOAuthAbortError()
		// The fence is read before the cached answer: during sign-out the cached pair is still in
		// memory while its delete is queued, so serving it would hand out a token being removed.
		if (this.clearFenceCount > 0) return null
		if (!credentials) return null
		if (!forceRefresh && Date.now() < credentials.expiresAt - TOKEN_EXPIRY_BUFFER_MS) {
			return credentials.accessToken
		}
		// A pending refresh whose controller was already aborted can never settle successfully:
		// start a replacement even if the old promise has not run its finally yet. A refresh that
		// is committing its own write is the exception - it still settles with that write's token.
		if (!this.refreshPromise || (this.refreshController?.signal.aborted && !this.refreshCommitting)) {
			this.startRefresh(credentials, generation)
		}
		return this.awaitRefresh(signal)
	}

	/**
	 * Start the shared refresh POST; callers join it through awaitRefresh(). The generation arrives
	 * with the pair it was read next to, so a sign-in that installs while the credential read is
	 * pending makes this refresh stale on purpose instead of current by accident.
	 */
	private startRefresh(credentials: KimiCodeCredentials, generation: number): void {
		const controller = new AbortController()
		this.refreshController = controller
		this.refreshWaiters = new Set()
		// Only this refresh may change persisted state: its captured generation must still be current
		// and its controller must not have been cancelled. A replacement refresh can start only after
		// this refresh's controller was aborted (the check in getAccessToken), so the cancellation half
		// is what keeps a cancelled refresh from advancing the generation while a replacement that
		// captured the same generation is still storing - without it, that replacement would fail its
		// own post-store check and delete the credentials it had just written. The commit phase is the
		// one window where a cancellation no longer revokes ownership: the write it would roll back is
		// the rotated pair this very refresh obtained, and no later POST can re-issue it.
		const ownsThisRefresh = () =>
			generation === this.credentialsGeneration &&
			this.refreshController === controller &&
			(this.refreshCommitting === controller || !controller.signal.aborted)
		this.refreshPromise = refreshKimiCodeAccessToken(credentials, controller.signal)
			.then(async (next) => {
				// A pair that arrives after this refresh was replaced is dropped: a replacement was
				// started because this POST looked dead, and its answer owns the stored value now.
				if (this.refreshController !== controller) return null
				// The POST resolved, so the save that follows owns its write until it settles.
				this.refreshCommitting = controller
				if (!(await this.saveCredentials(next, ownsThisRefresh))) return null
				return next.accessToken
			})
			.catch(async (error) => {
				// A stale refresh must not clear credentials a newer sign-in installed: the
				// generation only changes when a save lands or credentials are cleared, so a
				// mismatch here means this POST's verdict belongs to superseded credentials.
				// The clear runs on the credential chain, and the generation is re-checked inside the
				// queued task: a save that queued before this verdict must not be deleted by it.
				if (error instanceof KimiCodeOAuthError && error.code === "invalid_grant") {
					await this.queueCredentialWrite(async () => {
						if (generation !== this.credentialsGeneration) return false
						this.credentialsGeneration++
						await this.context?.secrets.delete(KIMI_CODE_CREDENTIALS_KEY)
						this.credentials = null
						this.state = { status: "idle" }
						return true
					})
				}
				// The request deadline is the one failure re-raised rather than answered with null: it is
				// typed, and answering null for it would reach the caller as the generic "sign in from
				// provider settings" error even though the pair is intact and a retry could succeed.
				if (error instanceof KimiCodeOAuthTimeoutError) throw error
				// Waiter detachment does not abort the shared POST. This guard covers an abort from
				// another source, and reaches each caller as one instead of the "not authenticated" null path.
				if (controller.signal.aborted) throw createOAuthAbortError()
				return null
			})
			.finally(() => {
				// Only the refresh that is committing may clear the marker. An older refresh can still
				// be draining its invalid_grant delete when a replacement has already started saving;
				// an unconditional reset here would drop the replacement's marker, and its next
				// ownership check would then roll back the rotated pair it had just stored.
				if (this.refreshCommitting === controller) this.refreshCommitting = null
				// A replacement refresh may have started while this one was settling: only the
				// still-current refresh may clear the shared state, so a replaced refresh cannot
				// drop the response-phase flag of the one that took over.
				if (this.refreshController !== controller) return
				this.refreshPromise = null
				this.refreshController = null
				this.refreshWaiters = null
			})
		// Callers observe the rejection through awaitRefresh(); this guard keeps a refresh whose
		// waiters all detached from surfacing as an unhandled rejection in the extension host.
		void this.refreshPromise.catch(() => {})
	}

	/**
	 * Wait for the shared refresh with this caller's own cancellation: an abort detaches only this
	 * waiter and the shared POST keeps running while another caller still needs it.
	 */
	private awaitRefresh(signal?: AbortSignal): Promise<string | null> {
		const promise = this.refreshPromise
		const waiters = this.refreshWaiters
		if (!promise) return Promise.resolve(null)
		if (!waiters) return promise

		const waiter: { signal?: AbortSignal } = { signal }
		waiters.add(waiter)
		if (!signal) {
			// A caller without an AbortSignal cannot detach: keep it registered until the shared
			// POST settles so an aborting signaled caller cannot cancel a refresh this caller needs.
			return promise.finally(() => waiters.delete(waiter))
		}
		if (signal.aborted) {
			// A waiter that stops only drops its own wait: the shared POST is not cancelled, because a
			// token the server already rotated cannot be produced again.
			waiters.delete(waiter)
			return Promise.reject(createOAuthAbortError(signal.reason))
		}
		return new Promise<string | null>((resolve, reject) => {
			let settled = false
			const cleanup = () => {
				settled = true
				waiters.delete(waiter)
				signal.removeEventListener("abort", onAbort)
			}
			const onAbort = () => {
				if (settled) return
				cleanup()
				// The caller's own reason is kept as the cause, so the provider layer can report what
				// stopped the request instead of a bare abort.
				reject(createOAuthAbortError(signal.reason))
			}
			signal.addEventListener("abort", onAbort, { once: true })
			void promise.then(
				(value) => {
					if (settled) return
					cleanup()
					resolve(value)
				},
				(error) => {
					if (settled) return
					cleanup()
					reject(error)
				},
			)
		})
	}

	async forceRefreshAccessToken(signal?: AbortSignal): Promise<string | null> {
		return this.getAccessToken(true, signal)
	}

	async startAuthorization(): Promise<KimiCodeDeviceAuthorization> {
		this.cancelAuthorization()
		const generation = ++this.authorizationGeneration
		this.state = { status: "authorizing" }
		const controller = new AbortController()
		this.pollingController = controller
		try {
			const device = await requestDeviceAuthorization(controller.signal)
			if (generation !== this.authorizationGeneration || this.pollingController !== controller) {
				throw new Error("Kimi Code authorization was cancelled")
			}
			const expiresAt = Date.now() + device.expires_in * 1000
			const verificationUri = device.verification_uri_complete ?? device.verification_uri
			this.state = {
				status: "polling",
				userCode: device.user_code,
				verificationUri,
				expiresAt,
			}
			this.pollingPromise = this.pollForToken(
				device.device_code,
				expiresAt,
				device.interval ?? 5,
				controller,
				generation,
			)
			return {
				userCode: device.user_code,
				verificationUri: device.verification_uri,
				verificationUriComplete: device.verification_uri_complete,
				expiresAt,
			}
		} catch (error) {
			if (generation === this.authorizationGeneration && this.pollingController === controller) {
				this.state = { status: "error", error: error instanceof Error ? error.message : String(error) }
				this.pollingController = null
			}
			throw error
		}
	}

	waitForAuthorization(): Promise<KimiCodeCredentials> {
		if (!this.pollingPromise) throw new Error("No Kimi Code authorization is in progress")
		return this.pollingPromise
	}

	cancelAuthorization(): void {
		this.authorizationGeneration++
		this.pollingController?.abort()
		this.pollingController = null
		this.pollingPromise = null
		if (this.state.status === "authorizing" || this.state.status === "polling") this.state = { status: "idle" }
	}

	private async pollForToken(
		deviceCode: string,
		expiresAt: number,
		initialIntervalSeconds: number,
		controller: AbortController,
		generation: number,
	): Promise<KimiCodeCredentials> {
		let intervalSeconds = initialIntervalSeconds
		try {
			while (Date.now() < expiresAt) {
				await delay(intervalSeconds * 1000, controller.signal)
				try {
					const credentials = await requestDeviceToken(deviceCode, controller.signal)
					if (generation !== this.authorizationGeneration || this.pollingController !== controller) {
						throw new Error("Kimi Code authorization was cancelled")
					}
					const saved = await this.saveCredentials(
						credentials,
						() => generation === this.authorizationGeneration && this.pollingController === controller,
					)
					if (!saved) throw new Error("Kimi Code authorization was cancelled")
					return credentials
				} catch (error) {
					if (error instanceof KimiCodeOAuthError && error.code === "authorization_pending") continue
					if (error instanceof KimiCodeOAuthError && error.code === "slow_down") {
						intervalSeconds += 5
						continue
					}
					throw error
				}
			}
			throw new Error("Kimi Code authorization expired")
		} catch (error) {
			if (
				!controller.signal.aborted &&
				generation === this.authorizationGeneration &&
				this.pollingController === controller
			) {
				this.state = { status: "error", error: error instanceof Error ? error.message : String(error) }
			}
			throw error
		} finally {
			if (generation === this.authorizationGeneration && this.pollingController === controller) {
				this.pollingController = null
				this.pollingPromise = null
			}
		}
	}
}

export const kimiCodeOAuthManager = new KimiCodeOAuthManager()
