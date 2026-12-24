import type { ComponentProps } from "react"

import { type ExtensionMessage, LmStudioModelsMessageType, providerIdentifiers } from "@roo-code/types"

import { act, render, screen, within } from "@src/utils/test-utils"

import type { ModelPicker } from "../../ModelPicker"
import { LMStudio } from "../LMStudio"

vi.mock("@src/components/ui/hooks/useLmStudioModels", () => ({ requestLmStudioModels: vi.fn() }))
vi.mock("@src/components/ui/hooks/useRouterModels", () => ({ useRouterModels: () => ({ data: { lmstudio: {} } }) }))
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("../../ModelPicker", () => ({
	ModelPicker: ({ modelIdKey, models, errorMessage }: ComponentProps<typeof ModelPicker>) => (
		<section aria-label={modelIdKey}>
			{Object.keys(models ?? {}).join(", ")}
			{errorMessage && <span role="alert">{errorMessage}</span>}
		</section>
	),
}))

it("accepts saved instance aliases for both models and lists only catalog keys", () => {
	const apiConfiguration = {
		apiProvider: providerIdentifiers.lmstudio,
		lmStudioModelId: "loaded-model",
		lmStudioDraftModelId: "loaded-draft",
		lmStudioSpeculativeDecodingEnabled: true,
	}
	render(<LMStudio apiConfiguration={apiConfiguration} setApiConfigurationField={vi.fn()} />)
	const main = within(screen.getByRole("region", { name: "lmStudioModelId" }))
	const draft = within(screen.getByRole("region", { name: "lmStudioDraftModelId" }))
	const send = (data: ExtensionMessage) => act(() => void window.dispatchEvent(new MessageEvent("message", { data })))
	const info = { contextWindow: 4096, supportsPromptCache: false }

	expect(main.getByRole("alert")).toHaveTextContent("settings:validation.modelAvailability")
	expect(draft.getByRole("alert")).toHaveTextContent("settings:validation.modelAvailability")

	send({
		type: LmStudioModelsMessageType.lmStudioModels,
		lmStudioModels: { "catalog-model": info },
		lmStudioModelAliases: { "loaded-model": info, "loaded-draft": info },
	})
	expect(main.getByText("catalog-model", { exact: true })).toBeInTheDocument()
	expect(draft.getByText("catalog-model", { exact: true })).toBeInTheDocument()
	expect(main.queryByRole("alert")).not.toBeInTheDocument()
	expect(draft.queryByRole("alert")).not.toBeInTheDocument()

	send({
		type: LmStudioModelsMessageType.lmStudioModels,
		lmStudioModels: { "loaded-model": info },
	})
	expect(main.queryByRole("alert")).not.toBeInTheDocument()
	expect(draft.getByRole("alert")).toHaveTextContent("settings:validation.modelAvailability")
})
