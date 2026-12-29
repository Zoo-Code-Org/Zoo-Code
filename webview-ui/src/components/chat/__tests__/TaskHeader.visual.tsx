import { providerIdentifiers, RouterModelsMessageType, zooPassDefaultModelId } from "@roo-code/types"

import { expect, test } from "../../../../playwright/coverage-fixture"
import { getCapturedVscodeMessages } from "../../../../playwright/vscode-messages"

for (const hasModelInfo of [true, false]) {
	const state = hasModelInfo ? "known" : "missing"

	test(`renders the task header with a ${state} context window`, async ({ page }) => {
		await page.goto("/")
		await page.waitForFunction(() => typeof window.mount === "function")
		await page.evaluate(() => window.mount({ story: "task-header-context" }))
		const story = page.getByTestId("task-header-context-story")
		const findRequest = async () =>
			(await getCapturedVscodeMessages(page)).find(
				(message) =>
					message.type === RouterModelsMessageType.requestRouterModels &&
					message.values?.provider === providerIdentifiers.zooPass,
			)

		await expect.poll(async () => (await findRequest())?.requestId).toBeTruthy()
		await page.evaluate((message) => window.dispatchEvent(new MessageEvent("message", { data: message })), {
			type: RouterModelsMessageType.routerModels,
			requestId: (await findRequest())?.requestId,
			values: { provider: providerIdentifiers.zooPass },
			routerModels: {
				[providerIdentifiers.zooPass]: hasModelInfo
					? {
							[zooPassDefaultModelId]: {
								contextWindow: 100_000,
								maxTokens: 4_000,
								supportsPromptCache: false,
							},
						}
					: {},
			},
		})

		await expect(story.getByTestId("context-window-size")).toHaveCount(hasModelInfo ? 1 : 0)
		await expect(story.getByRole("button", { name: "Intelligently condense context" })).toBeEnabled()
		await expect(story).toHaveScreenshot(`task-header-context-${state}.png`)
	})
}
