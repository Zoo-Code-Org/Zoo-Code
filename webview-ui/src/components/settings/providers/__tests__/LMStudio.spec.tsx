import React from "react"

import type { ICheckboxProps } from "vscrui"

import { providerIdentifiers, type ModelRecord, type ProviderSettings } from "@roo-code/types"

import { act, render, screen } from "@/utils/test-utils"

import { vscode } from "@src/utils/vscode"
import { getCurrentLmStudioRequestId, requestLmStudioModels } from "@src/components/ui/hooks/useLmStudioModels"

import { LMStudio } from "../LMStudio"

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@src/components/ui/hooks/useRouterModels", () => ({
	useRouterModels: () => ({ data: undefined }),
}))

vi.mock("vscrui", () => ({
	Checkbox: ({ children, checked, onChange }: React.PropsWithChildren<ICheckboxProps>) => (
		<label>
			<input type="checkbox" checked={checked} onChange={(event) => onChange?.(event.target.checked)} />
			{children}
		</label>
	),
}))

vi.mock("@src/components/settings/ModelPicker", () => ({
	ModelPicker: ({ models }: { models: ModelRecord }) => (
		<div data-testid="model-picker">{Object.keys(models ?? {}).join(",")}</div>
	),
}))

const b1: ModelRecord = {
	b1: {
		maxTokens: 4096,
		contextWindow: 8192,
		supportsPromptCache: false,
		description: "Model B",
	},
}

const apiConfiguration: ProviderSettings = {
	apiProvider: providerIdentifiers.lmstudio,
	lmStudioBaseUrl: "http://localhost:1234",
}

const renderPanel = () => render(<LMStudio apiConfiguration={apiConfiguration} setApiConfigurationField={vi.fn()} />)

const postLmStudioModelsReply = (reply: { lmStudioModels: ModelRecord; lmStudioRequestId?: number }) => {
	window.dispatchEvent(new MessageEvent("message", { data: { type: "lmStudioModels", ...reply } }))
}

describe("LMStudio catalog replies", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("ignores a stale empty reply from a superseded request but applies the current request's empty reply", () => {
		renderPanel()

		// The mount effect fired request A for URL A.
		const requestIdA = vi.mocked(vscode.postMessage).mock.calls[0][0].values?.requestId as number

		// The user switches to URL B while A is still in flight; B is now current.
		requestLmStudioModels("http://localhost:5678")
		const requestIdB = getCurrentLmStudioRequestId() as number
		expect(requestIdB).not.toBe(requestIdA)

		// B's models arrive first and are applied.
		act(() => {
			postLmStudioModelsReply({ lmStudioModels: b1, lmStudioRequestId: requestIdB })
		})
		expect(screen.getByTestId("model-picker").textContent).toContain("b1")

		// A's empty reply arrives late; it must NOT clear the picker.
		act(() => {
			postLmStudioModelsReply({ lmStudioModels: {}, lmStudioRequestId: requestIdA })
		})
		expect(screen.getByTestId("model-picker").textContent).toContain("b1")

		// An empty reply for the CURRENT request still settles the picker
		// (the issue 2678 always-answer guarantee).
		act(() => {
			postLmStudioModelsReply({ lmStudioModels: {}, lmStudioRequestId: requestIdB })
		})
		expect(screen.getByTestId("model-picker").textContent).toBe("")
	})

	it("applies replies that carry no requestId", () => {
		renderPanel()

		act(() => {
			postLmStudioModelsReply({ lmStudioModels: b1 })
		})
		expect(screen.getByTestId("model-picker").textContent).toContain("b1")
	})
})
