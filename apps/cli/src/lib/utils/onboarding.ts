import { createElement } from "react"

import { type OnboardingResult, OnboardingProviderChoice } from "@/types/index.js"
import { saveSettings } from "@/lib/storage/index.js"

export async function runOnboarding(): Promise<OnboardingResult> {
	const { render } = await import("ink")
	const { OnboardingScreen } = await import("../../ui/components/onboarding/index.js")

	return new Promise<OnboardingResult>((resolve) => {
		const onSelect = async (choice: OnboardingProviderChoice) => {
			await saveSettings({ onboardingProviderChoice: choice })

			app.unmount()

			console.log("")
			console.log("Using the standard login-free provider path.")
			console.log("To supply an API key, also select its provider with --provider.")
			console.log("Without --provider, your stored active profile supplies the credentials.")
			console.log("")
			resolve({ choice: OnboardingProviderChoice.Byok, skipped: false })
		}

		const app = render(createElement(OnboardingScreen, { onSelect }))
	})
}
