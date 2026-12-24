import { codingRepetitionPlan } from "./coding-suite.ts"
import { buildRunMetrics } from "./coding-metrics.ts"
import type { EvaluationEvidence } from "./release-baselines.ts"

export function evidence(): EvaluationEvidence {
	return {
		version: 1,
		ref: "refs/heads/main",
		repetitions: 3,
		fixtureNames: codingRepetitionPlan(1).map(({ fixtureName }) => fixtureName),
		extensionVersion: "3.82.0",
		repository: "Zoo-Code-Org/Zoo-Code",
		runId: "123",
		runAttempt: "1",
		result: {
			pins: {
				side: "candidate",
				commit: "a".repeat(40),
				suiteId: "coding-basic-v1",
				suiteDigest: "suite",
				settingsDigest: "settings",
				modelIdentifier: "model",
				graderVersion: "grader",
				graderImageDigest: "image",
				runnerEnvironment: { os: "linux", nodeVersion: "22", vscodeTarget: "1.100" },
			},
			runs: codingRepetitionPlan(3).map(({ fixtureName, fixtureVersion, repIndex }) => {
				const outcome = { outcome: "correct" as const, reason: "test" }
				return {
					fixtureName,
					fixtureVersion,
					repIndex,
					outcome,
					metrics: buildRunMetrics({
						fixtureName,
						repIndex,
						outcome,
						modelIdentifier: { available: false, reason: "test" },
					}),
				}
			}),
		},
	}
}
