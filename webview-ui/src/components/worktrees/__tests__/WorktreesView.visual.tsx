import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"

test("worktree include action describes an editor draft", async ({ mount }) => {
	const component = mountedStory(await mount("worktree-include-draft"))
	const scene = component.getByTestId("worktree-draft-story")
	await expect(scene.getByRole("button", { name: "Open draft from .gitignore" })).toBeVisible()
	await expect(scene).toHaveScreenshot("worktree-include-draft.png")
})
