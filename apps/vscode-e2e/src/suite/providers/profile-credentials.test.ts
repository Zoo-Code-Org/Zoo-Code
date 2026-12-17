import * as assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { providerIdentifiers } from "@roo-code/types"

import { setDefaultSuiteTimeout } from "../test-utils"
import { waitFor } from "../utils"

suite("Provider profile credentials", function () {
	setDefaultSuiteTimeout(this)

	suiteTeardown(async () => {
		const aimockUrl = process.env.AIMOCK_URL
		const isRecord = process.env.AIMOCK_RECORD === "true"
		await globalThis.api.upsertProfile(
			"default",
			{
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: aimockUrl && !isRecord ? "mock-key" : process.env.OPENROUTER_API_KEY,
				openRouterModelId: "openai/gpt-4.1",
				...(aimockUrl ? { openRouterBaseUrl: `${aimockUrl}/v1` } : {}),
			},
			true,
		)
	})

	test("does not carry credentials to a different profile endpoint", async () => {
		const api = globalThis.api
		const previousProfile = api.getActiveProfile() ?? api.getProfiles()[0]
		assert.ok(previousProfile, "The harness must have a saved profile to restore")
		const suffix = randomUUID()
		const names = [
			`credential-source-${suffix}`,
			`credential-keyless-${suffix}`,
			`credential-replacement-${suffix}`,
		] as const
		const profiles = [
			{
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://source.example.invalid/v1",
				openAiModelId: "test-model",
				openAiApiKey: "profile-source-key",
			},
			{
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://keyless.example.invalid/v1",
				openAiModelId: "test-model",
			},
			{
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://replacement.example.invalid/v1",
				openAiModelId: "test-model",
				openAiApiKey: "profile-replacement-key",
			},
		] as const
		const origins = new Set(profiles.map((profile) => new URL(profile.openAiBaseUrl).origin))
		const requests: { url: string; body: string; authorization: string | null }[] = []
		const originalFetch = globalThis.fetch
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			if (!origins.has(new URL(url).origin)) return originalFetch(input, init)
			if (!new URL(url).pathname.endsWith("/chat/completions")) {
				return Response.json({ data: [] })
			}
			const request = new Request(input, init)
			requests.push({ url, body: await request.text(), authorization: request.headers.get("authorization") })
			const chunk = {
				choices: [{ index: 0, delta: { content: "Credential probe received." }, finish_reason: null }],
			}
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			})
		}

		async function probe(index: 0 | 1 | 2, label: string, expectedKey?: string) {
			await api.setActiveProfile(names[index])
			assert.equal(api.getConfiguration().openAiBaseUrl, profiles[index].openAiBaseUrl)
			const tag = `PROFILE_CREDENTIAL_PROBE_${suffix}_${label}`
			try {
				await api.startNewTask({ text: tag })
				await waitFor(() => requests.some((request) => request.body.includes(tag)))
				const request = requests.find((request) => request.body.includes(tag))
				assert.ok(request)
				assert.equal(request.url, profiles[index].openAiBaseUrl + "/chat/completions")
				if (expectedKey) assert.equal(request.authorization, `Bearer ${expectedKey}`)
				else {
					assert.notEqual(
						request.authorization,
						"Bearer profile-source-key",
						"The keyless destination must not inherit the source key",
					)
					assert.notEqual(request.authorization, "Bearer profile-replacement-key")
				}
			} finally {
				await api.cancelCurrentTask()
				await api.clearCurrentTask()
			}
		}

		try {
			for (const [index, profile] of profiles.entries()) {
				const name = names[index]
				assert.ok(name)
				await api.createProfile(name, profile, false)
			}
			await probe(0, "source", "profile-source-key")
			await probe(1, "keyless")
			// Reactivation reads the saved profile through the real VS Code secret store.
			await probe(0, "source-restored", "profile-source-key")
			await probe(2, "replacement", "profile-replacement-key")
		} finally {
			try {
				await api.setActiveProfile(previousProfile)
				for (const name of names) if (api.getProfileEntry(name)) await api.deleteProfile(name)
			} finally {
				globalThis.fetch = originalFetch
			}
		}
	})
})
