import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		watch: false,
		include: ["src/worktree/__tests__/copy-engine-spike.integration.spec.ts"],
	},
})
