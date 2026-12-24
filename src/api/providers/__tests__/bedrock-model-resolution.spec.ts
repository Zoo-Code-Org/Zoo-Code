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
		output: { message: { content: [{ text: "done" }] } },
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

	describe.each(["createMessage", "completePrompt"] as const)("%s", (entry) => {
		it.each<{ options: ApiHandlerOptions; expected: string }>([
			{ options: {}, expected: bedrockDefaultModelId },
			{
				options: { awsCustomArn: "arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-premier-v1:0" },
				expected: "amazon.nova-premier-v1:0",
			},
			{
				options: { apiModelId: "in.openai.gpt-5.6-terra" },
				expected: "in.openai.gpt-5.6-terra",
			},
			{
				options: { awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/my-custom-profile" },
				expected: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/my-custom-profile",
			},
			{
				options: { apiModelId: "us.anthropic.claude-sonnet-4-6" },
				expected: "anthropic.claude-sonnet-4-6",
			},
			{
				options: { apiModelId: "anthropic.claude-sonnet-4-6", awsUseCrossRegionInference: true },
				expected: "us.anthropic.claude-sonnet-4-6",
			},
			{
				options: { apiModelId: "us.anthropic.claude-sonnet-4-6", awsUseGlobalInference: true },
				expected: "global.anthropic.claude-sonnet-4-6",
			},
		])("sends $expected for $options", async ({ options, expected }) => {
			const handler = new AwsBedrockHandler({ ...baseOptions, ...options })

			if (entry === "createMessage") {
				await collectStream(handler.createMessage("system prompt", messages))
			} else {
				await handler.completePrompt("test prompt")
			}

			expect(mockSend).toHaveBeenCalledTimes(1)
			expect(mockCommandInputs[0]?.modelId).toBe(expected)
		})
	})
})
