// npx vitest run src/api/providers/__tests__/bedrock-unresolved-model.spec.ts

import { ApiHandlerOptions } from "../../../shared/api"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"

import { bedrockDefaultModelId } from "@roo-code/types"

import { AwsBedrockHandler } from "../bedrock"

// Mock AWS SDK credential providers and Bedrock client
vitest.mock("@aws-sdk/credential-providers", () => ({
	fromIni: vitest.fn().mockReturnValue({
		accessKeyId: "test-access-key",
		secretAccessKey: "test-secret-key",
	}),
}))

// Payloads handed to the Converse commands, for outbound model ID assertions.
const mockCommandInputs: Record<string, unknown>[] = []

// Mock Smithy client
vitest.mock("@smithy/smithy-client", () => ({
	throwDefaultError: vitest.fn(),
}))

// Create a mock send function that we can reference
const mockSend = vitest.fn().mockImplementation(async () => {
	return {
		$metadata: {
			httpStatusCode: 200,
			requestId: "mock-request-id",
		},
		stream: asyncStreamFrom([
			{
				metadata: {
					usage: {
						inputTokens: 10,
						outputTokens: 5,
					},
				},
			},
		]),
	}
})

// Mock AWS SDK modules
vitest.mock("@aws-sdk/client-bedrock-runtime", () => {
	const asCommand = (params: Record<string, unknown>) => ({
		...params,
		input: params,
		middlewareStack: {
			clone: () => ({ resolve: () => {} }),
			use: () => {},
		},
	})

	return {
		BedrockRuntimeClient: vitest.fn().mockImplementation(function () {
			return {
				send: mockSend,
				config: { region: "us-east-1" },
				middlewareStack: {
					clone: () => ({ resolve: () => {} }),
					use: () => {},
				},
			}
		}),
		ConverseStreamCommand: vitest.fn(function (params: Record<string, unknown>) {
			mockCommandInputs.push(params)
			return asCommand(params)
		}),
		ConverseCommand: vitest.fn(function (params: Record<string, unknown>) {
			mockCommandInputs.push(params)
			return asCommand(params)
		}),
	}
})

describe("AwsBedrockHandler model resolution", () => {
	const baseOptions: ApiHandlerOptions = {
		awsAccessKey: "test-access-key",
		awsSecretKey: "test-secret-key",
		awsRegion: "us-east-1",
	}

	const messages = [{ role: "user" as const, content: "user message" }]

	beforeEach(() => {
		clearAllMocks()
		mockCommandInputs.length = 0
	})

	it("stops createMessage with an error that names the provider and requested model ID", async () => {
		const handler = new AwsBedrockHandler({ ...baseOptions, apiModelId: "amazon.ergo-99.0" })

		await expect(collectStream(handler.createMessage("system prompt", messages))).rejects.toThrow(
			'Bedrock: the selected model "amazon.ergo-99.0" is not in the model registry',
		)

		expect(mockSend).not.toHaveBeenCalled()
	})

	it("stops completePrompt with the same error when the selected model is not in the registry", async () => {
		const handler = new AwsBedrockHandler({ ...baseOptions, apiModelId: "amazon.ergo-99.0" })

		await expect(handler.completePrompt("test prompt")).rejects.toThrow(
			'Bedrock: the selected model "amazon.ergo-99.0" is not in the model registry',
		)

		expect(mockSend).not.toHaveBeenCalled()
	})

	it("resolves the provider default when no model was selected", async () => {
		const handler = new AwsBedrockHandler({ ...baseOptions })

		expect(handler.getModel().id).toBe(bedrockDefaultModelId)

		await collectStream(handler.createMessage("system prompt", messages))

		expect(mockSend).toHaveBeenCalledTimes(1)
		expect(mockCommandInputs[0]?.modelId).toBe(bedrockDefaultModelId)
	})

	it("keeps the non-foundation-model ARN passthrough", async () => {
		const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/my-custom-profile"
		const handler = new AwsBedrockHandler({ ...baseOptions, awsCustomArn: arn })

		await collectStream(handler.createMessage("system prompt", messages))

		expect(mockSend).toHaveBeenCalledTimes(1)
		expect(mockCommandInputs[0]?.modelId).toBe(arn)
	})

	it("stops the request when a foundation-model ARN names an unregistered model", async () => {
		const arn = "arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-99.0"
		const handler = new AwsBedrockHandler({ ...baseOptions, awsCustomArn: arn })

		await expect(collectStream(handler.createMessage("system prompt", messages))).rejects.toThrow(
			`Bedrock: the selected model "${arn}" is not in the model registry`,
		)

		expect(mockSend).not.toHaveBeenCalled()
	})

	it("sends a registered model ID unchanged", async () => {
		const handler = new AwsBedrockHandler({
			...baseOptions,
			apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
		})

		await collectStream(handler.createMessage("system prompt", messages))

		expect(mockSend).toHaveBeenCalledTimes(1)
		expect(mockCommandInputs[0]?.modelId).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0")
	})

	it("accepts an inference-profile prefixed ID whose base model is registered", async () => {
		const handler = new AwsBedrockHandler({
			...baseOptions,
			apiModelId: "us.anthropic.claude-3-5-sonnet-20241022-v2:0",
		})

		await expect(collectStream(handler.createMessage("system prompt", messages))).resolves.toBeDefined()

		expect(mockSend).toHaveBeenCalledTimes(1)
	})
})
