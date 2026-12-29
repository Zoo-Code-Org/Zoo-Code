import type { Page } from "@playwright/test"
import { providerIdentifiers, RouterModelsMessageType, zooGatewayDefaultModelId } from "@roo-code/types"

import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"
import { getCapturedVscodeMessages } from "../../../../playwright/vscode-messages"

const states = [
	{ state: "needs-gateway", action: "Open settings" },
	{ state: "offer", action: "Start sharing" },
	{ state: "active", action: "Open dashboard" },
	{ state: "reconnecting", action: "End remote session" },
] as const

// The header draws the context bar only for a model whose details it has.
async function sendGatewayModelInfo(page: Page) {
	const findRequest = async () =>
		(await getCapturedVscodeMessages(page)).find(
			(message) =>
				message.type === RouterModelsMessageType.requestRouterModels &&
				message.values?.provider === providerIdentifiers.zooGateway,
		)
	await expect.poll(async () => (await findRequest())?.requestId).toBeTruthy()
	await page.evaluate((message) => window.dispatchEvent(new MessageEvent("message", { data: message })), {
		type: RouterModelsMessageType.routerModels,
		requestId: (await findRequest())?.requestId,
		values: { provider: providerIdentifiers.zooGateway },
		routerModels: {
			[providerIdentifiers.zooGateway]: {
				[zooGatewayDefaultModelId]: { contextWindow: 200_000, maxTokens: 8_000, supportsPromptCache: true },
			},
		},
	})
}

for (const theme of visualThemes) {
	for (const { state, action } of states) {
		test(`renders the ${state} remote session button in the VS Code ${theme.name} theme`, async ({
			mount,
			page,
		}) => {
			await page.setViewportSize({ width: 500, height: 340 })
			const component = mountedStory(await mount("task-header-remote-session", { state }))
			await applyVisualTheme(page, theme)
			const story = component.getByTestId("task-header-remote-session-story")
			await story.getByTestId("remote-session-button").click()
			const popover = page.getByTestId("remote-session-popover")
			const button = popover.getByRole("button", { name: action })
			await expect(button).toBeVisible()
			// The popover is drawn outside the story, over it.
			await expect(page).toHaveScreenshot(`task-header-remote-${state}-${theme.name}.png`)

			await expectBoundedLayout(page, popover, {
				actionRows: [button.locator("xpath=..")],
				focusedControl: button,
				scope: "#roo-portal",
			})
		})
	}
}

for (const { state } of states) {
	for (const view of ["collapsed", "expanded"] as const) {
		test(`keeps the ${state} remote session button inside a narrow ${view} header`, async ({ mount, page }) => {
			const component = mountedStory(await mount("task-header-remote-session", { state }))
			const story = component.getByTestId("task-header-remote-session-story")
			if (state !== "needs-gateway") await sendGatewayModelInfo(page)
			if (view === "expanded") await story.getByText("Fix the login bug in the session store").click()
			// Counts as long as those of a well-used task; the story's own are one digit.
			await story.getByTestId("context-tokens-count").evaluate((count) => (count.textContent = "150.0k"))
			await story.getByTestId("context-window-size").evaluate((size) => (size.textContent = "200.0k"))
			const button = story.getByTestId("remote-session-button")
			// The collapsed title is cut off on purpose, so only the context bar and its buttons are checked there.
			const checked = view === "expanded" ? story : button.locator("xpath=../..")
			await expectBoundedLayout(page, checked, {
				actionRows: [button.locator("xpath=..")],
				focusedControl: button,
			})
		})
	}
}
