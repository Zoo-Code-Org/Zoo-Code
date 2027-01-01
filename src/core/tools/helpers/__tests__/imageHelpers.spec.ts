import { validateImageForProcessing } from "../imageHelpers"

const MB = 1024 * 1024

it.each([
	{ size: 6 * MB, used: 0, expected: "size_limit" },
	{ size: 2 * MB, used: 19, expected: "memory_limit" },
])("rejects an image that exceeds the $expected budget", async ({ size, used, expected }) => {
	const result = await validateImageForProcessing(size, true, 5, 20, used)

	expect(result).toMatchObject({ isValid: false, reason: expected })
})

it("accepts an image within both numeric size budgets", async () => {
	const result = await validateImageForProcessing(MB, true, 5, 20, 10)

	expect(result).toMatchObject({ isValid: true, sizeInMB: 1 })
})
