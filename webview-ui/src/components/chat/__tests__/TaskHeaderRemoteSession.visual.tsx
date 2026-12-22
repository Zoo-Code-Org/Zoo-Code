import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

const states = [
	{ state: "offer", testId: "remote-steer-offer", action: "Steer this task remotely" },
	{ state: "active", testId: "remote-steer-active", action: "End remote session" },
	{ state: "unavailable", testId: "remote-steer-unavailable", action: "End remote session" },
] as const

for (const theme of visualThemes) {
	for (const { state, testId, action } of states) {
		test(`renders the ${state} remote session strip in the VS Code ${theme.name} theme`, async ({
			mount,
			page,
		}) => {
			const component = mountedStory(await mount("task-header-remote-session", { state }))
			await applyVisualTheme(page, theme)
			const story = component.getByTestId("task-header-remote-session-story")
			const strip = story.getByTestId(testId)
			const button = strip.getByRole("button", { name: action })

			await expect(strip).toBeVisible()
			await expect(button).toBeVisible()
			await expect(story).toHaveScreenshot(`task-header-remote-${state}-${theme.name}.png`)
			// The collapsed title row is checked by the task header's own story; check the strip with the header expanded.
			await story.getByText("Fix the login bug in the session store").first().click()
			await expectBoundedLayout(page, story, { actionRows: [button.locator("xpath=..")], focusedControl: button })
		})
	}
}
