import path from "path"

import { defineConfig } from "@playwright/test"

const fastPullRequest = process.env.VISUAL_PR_FAST === "1"
const fullCI = Boolean(process.env.CI) && !fastPullRequest

export default defineConfig({
	testDir: "./src/visual",
	outputDir: path.resolve(__dirname, "test-results-electron"),
	snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
	fullyParallel: false,
	workers: fullCI ? 2 : 1,
	projects: [
		{ name: "visual", testMatch: "electron.visual.ts", repeatEach: fullCI ? 3 : 1, workers: 1 },
		...(fastPullRequest
			? []
			: [
					{
						name: "heartbeat",
						testMatch: "heartbeat.electron.ts",
						repeatEach: 1,
						fullyParallel: fullCI,
						// Finish screenshots and populate the shared VS Code cache before starting both workers.
						dependencies: fullCI ? ["visual"] : [],
					},
				]),
	],
	timeout: 3 * 60 * 1_000,
	expect: {
		timeout: 60_000,
		toHaveScreenshot: {
			animations: "disabled",
			caret: "hide",
		},
	},
	use: {
		trace: "retain-on-failure",
	},
	reporter: process.env.CI
		? [
				["html", { open: "never", outputFolder: path.resolve(__dirname, "playwright-report-electron") }],
				["github"],
				["list"],
			]
		: [["html", { open: "never", outputFolder: path.resolve(__dirname, "playwright-report-electron") }], ["list"]],
})
