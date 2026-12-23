import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

const states = [
	{ state: "needs-gateway", action: "Open settings" },
	{ state: "offer", action: "Start sharing" },
	{ state: "active", action: "Open dashboard" },
	{ state: "reconnecting", action: "End remote session" },
] as const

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
			})
		})
	}
}

test("keeps the remote session button inside a narrow header", async ({ mount, page }) => {
	const component = mountedStory(await mount("task-header-remote-session", { state: "active" }))
	const story = component.getByTestId("task-header-remote-session-story")
	const button = story.getByTestId("remote-session-button")
	await page.setViewportSize({ width: 320, height: 640 })
	const row = button.locator("xpath=..")
	expect(await row.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
	await expect(button).toBeInViewport({ ratio: 1 })
})
