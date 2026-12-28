import { QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"

import { type ExtensionMessage, LmStudioModelsMessageType } from "@roo-code/types"

import { createTestQueryClient } from "@src/utils/test-utils"
import { vscode } from "@src/utils/vscode"

import { useLmStudioModels } from "../useLmStudioModels"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

it("reads a saved alias from the active server response", async () => {
	const client = createTestQueryClient()
	const wrapper = ({ children }: PropsWithChildren) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	)
	const send = (data: ExtensionMessage) => act(() => void window.dispatchEvent(new MessageEvent("message", { data })))
	const { result } = renderHook(() => useLmStudioModels("instance"), { wrapper })
	await waitFor(() =>
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: LmStudioModelsMessageType.requestLmStudioModels,
			values: undefined,
		}),
	)

	const catalogModel = { contextWindow: 8192, supportsPromptCache: false, supportsImages: false }
	const alias = { ...catalogModel, contextWindow: 2048, supportsImages: true }
	send({
		type: LmStudioModelsMessageType.lmStudioModels,
		lmStudioModels: { model: catalogModel },
		lmStudioModelAliases: { instance: catalogModel },
		lmStudioModelsPreview: true,
	})
	expect(result.current.data).toBeUndefined()

	send({
		type: LmStudioModelsMessageType.lmStudioModels,
		lmStudioModels: { model: catalogModel },
		lmStudioModelAliases: { instance: alias },
		lmStudioModelsPreview: false,
	})
	await waitFor(() => expect(result.current.data).toEqual({ model: catalogModel, instance: alias }))
})
