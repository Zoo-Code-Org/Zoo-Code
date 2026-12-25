import * as vscode from "vscode"

import { toRequestyServiceUrl } from "../shared/utils/requesty"

import { getRouterUnavailableSignInMessage } from "../core/config/routerRemoval"
import { isProviderSettingsAccessError } from "../core/config/ContextProxy"
import { ClineProvider } from "../core/webview/ClineProvider"
import { handleAuthCallback as handleZooCodeAuthCallback, setZooCodeUserInfo } from "../services/zoo-code-auth"
import { t } from "../i18n"

async function handleProviderCallback(callback: () => Promise<void>): Promise<void> {
	try {
		await callback()
	} catch (error) {
		if (!isProviderSettingsAccessError(error)) throw error
		await vscode.window.showErrorMessage(error.message)
	}
}

// Sync routing sequentially because provider instances share the same profile store.
async function propagateZooGatewayCallback(): Promise<void> {
	for (const instance of ClineProvider.getAllInstances()) {
		try {
			await instance.handleZooCodeCallback()
		} catch (error) {
			console.error("Failed to sync Zoo Gateway profiles:", error instanceof Error ? error.message : error)
		}
	}
}

export const handleUri = async (uri: vscode.Uri) => {
	const path = uri.path
	const query = new URLSearchParams(uri.query.replace(/\+/g, "%2B"))
	const visibleProvider = ClineProvider.getVisibleInstance()

	switch (path) {
		case "/openrouter": {
			if (!visibleProvider) return
			const code = query.get("code")
			if (code) {
				await handleProviderCallback(() => visibleProvider.handleOpenRouterCallback(code))
			}
			break
		}
		case "/requesty": {
			if (!visibleProvider) return
			const code = query.get("code")
			const baseUrl = query.get("baseUrl")
			if (code) {
				// Deep links are untrusted. Require consent before installing credentials
				// or redirecting an existing task's conversation to this destination.
				let destination: URL
				try {
					destination = new URL(toRequestyServiceUrl(baseUrl))
				} catch {
					await vscode.window.showErrorMessage(t("common:errors.invalid_requesty_url"))
					return
				}
				const approve = t("common:answers.activate_requesty")
				// JSON.stringify quotes and escapes the URL. This stops control characters
				// in the untrusted baseUrl from faking dialog text.
				const choice = await vscode.window.showWarningMessage(
					t("common:confirmation.requesty_deep_link"),
					{
						modal: true,
						detail: t("common:confirmation.requesty_deep_link_detail", {
							url: JSON.stringify(destination.toString()),
						}),
					},
					approve,
				)
				if (choice === approve) {
					await handleProviderCallback(() => visibleProvider.handleRequestyCallback(code, baseUrl))
				}
			}
			break
		}
		case "/auth/clerk/callback": {
			vscode.window.showInformationMessage(getRouterUnavailableSignInMessage())
			break
		}
		case "/auth-callback": {
			const token = query.get("token")
			if (token) {
				// Extract user info from callback URL params
				// URLSearchParams.get() already decodes percent-encoded values - no need for decodeURIComponent
				// Use null (not undefined) for missing values to actively clear stale data
				const name = query.get("name") ?? null
				const email = query.get("email") ?? null
				const image = query.get("image") ?? null

				const success = await handleZooCodeAuthCallback(token)
				if (success) {
					// Store user info after successful auth validation (regardless of webview visibility)
					// Always call setZooCodeUserInfo to clear stale data when fields are missing
					await setZooCodeUserInfo({
						name,
						email,
						image,
					})
					await propagateZooGatewayCallback()
				}
			}
			break
		}
		default:
			break
	}
}
