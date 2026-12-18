const ZOOMOTE_ID = "1527781613927399614"
export interface BaselineHandoff {
	repository: string
	runId: string
	runAttempt: string
	digest: string
	recordId: string
}
export function baselineHandoffPayload(input: BaselineHandoff) {
	if (
		!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
		![input.runId, input.runAttempt].every((value) => /^[1-9]\d*$/.test(value)) ||
		![input.digest, input.recordId].every((value) => /^[0-9a-f]{64}$/.test(value))
	)
		throw new Error("Invalid baseline handoff metadata")
	return {
		content:
			`<@${ZOOMOTE_ID}> prepare the approved evaluation baseline PR per \`contrib/roo/roo/commands/promote-evaluation-baseline.md\`.\n` +
			`Wait for this promotion run to succeed, then verify its provenance and artifact digest.\n` +
			`Run: https://github.com/${input.repository}/actions/runs/${input.runId}/attempts/${input.runAttempt}\n` +
			`Artifact: agent-evals-baseline-${input.runId}-${input.runAttempt}\n` +
			`proposal.json SHA-256: ${input.digest}\nRecord: ${input.recordId}\n` +
			`Open a data-only PR to main. Do not merge it or rerun the provider.`,
		allowed_mentions: { parse: [], users: [ZOOMOTE_ID] },
	}
}

type WebhookSender = (
	url: URL,
	init: {
		method: "POST"
		headers: Record<string, string>
		body: string
		redirect: "error"
		signal: AbortSignal
	},
) => Promise<{ ok: boolean }>

// EvalBaselines.NotificationAfterUpload: the workflow calls this only after a successful artifact upload.
export async function postBaselineHandoff(
	webhook: string,
	input: BaselineHandoff,
	send: WebhookSender = fetch,
): Promise<void> {
	try {
		const url = new URL(webhook)
		if (
			url.protocol !== "https:" ||
			!["discord.com", "discordapp.com"].includes(url.hostname) ||
			!/^\/api\/webhooks\/\d+\/[^/]+$/.test(url.pathname) ||
			url.username ||
			url.password
		)
			throw new Error("Invalid webhook")
		// Without wait=true, Discord can acknowledge a message that it did not save.
		url.searchParams.set("wait", "true")
		const result = await send(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(baselineHandoffPayload(input)),
			redirect: "error",
			signal: AbortSignal.timeout(15_000),
		})
		if (!result.ok) throw new Error("Webhook failed")
	} catch {
		// Never include the webhook URL, token, response body, or transport error in logs.
		throw new Error("Baseline handoff failed. Check the webhook configuration and retry.")
	}
}
