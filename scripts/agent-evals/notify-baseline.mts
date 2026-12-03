import { postBaselineHandoff } from "./baseline-handoff.ts"
try {
	await postBaselineHandoff(process.env.DISCORD_RELEASE_WEBHOOK_URL ?? "", {
		repository: process.env.GITHUB_REPOSITORY ?? "",
		runId: process.env.GITHUB_RUN_ID ?? "",
		runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
		digest: process.env.PROPOSAL_DIGEST ?? "",
		recordId: process.env.BASELINE_RECORD_ID ?? "",
	})
} catch {
	console.error("::error::Baseline handoff failed. The proposal artifact remains available for retry.")
	process.exitCode = 1
}
