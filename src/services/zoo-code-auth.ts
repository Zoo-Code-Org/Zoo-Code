import * as vscode from "vscode"

import { t } from "../i18n"

const ZOO_CODE_TOKEN_KEY = "zoo-code-session-token"
const ZOO_CODE_USER_NAME_KEY = "zoo-code-user-name"
const ZOO_CODE_USER_EMAIL_KEY = "zoo-code-user-email"
const ZOO_CODE_USER_IMAGE_KEY = "zoo-code-user-image"

let secretStorage: vscode.SecretStorage | undefined

// In-memory cache for synchronous access in ZooCodeHandler hot path
let _cachedToken: string | undefined = undefined
let _cachedUserName: string | undefined = undefined
let _cachedUserEmail: string | undefined = undefined
let _cachedUserImage: string | undefined = undefined

const tokenChangeListeners = new Set<() => void>()

/** Runs after the cached session token changes, so listeners read the new value. */
export function onZooCodeTokenChanged(listener: () => void): vscode.Disposable {
	tokenChangeListeners.add(listener)
	return { dispose: () => tokenChangeListeners.delete(listener) }
}

function setCachedToken(token: string | undefined): void {
	if (_cachedToken === token) return
	_cachedToken = token
	for (const listener of tokenChangeListeners) {
		try {
			listener()
		} catch (error) {
			console.warn("[Zoo Code] Session change listener failed", error)
		}
	}
}

export async function initZooCodeAuth(context: vscode.ExtensionContext): Promise<void> {
	if (!context.secrets) {
		// Secret storage unavailable (e.g. test environment without secrets mock).
		// Treat as unauthenticated startup — all cached values remain undefined.
		return
	}
	secretStorage = context.secrets

	// Pre-load the token and user info into memory on init so ZooCodeHandler can access them synchronously
	setCachedToken(await secretStorage.get(ZOO_CODE_TOKEN_KEY))
	_cachedUserName = await secretStorage.get(ZOO_CODE_USER_NAME_KEY)
	_cachedUserEmail = await secretStorage.get(ZOO_CODE_USER_EMAIL_KEY)
	_cachedUserImage = await secretStorage.get(ZOO_CODE_USER_IMAGE_KEY)

	// Validate persisted auth state on init before reporting the user as connected.
	// Network errors / 5xx ("unreachable") leave the cached session in place so a
	// transient backend blip doesn't force users to sign in again.
	const startupToken = _cachedToken
	if (startupToken) {
		const result = await verifyZooCodeToken(startupToken)
		if (result === "invalid" && (await clearZooCodeToken(startupToken))) {
			await clearZooCodeUserInfo()
		}
	}

	// Watch for secret changes and update cache
	context.secrets.onDidChange((e) => {
		if (e.key === ZOO_CODE_TOKEN_KEY) {
			void queueTokenMutation(async () => {
				setCachedToken(await secretStorage?.get(ZOO_CODE_TOKEN_KEY))
			}).catch(() => console.warn("[Zoo Code] Could not read the updated session"))
		}
		if (e.key === ZOO_CODE_USER_NAME_KEY) {
			secretStorage?.get(ZOO_CODE_USER_NAME_KEY).then((name) => {
				_cachedUserName = name
			})
		}
		if (e.key === ZOO_CODE_USER_EMAIL_KEY) {
			secretStorage?.get(ZOO_CODE_USER_EMAIL_KEY).then((email) => {
				_cachedUserEmail = email
			})
		}
		if (e.key === ZOO_CODE_USER_IMAGE_KEY) {
			secretStorage?.get(ZOO_CODE_USER_IMAGE_KEY).then((image) => {
				_cachedUserImage = image
			})
		}
	})
}

// Synchronous getter for use in ZooCodeHandler (called in hot path during API requests)
export function getCachedZooCodeToken(): string {
	return _cachedToken ?? ""
}

/**
 * Resolves the Zoo Gateway session token for API calls.
 * Secret-storage cache wins over profile-persisted tokens; after an explicit sign-out
 * or 401 clear, profile tokens are ignored so stale credentials cannot be reused.
 */
export function resolveZooGatewaySessionToken(profileToken?: string): string | undefined {
	// An empty value marks explicit sign-out and survives a restart.
	return (_cachedToken ?? profileToken) || undefined
}

export function getCachedZooCodeUserInfo(): { name?: string; email?: string; image?: string } {
	return {
		name: _cachedUserName,
		email: _cachedUserEmail,
		image: _cachedUserImage,
	}
}

export async function getZooCodeToken(): Promise<string | undefined> {
	if (!secretStorage) return undefined
	return secretStorage.get(ZOO_CODE_TOKEN_KEY)
}

// Legacy profile tokens are only a fallback before this installation manages a Zoo session.
export async function hasManagedZooCodeSession(): Promise<boolean> {
	return (await getZooCodeToken()) !== undefined
}

let tokenMutation: Promise<unknown> = Promise.resolve()

function queueTokenMutation<T>(mutate: () => Promise<T>): Promise<T> {
	const result = tokenMutation.then(mutate)
	tokenMutation = result.catch(() => undefined)
	return result
}

export function setZooCodeToken(token: string): Promise<void> {
	return queueTokenMutation(async () => {
		if (!secretStorage) return
		await secretStorage.store(ZOO_CODE_TOKEN_KEY, token)
		setCachedToken(token)
	})
}

export async function setZooCodeUserInfo(info: {
	name?: string | null
	email?: string | null
	image?: string | null
}): Promise<void> {
	if (!secretStorage) return

	if (info.name) {
		await secretStorage.store(ZOO_CODE_USER_NAME_KEY, info.name)
		_cachedUserName = info.name
	} else if (info.name === null) {
		await secretStorage.delete(ZOO_CODE_USER_NAME_KEY)
		_cachedUserName = undefined
	}

	if (info.email) {
		await secretStorage.store(ZOO_CODE_USER_EMAIL_KEY, info.email)
		_cachedUserEmail = info.email
	} else if (info.email === null) {
		await secretStorage.delete(ZOO_CODE_USER_EMAIL_KEY)
		_cachedUserEmail = undefined
	}

	if (info.image) {
		await secretStorage.store(ZOO_CODE_USER_IMAGE_KEY, info.image)
		_cachedUserImage = info.image
	} else if (info.image === null) {
		await secretStorage.delete(ZOO_CODE_USER_IMAGE_KEY)
		_cachedUserImage = undefined
	}
}

export async function clearZooCodeUserInfo(): Promise<void> {
	if (!secretStorage) return
	await secretStorage.delete(ZOO_CODE_USER_NAME_KEY)
	await secretStorage.delete(ZOO_CODE_USER_EMAIL_KEY)
	await secretStorage.delete(ZOO_CODE_USER_IMAGE_KEY)
	_cachedUserName = undefined
	_cachedUserEmail = undefined
	_cachedUserImage = undefined
}

export function clearZooCodeToken(expectedToken?: string | null, profileToken?: string): Promise<boolean> {
	return queueTokenMutation(async () => {
		const storedToken = secretStorage ? await secretStorage.get(ZOO_CODE_TOKEN_KEY) : _cachedToken
		setCachedToken(storedToken)
		const currentToken = (storedToken ?? profileToken) || null
		if (expectedToken !== undefined && currentToken !== expectedToken) {
			console.info("[Zoo Code] Session changed before cleanup")
			return false
		}

		await secretStorage?.store(ZOO_CODE_TOKEN_KEY, "")
		setCachedToken("")
		console.info("[Zoo Code] Session cleared")
		return true
	})
}

export function getZooCodeBaseUrl(): string {
	return process.env.ZOO_CODE_BASE_URL || "https://www.zoocode.dev"
}

export async function handleAuthCallback(token: string): Promise<boolean> {
	if (!token || !token.startsWith("zoo_ext_")) {
		vscode.window.showErrorMessage(t("common:zooAuth.errors.invalid_token_received"))
		return false
	}

	// Verify token with backend before storing
	const baseUrl = getZooCodeBaseUrl()
	try {
		const response = await fetch(`${baseUrl}/api/extension/auth/verify`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(10_000),
		})
		if (!response.ok) {
			// Treat 5xx as a transient backend issue (e.g. DB unreachable) so the
			// user can retry sign-in instead of being told the token is bad.
			if (response.status >= 500) {
				vscode.window.showErrorMessage(t("common:zooAuth.errors.could_not_verify_token"))
			} else {
				vscode.window.showErrorMessage(t("common:zooAuth.errors.token_verification_failed"))
			}
			return false
		}
		const data = (await response.json()) as { valid?: boolean }
		if (!data.valid) {
			vscode.window.showErrorMessage(t("common:zooAuth.errors.invalid_token"))
			return false
		}
	} catch {
		vscode.window.showErrorMessage(t("common:zooAuth.errors.could_not_verify_token"))
		return false
	}

	await setZooCodeToken(token)

	vscode.window.showInformationMessage(t("common:zooAuth.info.connected"))
	return true
}

/**
 * Verify the stored token against the backend.
 * Returns:
 *   - "valid"       — backend confirmed the token is good
 *   - "invalid"     — backend explicitly rejected the token (4xx or valid: false)
 *   - "unreachable" — network error / timeout / 5xx backend error; token state is unknown
 *
 * 5xx responses are treated as transient: the website returns 503 when the
 * database is unreachable, and clearing a real session on a backend hiccup
 * forces users to sign in again every time the API blips.
 *
 * This function has no side-effects; callers are responsible for acting on the result.
 */
export async function verifyZooCodeToken(expectedToken?: string): Promise<"valid" | "invalid" | "unreachable"> {
	const token = expectedToken ?? (await getZooCodeToken())
	if (!token) return "invalid"

	const baseUrl = getZooCodeBaseUrl()

	try {
		const response = await fetch(`${baseUrl}/api/extension/auth/verify`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(10_000),
		})

		if (!response.ok) {
			if (response.status >= 500) {
				return "unreachable"
			}
			return "invalid"
		}

		const data = (await response.json()) as { valid?: boolean }
		return data.valid === true ? "valid" : "invalid"
	} catch {
		return "unreachable"
	}
}

export async function isZooCodeAuthenticated(): Promise<boolean> {
	const token = await getZooCodeToken()
	return !!token
}

export async function disconnectZooCode(): Promise<void> {
	const token = await getZooCodeToken()
	if (!(await clearZooCodeToken(token || null))) return
	await clearZooCodeUserInfo()
	if (token) {
		const baseUrl = getZooCodeBaseUrl()

		try {
			await fetch(`${baseUrl}/api/extension/auth/revoke`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(10_000),
			})
		} catch {
			// Ignore errors during revocation
		}
	}
	console.info("[Zoo Code] Signed out")
	vscode.window.showInformationMessage(t("common:zooAuth.info.disconnected"))
}
