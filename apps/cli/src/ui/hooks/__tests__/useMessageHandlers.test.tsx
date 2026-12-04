import { render } from "ink-testing-library"
import { describe, expect, it, beforeEach } from "vitest"

import type { ExtensionMessage, ProviderSettings } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types"

import { useCLIStore } from "../../store.js"
import { useMessageHandlers } from "../useMessageHandlers.js"

type Handlers = ReturnType<typeof useMessageHandlers>

let handlers: Handlers | null = null

function Probe(): null {
	handlers = useMessageHandlers({ nonInteractive: false })
	return null
}

function buildStateMessage(state: Record<string, unknown>): ExtensionMessage {
	return { type: "state", state } as ExtensionMessage
}

describe("useMessageHandlers state wiring", () => {
	beforeEach(() => {
		useCLIStore.getState().reset()
		handlers = null
	})

	it("stores the extension-reported apiConfiguration from a state message", () => {
		render(<Probe />)
		if (!handlers) {
			throw new Error("probe did not render")
		}

		const config = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-opus-4-6-profile",
		} as ProviderSettings
		const message = buildStateMessage({ apiConfiguration: config, mode: "code" })

		handlers.handleExtensionMessage(message)

		expect(useCLIStore.getState().apiConfiguration).toBe(config)
	})

	it("leaves the store empty when the state message carries no apiConfiguration", () => {
		render(<Probe />)
		if (!handlers) {
			throw new Error("probe did not render")
		}

		const message = buildStateMessage({ mode: "code" })

		handlers.handleExtensionMessage(message)

		expect(useCLIStore.getState().apiConfiguration).toBeNull()
	})

	it("keeps the stored apiConfiguration when a later state message omits it", () => {
		render(<Probe />)
		if (!handlers) {
			throw new Error("probe did not render")
		}

		const config = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-opus-4-6-profile",
		} as ProviderSettings
		handlers.handleExtensionMessage(buildStateMessage({ apiConfiguration: config, mode: "code" }))

		handlers.handleExtensionMessage(buildStateMessage({ mode: "code" }))

		expect(useCLIStore.getState().apiConfiguration).toBe(config)
	})

	it("keeps the current mode wiring working alongside the apiConfiguration", () => {
		render(<Probe />)
		if (!handlers) {
			throw new Error("probe did not render")
		}

		const config = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-opus-4-6-profile",
		} as ProviderSettings
		const message = buildStateMessage({ apiConfiguration: config, mode: "ask" })

		handlers.handleExtensionMessage(message)

		expect(useCLIStore.getState().currentMode).toBe("ask")
	})
})
