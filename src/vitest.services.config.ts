import { defineConfig, mergeConfig } from "vitest/config"

import baseConfig from "./vitest.config"

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			include: ["services/**/*.{test,spec}.{ts,tsx}"],
			exclude: [
				"services/tree-sitter/**/*.{test,spec}.{ts,tsx}",
				"services/__tests__/pr-review-state-workflow.test.ts",
				"services/__tests__/stale-pr-clock-workflow.test.ts",
				"services/skills/__tests__/SkillsManager.publishSwap.spec.ts",
			],
			coverage: {
				reportsDirectory: "coverage/services",
			},
		},
	}),
)
