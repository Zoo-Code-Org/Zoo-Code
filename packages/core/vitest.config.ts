import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		globals: true,
		exclude: [
			"**/node_modules/**",
			"**/copy-engine-spike.integration.spec.ts",
			"**/native-guard-cost.integration.spec.ts",
		],
		environment: "node",
		watch: false,
		coverage: {
			provider: "v8",
			reporter: ["text", "lcov"],
			include: ["src/**/*.ts", "src/**/*.tsx"],
			exclude: [
				"src/worktree/__tests__/fixtures/**",
				"**/*.test.ts",
				"**/*.test.tsx",
				"**/*.spec.ts",
				"**/*.spec.tsx",
				"**/vitest.config.ts",
			],
		},
	},
})
