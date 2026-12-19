vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue: unknown) => defaultValue,
		}),
	},
}))

const { getZooGatewayModels } = vi.hoisted(() => ({
	getZooGatewayModels: vi.fn(),
}))

vi.mock("../fetchers/zoo-gateway", () => ({ getZooGatewayModels }))

import { providerIdentifiers, zooPaaSDefaultModelId } from "@roo-code/types"

import { ZooPaaSHandler, ZOO_PAAS_INFERENCE_ENDPOINT_PLACEHOLDER } from "../zoo-paas"

const NOT_CONFIGURED_ERROR =
	"Zoo PaaS inference is not configured. The provider is available for setup, but it cannot send prompts yet."

describe("ZooPaaSHandler", () => {
	beforeEach(() => {
		getZooGatewayModels.mockReset()
	})

	it("uses a reserved placeholder endpoint and exposes the configured model", () => {
		const handler = new ZooPaaSHandler({ zooPaaSModelId: "anthropic/claude-sonnet-4.5" })

		expect(ZOO_PAAS_INFERENCE_ENDPOINT_PLACEHOLDER).toBe("https://inference.zoo-paas.invalid/v1")
		expect(handler.getModel().id).toBe("anthropic/claude-sonnet-4.5")
	})

	it("uses the Zoo Gateway catalog with the signed-in session", async () => {
		const models = { [zooPaaSDefaultModelId]: { maxTokens: 8192, contextWindow: 200000 } }
		getZooGatewayModels.mockResolvedValue(models)
		const handler = new ZooPaaSHandler({ zooSessionToken: "zoo_ext_test_token" })

		await expect(
			handler.fetchModels({ provider: providerIdentifiers.zooPaaS, apiKey: "zoo_ext_test_token" }),
		).resolves.toBe(models)
		expect(getZooGatewayModels).toHaveBeenCalledWith({ zooSessionToken: "zoo_ext_test_token" })
	})

	it("fails locally before dispatching streaming prompts", async () => {
		const handler = new ZooPaaSHandler({ zooSessionToken: "zoo_ext_test_token" })
		const dispatch = vi.spyOn(handler["client"].chat.completions, "create")
		const stream = handler.createMessage("system", [], { taskId: "task-1" })

		await expect(stream.next()).rejects.toThrow(NOT_CONFIGURED_ERROR)
		expect(dispatch).not.toHaveBeenCalled()
		expect(getZooGatewayModels).not.toHaveBeenCalled()
	})

	it("fails locally before dispatching single prompts", async () => {
		const handler = new ZooPaaSHandler({ zooSessionToken: "zoo_ext_test_token" })
		const dispatch = vi.spyOn(handler["client"].chat.completions, "create")

		await expect(handler.completePrompt("prompt")).rejects.toThrow(NOT_CONFIGURED_ERROR)
		expect(dispatch).not.toHaveBeenCalled()
		expect(getZooGatewayModels).not.toHaveBeenCalled()
	})
})
