import { OnboardingProviderChoice } from "@/types/index.js"

import { runOnboarding } from "../onboarding.js"

const onboardingMocks = vi.hoisted(() => ({
	render: vi.fn(),
	saveSettings: vi.fn(async () => undefined),
	OnboardingScreen: vi.fn(() => null),
}))

vi.mock("ink", () => ({
	render: onboardingMocks.render,
}))

vi.mock("@/lib/storage/index.js", () => ({
	saveSettings: onboardingMocks.saveSettings,
}))

vi.mock("../../../ui/components/onboarding/index.js", () => ({
	OnboardingScreen: onboardingMocks.OnboardingScreen,
}))

describe("runOnboarding", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		onboardingMocks.render.mockReturnValue({ unmount: () => undefined })
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("tells users that an API key needs its provider selected with --provider", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

		const pending = runOnboarding()

		await vi.waitFor(() => expect(onboardingMocks.render).toHaveBeenCalledTimes(1))

		const element = onboardingMocks.render.mock.calls[0]?.[0] as
			{ props: { onSelect: (choice: OnboardingProviderChoice) => Promise<void> } } | undefined

		if (!element) {
			throw new Error("OnboardingScreen was never rendered")
		}

		await element.props.onSelect(OnboardingProviderChoice.Byok)
		await pending

		const lines = logSpy.mock.calls.map((call) => String(call.join(" ")))

		expect(lines.some((line) => line.includes("API key") && line.includes("--provider"))).toBe(true)
		expect(lines.some((line) => line.includes("active profile"))).toBe(true)
	})
})
