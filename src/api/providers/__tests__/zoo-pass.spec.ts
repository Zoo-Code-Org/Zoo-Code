vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue: unknown) => defaultValue,
		}),
	},
	window: { showErrorMessage: vi.fn().mockResolvedValue(undefined) },
	env: { openExternal: vi.fn(), uriScheme: "vscode", appName: "VS Code" },
	Uri: { parse: (value: string) => value },
}))

const { getZooGatewayModels } = vi.hoisted(() => ({
	getZooGatewayModels: vi.fn(),
}))

vi.mock("../fetchers/zoo-gateway", () => ({ getZooGatewayModels }))
vi.mock("../../../services/zoo-code-auth", () => ({
	clearZooCodeToken: vi.fn(),
	getZooCodeBaseUrl: () => "https://zoo.example",
	resolveZooGatewaySessionToken: (token?: string) => token,
}))

import { providerIdentifiers, zooPassDefaultModelId } from "@roo-code/types"

import { classifyGatewayApiError } from "../zoo-gateway"
import { ZooPassHandler } from "../zoo-pass"

describe("ZooPassHandler", () => {
	beforeEach(() => {
		getZooGatewayModels.mockReset()
	})

	it("sends requests to the Zoo Pass endpoint with the configured model", () => {
		const handler = new ZooPassHandler({
			zooSessionToken: "zoo_ext_test_token",
			zooPassModelId: "deepseek/deepseek-v4.1-flash-1214",
		})

		expect(handler["client"].baseURL).toBe("https://zoo.example/api/zoo-pass/v1")
		expect(handler.getModel().id).toBe("deepseek/deepseek-v4.1-flash-1214")
	})

	it("falls back to the Zoo Pass default model", () => {
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })

		expect(handler.getModel().id).toBe(zooPassDefaultModelId)
	})

	it("lists models from the Zoo Pass endpoint with the signed-in session", async () => {
		const models = { [zooPassDefaultModelId]: { maxTokens: 8192, contextWindow: 200000 } }
		getZooGatewayModels.mockResolvedValue(models)
		const handler = new ZooPassHandler({ zooSessionToken: "zoo_ext_test_token" })

		await expect(
			handler.fetchModels({ provider: providerIdentifiers.zooPass, apiKey: "zoo_ext_test_token" }),
		).resolves.toBe(models)
		expect(getZooGatewayModels).toHaveBeenCalledWith({
			zooSessionToken: "zoo_ext_test_token",
			zooGatewayBaseUrl: "https://zoo.example/api/zoo-pass/v1",
		})
	})

	it("refuses to send a prompt without a Zoo Code session", async () => {
		const handler = new ZooPassHandler({})

		await expect(handler.completePrompt("prompt")).rejects.toThrow(
			"Zoo Pass requires authentication. Please sign in to Zoo Code first.",
		)
	})
})

describe("classifyGatewayApiError for Zoo Pass", () => {
	it.each(["zoo_pass_required", "zoo_pass_payment_failed", "zoo_pass_paused"])("routes %s to Zoo Pass", (code) => {
		const status = code === "zoo_pass_paused" ? 403 : 402
		expect(classifyGatewayApiError({ status, code })).toEqual({ kind: "zoo_pass", code })
	})

	it("keeps the credits prompt for other 402s", () => {
		expect(classifyGatewayApiError({ status: 402, code: "insufficient_credits" })).toEqual({
			kind: "add_credits",
			budgetExceeded: false,
		})
	})
})
