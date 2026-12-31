import * as assert from "assert"
import * as vscode from "vscode"

import { providerIdentifiers, type RooCodeAPI } from "@roo-code/types"

import { getResultsDir, quitGracefully } from "../restart/extensionHost"
import { waitFor } from "./utils"
import { PHASE_RESULT_VERSION, serializePhaseError, writePhaseResult } from "../restart/phaseProtocol"

const PROFILE_NAME = "headers-restart-profile"
const BASE_URL = "https://headers-restart.example/v1"
const EXPECTED_HEADERS = { "X-Restart-Check": "survives", "X-Second": "kept" }

export async function run(): Promise<void> {
	const phase = process.env.E2E_PHASE
	if (phase !== "create" && phase !== "verify") {
		throw new Error(`Unknown E2E_PHASE: ${phase ?? "unset"}`)
	}

	try {
		const extension = vscode.extensions.getExtension<RooCodeAPI>("ZooCodeOrganization.zoo-code")
		assert.ok(extension, "Zoo Code should be installed")
		const api = await extension.activate()
		await vscode.commands.executeCommand("zoo-code.SidebarProvider.focus")
		await waitFor(() => api.isReady())

		if (phase === "create") {
			const id = await api.upsertProfile(
				PROFILE_NAME,
				{
					apiProvider: providerIdentifiers.openai,
					openAiBaseUrl: BASE_URL,
					openAiApiKey: "headers-restart-mock-key",
					openAiHeaders: EXPECTED_HEADERS,
				},
				true,
			)
			assert.ok(id, "Profile upsert should return an ID")
		}

		assert.ok(api.getProfileEntry(PROFILE_NAME), "The saved profile should exist")
		assert.strictEqual(api.getActiveProfile(), PROFILE_NAME)
		const configuration = api.getConfiguration()
		assert.deepStrictEqual(configuration.openAiHeaders, EXPECTED_HEADERS)
		assert.strictEqual(configuration.openAiBaseUrl, BASE_URL)

		if (phase === "verify") {
			// Activation reads the saved profile and replaces the cached provider settings.
			assert.strictEqual(await api.setActiveProfile(PROFILE_NAME), PROFILE_NAME)
			const restored = api.getConfiguration()
			assert.deepStrictEqual(restored.openAiHeaders, EXPECTED_HEADERS)
			assert.strictEqual(restored.openAiBaseUrl, BASE_URL)
		}

		await writePhaseResult(getResultsDir(), {
			version: PHASE_RESULT_VERSION,
			phase,
			status: "passed",
		})
		console.log(`[provider-headers-restart] ${phase} passed`)
	} catch (error) {
		await writePhaseResult(getResultsDir(), {
			version: PHASE_RESULT_VERSION,
			phase,
			status: "failed",
			error: serializePhaseError(error),
		})
	} finally {
		await quitGracefully()
	}
}
