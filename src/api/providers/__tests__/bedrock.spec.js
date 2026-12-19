// Mock TelemetryService before other imports
const mockCaptureException = vi.fn();
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: (...args) => mockCaptureException(...args),
        },
    },
}));
// Mock AWS SDK credential providers
vi.mock("@aws-sdk/credential-providers", () => {
    const mockFromIni = vi.fn().mockReturnValue({
        accessKeyId: "profile-access-key",
        secretAccessKey: "profile-secret-key",
    });
    return { fromIni: mockFromIni };
});
vi.mock("../../../utils/networkProxy", () => ({
    getSystemProxyUrl: vi.fn().mockReturnValue(undefined),
}));
vi.mock("@smithy/node-http-handler", () => ({
    NodeHttpHandler: vi.fn(),
}));
vi.mock("http-proxy-agent", () => ({
    HttpProxyAgent: vi.fn(),
}));
vi.mock("https-proxy-agent", () => ({
    HttpsProxyAgent: vi.fn(),
}));
// Mock BedrockRuntimeClient and ConverseStreamCommand
vi.mock("@aws-sdk/client-bedrock-runtime", () => {
    const mockSend = vi.fn().mockResolvedValue({
        stream: [],
    });
    const mockConverseStreamCommand = vi.fn();
    return {
        BedrockRuntimeClient: vi.fn().mockImplementation(function () {
            return {
                send: mockSend,
            };
        }),
        ConverseStreamCommand: mockConverseStreamCommand,
        ConverseCommand: vi.fn(),
    };
});
import { AwsBedrockHandler } from "../bedrock";
import { ConverseStreamCommand, BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { BEDROCK_1M_CONTEXT_MODEL_IDS, BEDROCK_SERVICE_TIER_MODEL_IDS, bedrockModels, bedrockDefaultModelId, SERVICE_TIER_KEY, ApiProviderError, BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL, BEDROCK_DEFAULT_CONTEXT, BEDROCK_MAX_TOKENS, resolveBedrockRequestModelId, } from "@roo-code/types";
import { getSystemProxyUrl } from "../../../utils/networkProxy";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { clearAllMocks } from "../../../test-utils/reset";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { REASONING_ONLY_PLACEHOLDER } from "../../transform/bedrock-converse-format";
import { OutputTokenLimitError } from "../utils/output-token-limit-error";
// Get access to the mocked functions
const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand);
const mockBedrockRuntimeClient = vi.mocked(BedrockRuntimeClient);
const mockGetSystemProxyUrl = vi.mocked(getSystemProxyUrl);
const mockNodeHttpHandler = vi.mocked(NodeHttpHandler);
const mockHttpProxyAgent = vi.mocked(HttpProxyAgent);
const mockHttpsProxyAgent = vi.mocked(HttpsProxyAgent);
describe("AwsBedrockHandler", () => {
    let handler;
    beforeEach(() => {
        // Clear all mocks before each test
        clearAllMocks();
        handler = new AwsBedrockHandler({
            apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
            awsAccessKey: "test-access-key",
            awsSecretKey: "test-secret-key",
            awsRegion: "us-east-1",
        });
    });
    it.each(["isn't supported", "isn’t supported.", "is not supported"])("explains inference-profile errors with wording %s", async (wording) => {
        handler["client"].send = vi
            .fn()
            .mockRejectedValue(new Error(`Invocation with on-demand throughput ${wording}`));
        await expect(collectStream(handler.createMessage("system", [{ role: "user", content: "hello" }]))).rejects.toThrow("Try enabling cross-region inference in settings");
    });
    it("directs a custom ARN to an inference-profile ARN, not the routing settings", async () => {
        const provider = new AwsBedrockHandler({
            awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0",
            awsAccessKey: "test-access-key",
            awsSecretKey: "test-secret-key",
            awsRegion: "us-east-1",
        });
        provider["client"].send = vi
            .fn()
            .mockRejectedValue(new Error("Invocation with on-demand throughput isn't supported"));
        const error = await collectStream(provider.createMessage("system", [{ role: "user", content: "hello" }])).then(() => undefined, (e) => e);
        expect(error?.message).toContain("inference-profile ARN");
        expect(error?.message).not.toContain("Try enabling cross-region inference");
    });
    it("preserves a newly discovered foundation-model ID rather than invoking the default Claude model", () => {
        const provider = new AwsBedrockHandler({
            apiModelId: "custom-arn",
            awsRegion: "eu-west-3",
            awsCustomArn: "arn:aws:bedrock:eu-west-3::foundation-model/mistral.new-model-v1:0",
        });
        expect(provider.getModel().id).toBe("mistral.new-model-v1:0");
        expect(provider.getModel().info.supportsReasoningBudget).not.toBe(true);
    });
    it("sends the same trimmed ARN as the settings preview when the ARN has spaces around it", () => {
        const arn = "arn:aws:bedrock:eu-west-3:123456789012:inference-profile/eu.anthropic.claude-opus-4-8";
        const options = { apiModelId: "custom-arn", awsRegion: "eu-west-3", awsCustomArn: ` ${arn} ` };
        const provider = new AwsBedrockHandler({ ...options });
        expect(provider.getModel().id).toBe(arn);
        expect(provider.getModel().id).toBe(resolveBedrockRequestModelId(options));
        // The model that the ARN names gives the limits, as in the settings.
        expect(provider.getModel().info.contextWindow).toBe(bedrockModels["anthropic.claude-opus-4-8"].contextWindow);
    });
    it("ignores a blank ARN when a model is selected, as the settings preview does", () => {
        const options = { apiModelId: "anthropic.claude-opus-4-8", awsRegion: "eu-west-3", awsCustomArn: "  " };
        const provider = new AwsBedrockHandler({ ...options });
        expect(provider.getModel().id).toBe("anthropic.claude-opus-4-8");
        expect(provider.getModel().id).toBe(resolveBedrockRequestModelId(options));
    });
    it.each([
        ["no ARN", undefined],
        ["a blank ARN", "  "],
    ])("rejects the custom-arn sentinel before sending a request with %s", async (_name, awsCustomArn) => {
        const provider = new AwsBedrockHandler({ apiModelId: "custom-arn", awsRegion: "eu-west-3", awsCustomArn });
        const send = vi.fn();
        provider["client"].send = send;
        await expect(collectStream(provider.createMessage("system", [{ role: "user", content: "hello" }]))).rejects.toThrow("Enter a custom ARN");
        await expect(provider.completePrompt("hello")).rejects.toThrow("Enter a custom ARN");
        expect(send).not.toHaveBeenCalled();
    });
    it.each(["max_tokens", "end_turn", "tool_use", "stop_sequence"])("reports truncation only for %s, after preserving usage", async (stopReason) => {
        handler["client"].send = vi.fn().mockResolvedValue({
            stream: asyncStreamFrom([
                { contentBlockDelta: { delta: { reasoningContent: { text: "Still thinking" } } } },
                { messageStop: { stopReason } },
                { metadata: { usage: { inputTokens: 37, outputTokens: 16384 } } },
            ]),
        });
        const chunks = [];
        const consume = async () => {
            for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hello" }])) {
                chunks.push(chunk);
            }
        };
        if (stopReason === "max_tokens") {
            const error = await consume().then(() => undefined, (e) => e);
            expect(error).toBeInstanceOf(OutputTokenLimitError);
            expect(error.message).toContain("Output token limit reached. Consider increasing Max Output Tokens");
        }
        else {
            await expect(consume()).resolves.toBeUndefined();
        }
        expect(chunks).toEqual(expect.arrayContaining([
            { type: "reasoning", text: "Still thinking" },
            expect.objectContaining({ type: "usage", inputTokens: 37, outputTokens: 16384 }),
        ]));
    });
    it.each([
        ["anthropic.claude-sonnet-4-5-20250929-v1:0", 64_000],
        ["anthropic.claude-sonnet-4-6", 64_000],
        ["anthropic.claude-sonnet-5", 128_000],
        ["anthropic.claude-opus-4-7", 128_000],
        ["anthropic.claude-opus-4-8", 128_000],
        ["anthropic.claude-opus-5", 128_000],
        ["anthropic.claude-opus-5-5", 128_000],
        ["anthropic.claude-haiku-5-5", 128_000],
    ].flatMap(([apiModelId, ceiling]) => [true, false].flatMap((enableReasoningEffort) => [undefined, ceiling].map((modelMaxTokens) => ({
        apiModelId,
        ceiling,
        enableReasoningEffort,
        modelMaxTokens,
    })))))("exposes $apiModelId output ceiling without raising request defaults (reasoning effort: $enableReasoningEffort, modelMaxTokens: $modelMaxTokens)", async ({ apiModelId, ceiling, enableReasoningEffort, modelMaxTokens }) => {
        const provider = new AwsBedrockHandler({ apiModelId, enableReasoningEffort, modelMaxTokens });
        const modelInfo = provider.getModel().info;
        expect(modelInfo.maxTokens).toBe(ceiling);
        provider["client"].send = vi.fn().mockResolvedValue({ stream: asyncStreamFrom([]) });
        await collectStream(provider.createMessage("system", [{ role: "user", content: "hello" }]));
        const expected = modelMaxTokens && (enableReasoningEffort || modelInfo.supportsMaxTokens)
            ? ceiling
            : enableReasoningEffort
                ? 16_384
                : 8192;
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(expect.objectContaining({
            inferenceConfig: expect.objectContaining({ maxTokens: expected }),
        }));
    });
    it.each([
        ["anthropic.claude-sonnet-4-5-20250929-v1:0", false],
        ["minimax.minimax-m2", true],
    ])("replays stored thinking to %s only when the model preserves reasoning", async (apiModelId, kept) => {
        const provider = new AwsBedrockHandler({ apiModelId, awsRegion: "us-east-1" });
        provider["client"].send = vi.fn().mockResolvedValue({ stream: asyncStreamFrom([]) });
        // A MiniMax-signed thinking block survives a mid-task switch to Bedrock.
        const history = [
            { role: "user", content: "hello" },
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "Signed by MiniMax.", signature: "minimax-signature" },
                    { type: "text", text: "Done." },
                    { type: "tool_use", id: "t1", name: "read_file", input: {} },
                ],
            },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        ];
        await collectStream(provider.createMessage("system", history));
        const [{ messages }] = mockConverseStreamCommand.mock.lastCall;
        expect(messages?.[1].content).toStrictEqual([
            ...(kept ? [{ reasoningContent: { reasoningText: { text: "Signed by MiniMax." } } }] : []),
            { text: "Done." },
            { toolUse: { toolUseId: "t1", name: "read_file", input: {} } },
        ]);
    });
    it("drops stored reasoning when no model info is given", () => {
        const provider = new AwsBedrockHandler({ apiModelId: "minimax.minimax-m2", awsRegion: "us-east-1" });
        const history = [
            { role: "assistant", content: [{ type: "reasoning", text: "Plan.", summary: [] }] },
        ];
        const { messages } = provider["convertToBedrockConverseMessages"](history);
        expect(messages[0].content).toStrictEqual([{ text: REASONING_ONLY_PLACEHOLDER }]);
    });
    describe("getModel", () => {
        it("should return the correct model info for a standard model", () => {
            const modelInfo = handler.getModel();
            expect(modelInfo.id).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            expect(modelInfo.info).toBeDefined();
            expect(modelInfo.info.maxTokens).toBeDefined();
            expect(modelInfo.info.contextWindow).toBeDefined();
        });
        it("should identify itself as Zoo Code in the AWS client app id", () => {
            expect(mockBedrockRuntimeClient).toHaveBeenCalledWith(expect.objectContaining({
                userAgentAppId: expect.stringMatching(/^ZooCode#/),
            }));
        });
        it("should use custom ARN when provided", () => {
            // This test is incompatible with the refactored implementation
            // The implementation now extracts the model ID from the ARN instead of using the ARN directly
            // We'll update the test to match the new behavior
            const customArnHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                awsCustomArn: "arn:aws:bedrock:us-east-1::inference-profile/custom-model",
            });
            const modelInfo = customArnHandler.getModel();
            // Now we expect the model ID to be extracted from the ARN
            expect(modelInfo.id).toBe("arn:aws:bedrock:us-east-1::inference-profile/custom-model");
            expect(modelInfo.info).toBeDefined();
        });
        it("should use default prompt router model when prompt router arn is entered but no model can be identified from the ARN", () => {
            const customArnHandler = new AwsBedrockHandler({
                awsCustomArn: "arn:aws:bedrock:ap-northeast-3:123456789012:default-prompt-router/my_router_arn_no_model",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            const modelInfo = customArnHandler.getModel();
            expect(modelInfo.id).toBe("arn:aws:bedrock:ap-northeast-3:123456789012:default-prompt-router/my_router_arn_no_model");
            expect(modelInfo.info).toBeDefined();
            expect(modelInfo.info.maxTokens).toBe(4096);
        });
        it("uses the published Ergo Global registry values", () => {
            expect(bedrockModels["amazon.ergo-1.0"]).toMatchObject({
                contextWindow: 1_000_000,
                maxTokens: 131_072,
                supportsImages: false,
                supportsPromptCache: true,
                inputPrice: 1,
                outputPrice: 3,
                cacheReadsPrice: 0.03,
                cacheWritesPrice: 1.25,
            });
        });
        it.each(["foundation-model", "inference-profile", "application-inference-profile", "prompt-router"])("keeps non-Ergo %s routing with both options on", async (resource) => {
            const id = "anthropic.claude-3-5-sonnet-20241022-v2:0";
            const arn = `arn:aws:bedrock:us-east-1:123456789012:${resource}/${id}`;
            const provider = new AwsBedrockHandler({
                awsCustomArn: arn,
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
                awsUseCrossRegionInference: true,
            });
            await provider.createMessage("System", [{ role: "user", content: "Hello" }]).next();
            expect(mockConverseStreamCommand.mock.calls[0][0].modelId).toBe(resource === "foundation-model" ? id : arn);
        });
        it.each(["application-inference-profile", "prompt-router"].flatMap((resource) => ["us-east-1", "eu-west-1"].map((awsRegion) => ({ resource, awsRegion }))))("estimates opaque Ergo profile prices for %j", async ({ resource, awsRegion }) => {
            const arn = `arn:aws:bedrock:${awsRegion}:123456789012:${resource}/example`;
            const provider = new AwsBedrockHandler({
                awsCustomArn: arn,
                awsCustomArnBaseModelId: "amazon.ergo-1.0",
                awsRegion,
            });
            await provider.createMessage("System", [{ role: "user", content: "Hello" }]).next();
            expect(mockConverseStreamCommand.mock.calls[0][0].modelId).toBe(arn);
            expect(provider.getModel().info).toMatchObject(awsRegion === "us-east-1" ? { inputPrice: 1.1, outputPrice: 3.3 } : { inputPrice: 1, outputPrice: 3 });
        });
        it.each(["global", "us"].flatMap((profile) => [false, true].map((enabled) => ({ profile, enabled }))))("preserves the Ergo inference-profile ARN for %j", async ({ profile, enabled }) => {
            const arn = `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${profile}.amazon.ergo-1.0`;
            const ergoHandler = new AwsBedrockHandler({
                awsCustomArn: arn,
                awsUseGlobalInference: enabled,
                awsUseCrossRegionInference: enabled,
                awsRegion: "us-east-1",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
            });
            await ergoHandler.createMessage("System prompt", [{ role: "user", content: "Hello" }]).next();
            expect(mockConverseStreamCommand.mock.calls[0][0].modelId).toBe(arn);
            expect(ergoHandler.getModel().info.contextWindow).toBe(1_000_000);
            expect(ergoHandler.getModel().info).toMatchObject(profile === "us"
                ? {
                    inputPrice: 1.1,
                    outputPrice: 3.3,
                    cacheReadsPrice: 0.033,
                    cacheWritesPrice: 1.375,
                }
                : { inputPrice: 1, outputPrice: 3, cacheReadsPrice: 0.03, cacheWritesPrice: 1.25 });
        });
        it.each([
            "us-east-1",
            "us-west-2",
            "us-gov-west-1",
            "eu-west-1",
            "ap-southeast-2",
            "ap-northeast-1",
            "ca-central-1",
        ].flatMap((awsRegion) => [undefined, false, true].flatMap((awsUseGlobalInference) => [undefined, false, true].flatMap((awsUseCrossRegionInference) => [undefined, `arn:aws:bedrock:${awsRegion}::foundation-model/amazon.ergo-1.0`].map((awsCustomArn) => ({
            awsCustomArn,
            awsRegion,
            awsUseGlobalInference,
            awsUseCrossRegionInference,
        }))))))("sends a supported Ergo profile for %j", async (options) => {
            const createHandler = () => new AwsBedrockHandler({
                apiModelId: options.awsCustomArn ? "custom-arn" : "amazon.ergo-1.0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                ...options,
                awsRegion: options.awsCustomArn
                    ? options.awsRegion === "eu-west-1"
                        ? "us-east-1"
                        : "eu-west-1"
                    : options.awsRegion,
            });
            const expectedProfile = options.awsUseGlobalInference
                ? "global"
                : options.awsUseCrossRegionInference && ["us-east-1", "us-west-2"].includes(options.awsRegion)
                    ? "us"
                    : "reject";
            const ergoHandler = createHandler();
            if (expectedProfile === "reject") {
                expect(ergoHandler.getModel().id).toBe("amazon.ergo-1.0");
                const expectedError = options.awsCustomArn
                    ? 'Amazon Ergo 1.0 requires "Use Global inference (auto-select optimal AWS Region)", or an ARN in a US region with "Use cross-region inference".'
                    : 'Amazon Ergo 1.0 requires "Use Global inference (auto-select optimal AWS Region)", or a US region with "Use cross-region inference".';
                await expect(ergoHandler.createMessage("System prompt", [{ role: "user", content: "Hello" }]).next()).rejects.toThrow(expectedError);
                await expect(ergoHandler.completePrompt("Hello")).rejects.toThrow(expectedError);
                expect(mockConverseStreamCommand).not.toHaveBeenCalled();
                expect(ConverseCommand).not.toHaveBeenCalled();
                expect(ergoHandler["client"].send).not.toHaveBeenCalled();
                expect(mockCaptureException).not.toHaveBeenCalled();
                return;
            }
            await ergoHandler.createMessage("System prompt", [{ role: "user", content: "Hello" }]).next();
            expect(mockConverseStreamCommand.mock.calls[0][0]).toMatchObject({
                modelId: `${expectedProfile}.amazon.ergo-1.0`,
                inferenceConfig: { maxTokens: expect.any(Number) },
            });
            expect(mockConverseStreamCommand.mock.calls[0][0].inferenceConfig?.maxTokens).toBe(131_072);
            await ergoHandler.completePrompt("Hello");
            expect(vi.mocked(ConverseCommand).mock.calls[0][0]).toMatchObject({
                modelId: `${expectedProfile}.amazon.ergo-1.0`,
                inferenceConfig: { maxTokens: 131_072 },
            });
            expect(ergoHandler.getModel().info).toMatchObject(expectedProfile === "us"
                ? {
                    inputPrice: 1.1,
                    outputPrice: 3.3,
                    cacheReadsPrice: 0.033,
                    cacheWritesPrice: 1.375,
                }
                : { inputPrice: 1, outputPrice: 3, cacheReadsPrice: 0.03, cacheWritesPrice: 1.25 });
        });
    });
    describe("proxy configuration", () => {
        afterEach(() => {
            mockGetSystemProxyUrl.mockReturnValue(undefined);
        });
        it("should configure NodeHttpHandler with HttpProxyAgent and HttpsProxyAgent when proxy URL is set", () => {
            mockGetSystemProxyUrl.mockReturnValue("http://proxy.corp.local:3128");
            new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            // Verify both proxy agents were created with the correct URL
            expect(mockHttpProxyAgent).toHaveBeenCalledWith("http://proxy.corp.local:3128");
            expect(mockHttpsProxyAgent).toHaveBeenCalledWith("http://proxy.corp.local:3128");
            // Verify NodeHttpHandler was created with both agents
            expect(mockNodeHttpHandler).toHaveBeenCalledWith(expect.objectContaining({
                httpAgent: expect.anything(),
                httpsAgent: expect.anything(),
                requestTimeout: 0,
            }));
            // Verify requestHandler was set on BedrockRuntimeClient config
            expect(mockBedrockRuntimeClient).toHaveBeenLastCalledWith(expect.objectContaining({ requestHandler: expect.anything() }));
        });
        it("should not create a proxy requestHandler when no proxy is configured", () => {
            new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            expect(mockNodeHttpHandler).not.toHaveBeenCalled();
            expect(mockBedrockRuntimeClient.mock.lastCall?.[0]?.requestHandler).toBeUndefined();
        });
        it("should apply proxy for API key authentication", () => {
            mockGetSystemProxyUrl.mockReturnValue("http://proxy.corp.local:3128");
            new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsUseApiKey: true,
                awsApiKey: "test-api-key",
                awsRegion: "us-east-1",
            });
            expect(mockNodeHttpHandler).toHaveBeenCalledWith(expect.objectContaining({
                httpsAgent: expect.anything(),
                requestTimeout: 0,
            }));
        });
        it("should pass a custom endpoint to getSystemProxyUrl for NO_PROXY matching", () => {
            new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                awsBedrockEndpoint: "https://bedrock.vpce.internal",
                awsBedrockEndpointEnabled: true,
            });
            expect(mockGetSystemProxyUrl).toHaveBeenCalledWith("https://bedrock.vpce.internal");
        });
        it("should pass undefined to getSystemProxyUrl when no custom endpoint is set", () => {
            new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            expect(mockGetSystemProxyUrl).toHaveBeenCalledWith(undefined);
        });
    });
    describe("region mapping and cross-region inference", () => {
        describe("isSystemInferenceProfile", () => {
            it("should return true for AWS inference profile prefixes", () => {
                const isSystemInferenceProfile = AwsBedrockHandler.isSystemInferenceProfile;
                expect(isSystemInferenceProfile("us.")).toBe(true);
                expect(isSystemInferenceProfile("eu.")).toBe(true);
                expect(isSystemInferenceProfile("apac.")).toBe(true);
            });
            it("should return false for other prefixes", () => {
                const isSystemInferenceProfile = AwsBedrockHandler.isSystemInferenceProfile;
                expect(isSystemInferenceProfile("ap.")).toBe(false);
                expect(isSystemInferenceProfile("apne1.")).toBe(false);
                expect(isSystemInferenceProfile("use1.")).toBe(false);
                expect(isSystemInferenceProfile("custom.")).toBe(false);
                expect(isSystemInferenceProfile("")).toBe(false);
            });
        });
        describe("parseBaseModelId", () => {
            it("should remove defined inference profile prefixes", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                // Access private method using type casting
                const parseBaseModelId = handler.parseBaseModelId.bind(handler);
                expect(parseBaseModelId("us.anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(parseBaseModelId("eu.anthropic.claude-3-haiku-20240307-v1:0")).toBe("anthropic.claude-3-haiku-20240307-v1:0");
                expect(parseBaseModelId("apac.anthropic.claude-3-opus-20240229-v1:0")).toBe("anthropic.claude-3-opus-20240229-v1:0");
            });
            it("should not modify model IDs without defined prefixes", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseBaseModelId = handler.parseBaseModelId.bind(handler);
                expect(parseBaseModelId("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(parseBaseModelId("amazon.titan-text-express-v1")).toBe("amazon.titan-text-express-v1");
            });
            it("should not modify model IDs with other prefixes", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseBaseModelId = handler.parseBaseModelId.bind(handler);
                // Other prefixes should be preserved as part of the model ID
                expect(parseBaseModelId("ap.anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("ap.anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(parseBaseModelId("apne1.anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("apne1.anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(parseBaseModelId("use1.anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("use1.anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
        });
        describe("cross-region inference integration", () => {
            it("should apply correct prefix when cross-region inference is enabled", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsUseCrossRegionInference: true,
                });
                const model = handler.getModel();
                expect(model.id).toBe("us.anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("should apply correct prefix for different regions", () => {
                const euHandler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "eu-west-1",
                    awsUseCrossRegionInference: true,
                });
                const apacHandler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "ap-southeast-1",
                    awsUseCrossRegionInference: true,
                });
                expect(euHandler.getModel().id).toBe("eu.anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(apacHandler.getModel().id).toBe("apac.anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("should not apply prefix when cross-region inference is disabled", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsUseCrossRegionInference: false,
                });
                const model = handler.getModel();
                expect(model.id).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("should not apply prefix for unsupported regions", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "unknown-region",
                    awsUseCrossRegionInference: true,
                });
                const model = handler.getModel();
                expect(model.id).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
        });
        describe("ARN parsing with inference profiles", () => {
            it("should detect cross-region inference from ARN model ID", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                const result = parseArn("arn:aws:bedrock:us-east-1:123456789012:foundation-model/us.anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(result.isValid).toBe(true);
                expect(result.crossRegionInference).toBe(true);
                expect(result.modelId).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("should not detect cross-region inference for non-prefixed models", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                const result = parseArn("arn:aws:bedrock:us-east-1:123456789012:foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(result.isValid).toBe(true);
                expect(result.crossRegionInference).toBe(false);
                expect(result.modelId).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("should detect cross-region inference for defined prefixes", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                const euResult = parseArn("arn:aws:bedrock:eu-west-1:123456789012:foundation-model/eu.anthropic.claude-3-5-sonnet-20241022-v2:0");
                const apacResult = parseArn("arn:aws:bedrock:ap-southeast-1:123456789012:foundation-model/apac.anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(euResult.crossRegionInference).toBe(true);
                expect(euResult.modelId).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(apacResult.crossRegionInference).toBe(true);
                expect(apacResult.modelId).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("should not detect cross-region inference for other prefixes", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                // Other prefixes should not trigger cross-region inference detection
                const result = parseArn("arn:aws:bedrock:us-east-1:123456789012:foundation-model/ap.anthropic.claude-3-5-sonnet-20241022-v2:0");
                expect(result.crossRegionInference).toBe(false);
                expect(result.modelId).toBe("ap.anthropic.claude-3-5-sonnet-20241022-v2:0"); // Should be preserved as-is
            });
        });
        describe("AWS GovCloud and China partition support", () => {
            it("should parse AWS GovCloud ARNs (arn:aws-us-gov:bedrock:...)", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-gov-west-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                const result = parseArn("arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0");
                expect(result.isValid).toBe(true);
                expect(result.region).toBe("us-gov-west-1");
                expect(result.modelType).toBe("inference-profile");
            });
            it("should parse AWS China ARNs (arn:aws-cn:bedrock:...)", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "cn-north-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                const result = parseArn("arn:aws-cn:bedrock:cn-north-1:123456789012:inference-profile/anthropic.claude-3-sonnet-20240229-v1:0");
                expect(result.isValid).toBe(true);
                expect(result.region).toBe("cn-north-1");
                expect(result.modelType).toBe("inference-profile");
            });
            it("should accept GovCloud custom ARN in handler constructor", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-gov-west-1",
                    awsCustomArn: "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0",
                });
                // Should not throw and should return valid model info
                const modelInfo = handler.getModel();
                expect(modelInfo.id).toBe("arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0");
                expect(modelInfo.info).toBeDefined();
            });
            it("should accept China region custom ARN in handler constructor", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "cn-north-1",
                    awsCustomArn: "arn:aws-cn:bedrock:cn-north-1:123456789012:inference-profile/anthropic.claude-3-sonnet-20240229-v1:0",
                });
                // Should not throw and should return valid model info
                const modelInfo = handler.getModel();
                expect(modelInfo.id).toBe("arn:aws-cn:bedrock:cn-north-1:123456789012:inference-profile/anthropic.claude-3-sonnet-20240229-v1:0");
                expect(modelInfo.info).toBeDefined();
            });
            it("should detect region mismatch in GovCloud ARN", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                });
                const parseArn = handler.parseArn.bind(handler);
                // Region in ARN (us-gov-west-1) doesn't match provided region (us-east-1)
                const result = parseArn("arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0", "us-east-1");
                expect(result.isValid).toBe(true);
                expect(result.region).toBe("us-gov-west-1");
                expect(result.errorMessage).toContain("Region mismatch");
            });
        });
    });
    describe("image handling", () => {
        const mockImageData = Buffer.from("test-image-data").toString("base64");
        beforeEach(() => {
            // Reset the mocks before each test
            mockConverseStreamCommand.mockReset();
        });
        it("should properly convert image content to Bedrock format", async () => {
            const messages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                data: mockImageData,
                                media_type: "image/jpeg",
                            },
                        },
                        {
                            type: "text",
                            text: "What's in this image?",
                        },
                    ],
                },
            ];
            const generator = handler.createMessage("", messages);
            await generator.next(); // Start the generator
            // Verify the command was created with the right payload
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Verify the image was properly formatted
            const imageBlock = commandArg.messages[0].content[0];
            expect(imageBlock).toHaveProperty("image");
            expect(imageBlock.image).toHaveProperty("format", "jpeg");
            expect(imageBlock.image.source).toHaveProperty("bytes");
            expect(imageBlock.image.source.bytes).toBeInstanceOf(Uint8Array);
        });
        it("should reject unsupported image formats", async () => {
            const messages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                data: mockImageData,
                                media_type: "image/tiff", // Type assertion to bypass TS
                            },
                        },
                    ],
                },
            ];
            const generator = handler.createMessage("", messages);
            await expect(generator.next()).rejects.toThrow("Unsupported image format: tiff");
        });
        it("should handle multiple images in a single message", async () => {
            const messages = [
                {
                    role: "user",
                    content: [
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                data: mockImageData,
                                media_type: "image/jpeg",
                            },
                        },
                        {
                            type: "text",
                            text: "First image",
                        },
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                data: mockImageData,
                                media_type: "image/png",
                            },
                        },
                        {
                            type: "text",
                            text: "Second image",
                        },
                    ],
                },
            ];
            const generator = handler.createMessage("", messages);
            await generator.next(); // Start the generator
            // Verify the command was created with the right payload
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Verify both images were properly formatted
            const firstImage = commandArg.messages[0].content[0];
            const secondImage = commandArg.messages[0].content[2];
            expect(firstImage).toHaveProperty("image");
            expect(firstImage.image).toHaveProperty("format", "jpeg");
            expect(secondImage).toHaveProperty("image");
            expect(secondImage.image).toHaveProperty("format", "png");
        });
    });
    describe("error handling and validation", () => {
        it("should handle invalid regions gracefully", () => {
            expect(() => {
                new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "", // Empty region
                });
            }).not.toThrow();
        });
        it("should validate ARN format and provide helpful error messages", () => {
            expect(() => {
                new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsCustomArn: "invalid-arn-format",
                });
            }).toThrow(/INVALID_ARN_FORMAT/);
        });
        it("should handle malformed ARNs with missing components", () => {
            expect(() => {
                new AwsBedrockHandler({
                    apiModelId: "test",
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsCustomArn: "arn:aws:bedrock:us-east-1",
                });
            }).toThrow(/INVALID_ARN_FORMAT/);
        });
    });
    describe("model information and configuration", () => {
        it("should preserve model information after applying cross-region prefixes", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseCrossRegionInference: true,
            });
            const model = handler.getModel();
            // Model ID should have prefix
            expect(model.id).toBe("us.anthropic.claude-3-5-sonnet-20241022-v2:0");
            // But model info should remain the same
            expect(model.info.maxTokens).toBe(8192);
            expect(model.info.contextWindow).toBe(200_000);
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
        });
        it("should handle model configuration overrides correctly", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                modelMaxTokens: 4096,
                awsModelContextWindow: 100_000,
            });
            const model = handler.getModel();
            // Should use override values
            expect(model.info.maxTokens).toBe(4096);
            expect(model.info.contextWindow).toBe(100_000);
        });
        it("should handle unknown models with sensible defaults", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "unknown.model.id",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            // Should fall back to default model info
            expect(model.info.maxTokens).toBeDefined();
            expect(model.info.contextWindow).toBeDefined();
            expect(typeof model.info.supportsImages).toBe("boolean");
            expect(typeof model.info.supportsPromptCache).toBe("boolean");
            // An unknown model has no bundled prices; it must not use the default model's prices.
            expect(model.info.inputPrice).toBeUndefined();
            expect(model.info.outputPrice).toBeUndefined();
        });
        it.each([
            [false, bedrockDefaultModelId],
            // The default model has no in-region support, so the routing must reach it too (#1667).
            [true, `eu.${bedrockDefaultModelId}`],
        ])("selects the default model when no model ID is configured (cross-region=%s)", (awsUseCrossRegionInference, expectedId) => {
            const handler = new AwsBedrockHandler({ awsRegion: "eu-west-3", awsUseCrossRegionInference });
            const model = handler.getModel();
            expect(model.id).toBe(expectedId);
            expect(model.info.contextWindow).toBe(bedrockModels[bedrockDefaultModelId].contextWindow);
        });
        it("should return Claude Fable 5 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-fable-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-fable-5");
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it("should return Claude Fable 5.1 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-fable-5-1",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-fable-5-1");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.cacheReadsPrice).toBe(0.25);
            expect(model.info.minTokensPerCachePoint).toBe(512);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it("should apply global inference prefix for Claude Fable 5.1 when awsUseGlobalInference is true", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-fable-5-1",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
            });
            const model = handler.getModel();
            expect(model.id).toBe("global.anthropic.claude-fable-5-1");
        });
        it("should apply global inference prefix for Claude Fable 5 when awsUseGlobalInference is true", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-fable-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
            });
            const model = handler.getModel();
            expect(model.id).toBe("global.anthropic.claude-fable-5");
        });
        it("should return Claude Sonnet 5 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-sonnet-5");
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it("should apply global inference prefix for Claude Sonnet 5 when awsUseGlobalInference is true", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
            });
            const model = handler.getModel();
            expect(model.id).toBe("global.anthropic.claude-sonnet-5");
        });
        it("should return Claude Sonnet 5.5 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-5-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-sonnet-5-5");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(2.0);
            expect(model.info.outputPrice).toBe(10.0);
            expect(model.info.cacheWritesPrice).toBe(2.5);
            expect(model.info.cacheWritesPrice1h).toBe(4.0);
            expect(model.info.cacheReadsPrice).toBe(0.1);
            expect(model.info.minTokensPerCachePoint).toBe(512);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it("should apply global inference prefix for Claude Sonnet 5.5 when awsUseGlobalInference is true", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-5-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
            });
            expect(handler.getModel().id).toBe("global.anthropic.claude-sonnet-5-5");
        });
        it("should return Claude Opus 5 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-opus-5");
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it("should apply global inference prefix for Claude Opus 5 when awsUseGlobalInference is true", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
            });
            const model = handler.getModel();
            expect(model.id).toBe("global.anthropic.claude-opus-5");
        });
        it("should return Claude Opus 5.5 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-5-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-opus-5-5");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(4.0);
            expect(model.info.outputPrice).toBe(20.0);
            expect(model.info.minTokensPerCachePoint).toBe(512);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it("should apply global inference prefix for Claude Opus 5.5 when awsUseGlobalInference is true", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-5-5",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseGlobalInference: true,
            });
            const model = handler.getModel();
            expect(model.id).toBe("global.anthropic.claude-opus-5-5");
        });
        it("should return Claude Haiku 5.5 model info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-haiku-5-5",
                awsAccessKey: "",
                awsSecretKey: "",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-haiku-5-5");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(0.1);
            expect(model.info.outputPrice).toBe(0.5);
            expect(model.info.cacheWritesPrice).toBe(0.125);
            expect(model.info.cacheReadsPrice).toBe(0.01);
            expect(model.info.minTokensPerCachePoint).toBe(512);
            expect(model.info.maxCachePoints).toBe(4);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.maxTokens).toBe(8192);
        });
        it.each([
            {
                label: "regional (us.)",
                option: { awsUseCrossRegionInference: true },
                expectedId: "us.anthropic.claude-haiku-5-5",
            },
            {
                label: "global",
                option: { awsUseGlobalInference: true },
                expectedId: "global.anthropic.claude-haiku-5-5",
            },
        ])("should apply the $label inference profile prefix for Claude Haiku 5.5", ({ option, expectedId }) => {
            // The user-verified invocation path: regional and global prefixes
            // must keep the known catalog entry's prompt-cache capability.
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-haiku-5-5",
                awsAccessKey: "",
                awsSecretKey: "",
                awsRegion: "us-east-1",
                ...option,
            });
            const model = handler.getModel();
            expect(model.id).toBe(expectedId);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.minTokensPerCachePoint).toBe(512);
        });
        it("should resolve a stored us.-prefixed Claude Haiku 5.5 id to catalog info", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "us.anthropic.claude-haiku-5-5",
                awsAccessKey: "",
                awsSecretKey: "",
                awsRegion: "us-east-1",
            });
            const model = handler.getModel();
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.inputPrice).toBe(0.1);
        });
    });
    describe("1M context beta feature", () => {
        it("should enable 1M context window when awsBedrock1MContext is true for Claude Sonnet 4", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: true,
            });
            const model = handler.getModel();
            // Should have 1M context window when enabled
            expect(model.info.contextWindow).toBe(1_000_000);
        });
        it("should apply 1M tier pricing when awsBedrock1MContext is true for Claude Sonnet 4.6", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-4-6",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(6.0);
            expect(model.info.outputPrice).toBe(22.5);
        });
        it("should use default context window when awsBedrock1MContext is false for Claude Sonnet 4", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: false,
            });
            const model = handler.getModel();
            // Should use default context window (200k)
            expect(model.info.contextWindow).toBe(200_000);
        });
        it("should not affect context window for non-Claude Sonnet 4 models", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: true,
            });
            const model = handler.getModel();
            // Should use default context window for non-Sonnet 4 models
            expect(model.info.contextWindow).toBe(200_000);
        });
        it("should include anthropic_beta parameter when 1M context is enabled", async () => {
            const handler = new AwsBedrockHandler({
                apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: true,
            });
            const messages = [
                {
                    role: "user",
                    content: "Test message",
                },
            ];
            const generator = handler.createMessage("", messages);
            await generator.next(); // Start the generator
            // Verify the command was created with the right payload
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Should include anthropic_beta in additionalModelRequestFields with both 1M context and fine-grained-tool-streaming
            expect(commandArg.additionalModelRequestFields).toBeDefined();
            expect(commandArg.additionalModelRequestFields.anthropic_beta).toContain("context-1m-2025-08-07");
            expect(commandArg.additionalModelRequestFields.anthropic_beta).toContain("fine-grained-tool-streaming-2025-05-14");
            // Should not include anthropic_version since thinking is not enabled
            expect(commandArg.additionalModelRequestFields.anthropic_version).toBeUndefined();
        });
        it("should not include 1M context beta when 1M context is disabled but still include fine-grained-tool-streaming", async () => {
            const handler = new AwsBedrockHandler({
                apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: false,
            });
            const messages = [
                {
                    role: "user",
                    content: "Test message",
                },
            ];
            const generator = handler.createMessage("", messages);
            await generator.next(); // Start the generator
            // Verify the command was created with the right payload
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Should include anthropic_beta with fine-grained-tool-streaming for Claude models
            expect(commandArg.additionalModelRequestFields).toBeDefined();
            expect(commandArg.additionalModelRequestFields.anthropic_beta).toContain("fine-grained-tool-streaming-2025-05-14");
            // Should NOT include 1M context beta
            expect(commandArg.additionalModelRequestFields.anthropic_beta).not.toContain("context-1m-2025-08-07");
        });
        it("should not include 1M context beta for non-Claude Sonnet 4 models but still include fine-grained-tool-streaming", async () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsBedrock1MContext: true,
            });
            const messages = [
                {
                    role: "user",
                    content: "Test message",
                },
            ];
            const generator = handler.createMessage("", messages);
            await generator.next(); // Start the generator
            // Verify the command was created with the right payload
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Should include anthropic_beta with fine-grained-tool-streaming for Claude models (even non-Sonnet 4)
            expect(commandArg.additionalModelRequestFields).toBeDefined();
            expect(commandArg.additionalModelRequestFields.anthropic_beta).toContain("fine-grained-tool-streaming-2025-05-14");
            // Should NOT include 1M context beta for non-Sonnet 4 models
            expect(commandArg.additionalModelRequestFields.anthropic_beta).not.toContain("context-1m-2025-08-07");
        });
        it("should enable 1M context window with cross-region inference for Claude Sonnet 4", () => {
            const handler = new AwsBedrockHandler({
                apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseCrossRegionInference: true,
                awsBedrock1MContext: true,
            });
            const model = handler.getModel();
            // Should have 1M context window even with cross-region prefix
            expect(model.info.contextWindow).toBe(1_000_000);
            // Model ID should have cross-region prefix
            expect(model.id).toBe(`us.${BEDROCK_1M_CONTEXT_MODEL_IDS[0]}`);
        });
        it("should include anthropic_beta parameter with cross-region inference for Claude Sonnet 4", async () => {
            const handler = new AwsBedrockHandler({
                apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
                awsUseCrossRegionInference: true,
                awsBedrock1MContext: true,
            });
            const messages = [
                {
                    role: "user",
                    content: "Test message",
                },
            ];
            const generator = handler.createMessage("", messages);
            await generator.next(); // Start the generator
            // Verify the command was created with the right payload
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[mockConverseStreamCommand.mock.calls.length - 1][0];
            // Should include anthropic_beta in additionalModelRequestFields with both 1M context and fine-grained-tool-streaming
            expect(commandArg.additionalModelRequestFields).toBeDefined();
            expect(commandArg.additionalModelRequestFields.anthropic_beta).toContain("context-1m-2025-08-07");
            expect(commandArg.additionalModelRequestFields.anthropic_beta).toContain("fine-grained-tool-streaming-2025-05-14");
            // Should not include anthropic_version since thinking is not enabled
            expect(commandArg.additionalModelRequestFields.anthropic_version).toBeUndefined();
            // Model ID should have cross-region prefix
            expect(commandArg.modelId).toBe(`us.${BEDROCK_1M_CONTEXT_MODEL_IDS[0]}`);
        });
    });
    describe("service tier feature", () => {
        const supportedModelId = BEDROCK_SERVICE_TIER_MODEL_IDS[0]; // amazon.nova-lite-v1:0
        beforeEach(() => {
            mockConverseStreamCommand.mockReset();
        });
        describe("pricing multipliers in getModel()", () => {
            it("should apply FLEX tier pricing with 50% discount", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "FLEX",
                });
                const model = handler.getModel();
                const baseModel = bedrockModels[supportedModelId];
                // FLEX tier should apply 0.5 multiplier (50% discount)
                expect(model.info.inputPrice).toBe(baseModel.inputPrice * 0.5);
                expect(model.info.outputPrice).toBe(baseModel.outputPrice * 0.5);
            });
            it("should apply PRIORITY tier pricing with 75% premium", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "PRIORITY",
                });
                const model = handler.getModel();
                const baseModel = bedrockModels[supportedModelId];
                // PRIORITY tier should apply 1.75 multiplier (75% premium)
                expect(model.info.inputPrice).toBe(baseModel.inputPrice * 1.75);
                expect(model.info.outputPrice).toBe(baseModel.outputPrice * 1.75);
            });
            it("should not modify pricing for STANDARD tier", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "STANDARD",
                });
                const model = handler.getModel();
                const baseModel = bedrockModels[supportedModelId];
                // STANDARD tier should not modify pricing (1.0 multiplier)
                expect(model.info.inputPrice).toBe(baseModel.inputPrice);
                expect(model.info.outputPrice).toBe(baseModel.outputPrice);
            });
            it("should not apply service tier pricing for unsupported models", () => {
                const unsupportedModelId = "anthropic.claude-3-5-sonnet-20241022-v2:0";
                const handler = new AwsBedrockHandler({
                    apiModelId: unsupportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "FLEX", // Try to apply FLEX tier
                });
                const model = handler.getModel();
                const baseModel = bedrockModels[unsupportedModelId];
                // Pricing should remain unchanged for unsupported models
                expect(model.info.inputPrice).toBe(baseModel.inputPrice);
                expect(model.info.outputPrice).toBe(baseModel.outputPrice);
            });
        });
        describe("service_tier parameter in API requests", () => {
            it("should include service_tier as top-level parameter for supported models", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "PRIORITY",
                });
                const messages = [
                    {
                        role: "user",
                        content: "Test message",
                    },
                ];
                const generator = handler.createMessage("", messages);
                await generator.next(); // Start the generator
                // Verify the command was created with service_tier at top level
                // Per AWS documentation, service_tier must be a top-level parameter, not inside additionalModelRequestFields
                // https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html
                expect(mockConverseStreamCommand).toHaveBeenCalled();
                const commandArg = mockConverseStreamCommand.mock.calls[0][0];
                // service_tier should be at the top level of the payload
                expect(commandArg[SERVICE_TIER_KEY]).toBe("PRIORITY");
                // service_tier should NOT be in additionalModelRequestFields
                if (commandArg.additionalModelRequestFields) {
                    expect(commandArg.additionalModelRequestFields[SERVICE_TIER_KEY]).toBeUndefined();
                }
            });
            it("should include service_tier FLEX as top-level parameter", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "FLEX",
                });
                const messages = [
                    {
                        role: "user",
                        content: "Test message",
                    },
                ];
                const generator = handler.createMessage("", messages);
                await generator.next(); // Start the generator
                expect(mockConverseStreamCommand).toHaveBeenCalled();
                const commandArg = mockConverseStreamCommand.mock.calls[0][0];
                // service_tier should be at the top level of the payload
                expect(commandArg[SERVICE_TIER_KEY]).toBe("FLEX");
                // service_tier should NOT be in additionalModelRequestFields
                if (commandArg.additionalModelRequestFields) {
                    expect(commandArg.additionalModelRequestFields[SERVICE_TIER_KEY]).toBeUndefined();
                }
            });
            it("should NOT include service_tier for unsupported models", async () => {
                const unsupportedModelId = "anthropic.claude-3-5-sonnet-20241022-v2:0";
                const handler = new AwsBedrockHandler({
                    apiModelId: unsupportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsBedrockServiceTier: "PRIORITY", // Try to apply PRIORITY tier
                });
                const messages = [
                    {
                        role: "user",
                        content: "Test message",
                    },
                ];
                const generator = handler.createMessage("", messages);
                await generator.next(); // Start the generator
                expect(mockConverseStreamCommand).toHaveBeenCalled();
                const commandArg = mockConverseStreamCommand.mock.calls[0][0];
                // Service tier should NOT be included for unsupported models (at top level or in additionalModelRequestFields)
                expect(commandArg[SERVICE_TIER_KEY]).toBeUndefined();
                if (commandArg.additionalModelRequestFields) {
                    expect(commandArg.additionalModelRequestFields[SERVICE_TIER_KEY]).toBeUndefined();
                }
            });
            it("should NOT include service_tier when not specified", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    // No awsBedrockServiceTier specified
                });
                const messages = [
                    {
                        role: "user",
                        content: "Test message",
                    },
                ];
                const generator = handler.createMessage("", messages);
                await generator.next(); // Start the generator
                expect(mockConverseStreamCommand).toHaveBeenCalled();
                const commandArg = mockConverseStreamCommand.mock.calls[0][0];
                // Service tier should NOT be included when not specified (at top level or in additionalModelRequestFields)
                expect(commandArg[SERVICE_TIER_KEY]).toBeUndefined();
                if (commandArg.additionalModelRequestFields) {
                    expect(commandArg.additionalModelRequestFields[SERVICE_TIER_KEY]).toBeUndefined();
                }
            });
        });
        describe("service tier with cross-region inference", () => {
            it("should apply service tier pricing with cross-region inference prefix", () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: supportedModelId,
                    awsAccessKey: "test",
                    awsSecretKey: "test",
                    awsRegion: "us-east-1",
                    awsUseCrossRegionInference: true,
                    awsBedrockServiceTier: "FLEX",
                });
                const model = handler.getModel();
                const baseModel = bedrockModels[supportedModelId];
                // Model ID should have cross-region prefix
                expect(model.id).toBe(`us.${supportedModelId}`);
                // FLEX tier pricing should still be applied
                expect(model.info.inputPrice).toBe(baseModel.inputPrice * 0.5);
                expect(model.info.outputPrice).toBe(baseModel.outputPrice * 0.5);
            });
        });
    });
    describe("error telemetry", () => {
        beforeEach(() => {
            mockCaptureException.mockClear();
        });
        it("should capture telemetry on createMessage error", async () => {
            // Create a handler with a fresh mock
            const errorHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            // Get the mock send from the new handler instance
            const clientInstance = vi.mocked(BedrockRuntimeClient).mock.results[vi.mocked(BedrockRuntimeClient).mock.results.length - 1]
                ?.value;
            const mockSendFn = clientInstance?.send;
            // Mock the send to throw an error
            mockSendFn.mockRejectedValueOnce(new Error("Bedrock API error"));
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const generator = errorHandler.createMessage("You are a helpful assistant", messages);
            // Consume the generator - it should throw
            await expect(async () => {
                for await (const _chunk of generator) {
                    // Should throw before or during iteration
                }
            }).rejects.toThrow();
            // Verify telemetry was captured
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Bedrock API error",
                provider: "Bedrock",
                modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                operation: "createMessage",
            }));
            // Verify it's an ApiProviderError
            const capturedError = mockCaptureException.mock.calls[0][0];
            expect(capturedError).toBeInstanceOf(ApiProviderError);
        });
        it("should capture telemetry on completePrompt error", async () => {
            // Create a handler with a fresh mock
            const errorHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            // Get the mock send from the new handler instance
            const clientInstance = vi.mocked(BedrockRuntimeClient).mock.results[vi.mocked(BedrockRuntimeClient).mock.results.length - 1]
                ?.value;
            const mockSendFn = clientInstance?.send;
            // Mock the send to throw an error for ConverseCommand
            mockSendFn.mockRejectedValueOnce(new Error("Bedrock completion error"));
            // Call completePrompt - it should throw
            await expect(errorHandler.completePrompt("Test prompt")).rejects.toThrow();
            // Verify telemetry was captured
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Bedrock completion error",
                provider: "Bedrock",
                modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                operation: "completePrompt",
            }));
            // Verify it's an ApiProviderError
            const capturedError = mockCaptureException.mock.calls[0][0];
            expect(capturedError).toBeInstanceOf(ApiProviderError);
        });
        it("should still throw the error after capturing telemetry", async () => {
            // Create a handler with a fresh mock
            const errorHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            // Get the mock send from the new handler instance
            const clientInstance = vi.mocked(BedrockRuntimeClient).mock.results[vi.mocked(BedrockRuntimeClient).mock.results.length - 1]
                ?.value;
            const mockSendFn = clientInstance?.send;
            // Mock the send to throw an error
            mockSendFn.mockRejectedValueOnce(new Error("Test error for throw verification"));
            const messages = [
                {
                    role: "user",
                    content: "Hello",
                },
            ];
            const generator = errorHandler.createMessage("You are a helpful assistant", messages);
            // Verify the error is still thrown after telemetry capture
            await expect(async () => {
                for await (const _chunk of generator) {
                    // Should throw
                }
            }).rejects.toThrow();
            // Telemetry should have been captured before the error was thrown
            expect(mockCaptureException).toHaveBeenCalled();
        });
    });
    describe("Ergo cache request contract", () => {
        const routes = [
            { apiModelId: "amazon.ergo-1.0", awsUseGlobalInference: true },
            { apiModelId: "amazon.ergo-1.0", awsUseCrossRegionInference: true },
            ...[
                "foundation-model/amazon.ergo-1.0",
                "inference-profile/us.amazon.ergo-1.0",
                "inference-profile/global.amazon.ergo-1.0",
                "application-inference-profile/example",
            ].map((resource) => ({
                apiModelId: "custom-arn",
                awsCustomArn: `arn:aws:bedrock:us-east-1:123456789012:${resource}`,
                awsCustomArnBaseModelId: "amazon.ergo-1.0",
                awsUseGlobalInference: true,
            })),
        ];
        const prompts = [
            { system: "Be helpful.", cacheable: false },
            // These prefixes have estimated token counts of 1023 and 1024.
            { system: "word ".repeat(783), cacheable: false },
            { system: "word ".repeat(783) + ".", cacheable: true },
            { system: "Follow these coding instructions. ".repeat(400), cacheable: true },
        ];
        const cases = routes.flatMap((route) => [undefined, true, false].flatMap((enabled) => prompts.map((prompt) => ({ route, enabled, ...prompt }))));
        it.each(cases)("keeps cache checkpoints in supported fields for %j", async ({ route, enabled, system, cacheable }) => {
            mockConverseStreamCommand.mockClear();
            const ergoHandler = new AwsBedrockHandler({
                ...route,
                awsRegion: "us-east-1",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsUsePromptCache: enabled,
            });
            const longMessage = "Review this source code carefully. ".repeat(400);
            await collectStream(ergoHandler.createMessage(system, [
                { role: "user", content: longMessage },
                { role: "assistant", content: "I will review the code." },
                { role: "user", content: longMessage },
            ]));
            expect(mockConverseStreamCommand).toHaveBeenCalledTimes(1);
            const payload = mockConverseStreamCommand.mock.calls[0][0];
            expect(payload.system).toEqual(enabled !== false && cacheable
                ? [{ text: system }, { cachePoint: { type: "default" } }]
                : [{ text: system }]);
            expect(payload.messages).toEqual([
                { role: "user", content: [{ text: longMessage }] },
                { role: "assistant", content: [{ text: "I will review the code." }] },
                { role: "user", content: [{ text: longMessage }] },
            ]);
            expect(ergoHandler.getModel().info).toMatchObject({
                minTokensPerCachePoint: 1024,
                maxCachePoints: 4,
                cachableFields: ["system", "tools"],
            });
        });
    });
    describe("prompt cache default behavior", () => {
        beforeEach(() => {
            mockConverseStreamCommand.mockReset();
        });
        // System prompt must exceed minTokensPerCachePoint (1024) for cache points to be placed
        const longSystemPrompt = "You are a helpful assistant. ".repeat(200);
        const messages = [{ role: "user", content: "Hello" }];
        it("should enable prompt caching by default when awsUsePromptCache is undefined", async () => {
            const defaultHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                // awsUsePromptCache is intentionally omitted (undefined)
            });
            const generator = defaultHandler.createMessage(longSystemPrompt, messages);
            await generator.next(); // Start the generator
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // System content should include a cachePoint entry since prompt caching defaults to ON
            const systemBlocks = commandArg.system;
            const hasCachePoint = systemBlocks?.some((block) => block.cachePoint !== undefined);
            expect(hasCachePoint).toBe(true);
        });
        it("should disable prompt caching when awsUsePromptCache is explicitly false", async () => {
            const disabledHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                awsUsePromptCache: false,
            });
            const generator = disabledHandler.createMessage(longSystemPrompt, messages);
            await generator.next(); // Start the generator
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // System content should NOT include cachePoint since caching is explicitly disabled
            const systemBlocks = commandArg.system;
            const hasCachePoint = systemBlocks?.some((block) => block.cachePoint !== undefined);
            expect(hasCachePoint).toBe(false);
        });
    });
    describe("Claude 4.7+ adaptive thinking (Opus 4.7 / Opus 4.8)", () => {
        beforeEach(() => {
            mockConverseStreamCommand.mockReset();
        });
        const messages = [{ role: "user", content: "Hello" }];
        it("should send adaptive thinking with effort xhigh for Claude Opus 4.7 when reasoning is enabled", async () => {
            const opus47Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-7",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            const generator = opus47Handler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Adaptive thinking — no budget_tokens, must use effort levels.
            expect(commandArg.additionalModelRequestFields?.thinking).toEqual({
                type: "adaptive",
                display: "summarized",
            });
            expect(commandArg.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
            // 4.7+ rejects sampling parameters: temperature must be omitted entirely.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should send adaptive thinking with effort xhigh for Claude Opus 4.8 when reasoning is enabled", async () => {
            const opus48Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-8",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            const generator = opus48Handler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // 4.8 inherits the 4.7 adaptive-thinking contract — no breaking API changes.
            expect(commandArg.additionalModelRequestFields?.thinking).toEqual({
                type: "adaptive",
                display: "summarized",
            });
            expect(commandArg.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
            // Sampling parameters are still rejected on 4.8 — temperature must be absent.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should send adaptive thinking with effort xhigh for Claude Sonnet 5 when reasoning is enabled", async () => {
            // End-to-end regression guard for the Sonnet 5 handler branch. The
            // isAdaptiveThinkingModel predicate is unit-covered, but a regression in
            // the createMessage adaptive-thinking branch for this specific model
            // wouldn't be caught without a request-level test (see review feedback).
            const sonnet5Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-5",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            const generator = sonnet5Handler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Sonnet 5 uses the same adaptive-thinking contract as Opus 4.7/4.8 —
            // budget_tokens causes a 400, so thinking.type is "adaptive" with effort.
            expect(commandArg.additionalModelRequestFields?.thinking).toEqual({
                type: "adaptive",
                display: "summarized",
            });
            expect(commandArg.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
            // Sonnet 5 rejects sampling parameters: temperature must be omitted entirely.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should send adaptive thinking with effort xhigh for Claude Sonnet 5.5", async () => {
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-sonnet-5-5",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            await handler.createMessage("System prompt", messages).next();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            expect(commandArg.additionalModelRequestFields).toEqual(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
                output_config: { effort: "xhigh" },
            }));
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should send adaptive thinking with effort xhigh for Claude Opus 5 when reasoning is enabled", async () => {
            // End-to-end regression guard for the Opus 5 handler branch. The
            // isAdaptiveThinkingModel predicate is unit-covered, but a regression in
            // the createMessage adaptive-thinking branch for this specific model
            // wouldn't be caught without a request-level test.
            const opus5Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-5",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            const generator = opus5Handler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Opus 5 uses the same adaptive-thinking contract as Opus 4.7/4.8 —
            // budget_tokens causes a 400, so thinking.type is "adaptive" with effort.
            expect(commandArg.additionalModelRequestFields?.thinking).toEqual({
                type: "adaptive",
                display: "summarized",
            });
            expect(commandArg.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
            // Opus 5 rejects sampling parameters: temperature must be omitted entirely.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should send adaptive thinking and omit temperature for Claude Haiku 5.5 when reasoning is enabled", async () => {
            // Haiku 5.5 shares the Sonnet 5 / Opus 5 adaptive-thinking contract:
            // budget_tokens causes a 400, so thinking.type must be "adaptive".
            // effort and display are handler-internal defaults, not part of this
            // scenario, so only the thinking type is pinned here.
            const haiku55Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-haiku-5-5",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            const generator = haiku55Handler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            expect(commandArg.additionalModelRequestFields).toEqual(expect.objectContaining({
                thinking: expect.objectContaining({ type: "adaptive" }),
            }));
            // Haiku 5.5 rejects sampling parameters: temperature must be omitted.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should omit thinking and temperature for Claude Opus 4.8 when reasoning is disabled", async () => {
            const provider = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-8",
                enableReasoningEffort: false,
            });
            await collectStream(provider.createMessage("System prompt", messages));
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            expect(commandArg.additionalModelRequestFields).not.toHaveProperty("thinking");
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it.each([
            "anthropic.claude-sonnet-5",
            "anthropic.claude-opus-5",
            "us.anthropic.claude-opus-5",
            "anthropic.claude-haiku-5-5",
            "us.anthropic.claude-haiku-5-5",
        ])("explicitly disables thinking for %s when reasoning is disabled", async (apiModelId) => {
            const provider = new AwsBedrockHandler({
                apiModelId,
                enableReasoningEffort: false,
                modelMaxTokens: 32_000,
            });
            await collectStream(provider.createMessage("System prompt", messages));
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            expect(commandArg.additionalModelRequestFields).toEqual(expect.objectContaining({ thinking: { type: "disabled" } }));
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it.each([
            "anthropic.claude-sonnet-5-5",
            "global.anthropic.claude-sonnet-5-5",
            "us.anthropic.claude-sonnet-5-5",
        ])("uses between_tools for %s when reasoning is off", async (apiModelId) => {
            const provider = new AwsBedrockHandler({ apiModelId, enableReasoningEffort: false });
            await collectStream(provider.createMessage("System prompt", messages));
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            expect(commandArg.additionalModelRequestFields).toEqual(expect.objectContaining({
                thinking: { type: "between_tools" },
                output_config: { effort: "high" },
            }));
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it.each([
            "anthropic.claude-fable-5",
            "anthropic.claude-fable-5-1",
            "anthropic.claude-opus-5-5",
            "global.anthropic.claude-opus-5-5",
        ])("omits thinking for adaptive-only %s when reasoning is disabled", async (apiModelId) => {
            // These models reject thinking.type "disabled" with a 400.
            const provider = new AwsBedrockHandler({
                apiModelId,
                enableReasoningEffort: false,
                modelMaxTokens: 32_000,
            });
            await collectStream(provider.createMessage("System prompt", messages));
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            expect(commandArg.additionalModelRequestFields ?? {}).not.toHaveProperty("thinking");
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("should still send temperature and budget_tokens thinking for older Claude Opus 4.6", async () => {
            // Regression guard: the adaptive-thinking branch must NOT activate for 4.6 or earlier.
            const opus46Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-6-v1",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            const generator = opus46Handler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // 4.6 still uses the budget_tokens-based thinking format.
            expect(commandArg.additionalModelRequestFields?.thinking?.type).toBe("enabled");
            expect(commandArg.additionalModelRequestFields?.thinking?.budget_tokens).toBeGreaterThan(0);
            // 4.6 still accepts temperature.
            expect(commandArg.inferenceConfig?.temperature).toBeDefined();
        });
        it("should detect adaptive-thinking models via cross-region inference prefix (us.anthropic.claude-opus-4-8)", async () => {
            // Regression guard: the heuristic uses parseBaseModelId, so cross-region prefixes
            // like `us.` / `eu.` / `global.` must still be detected as 4.8.
            const opus48GlobalHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-8",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                awsUseCrossRegionInference: true,
                enableReasoningEffort: true,
            });
            const generator = opus48GlobalHandler.createMessage("System prompt", messages);
            await generator.next();
            expect(mockConverseStreamCommand).toHaveBeenCalled();
            const commandArg = mockConverseStreamCommand.mock.calls[0][0];
            // Model ID should carry the cross-region prefix.
            expect(commandArg.modelId).toBe("us.anthropic.claude-opus-4-8");
            // Adaptive thinking must still apply despite the prefix.
            expect(commandArg.additionalModelRequestFields?.thinking).toEqual({
                type: "adaptive",
                display: "summarized",
            });
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("completePrompt should omit temperature for Claude Opus 4.8 (non-stream path)", async () => {
            // Regression guard for the non-stream path: completePrompt must guard
            // temperature the same way createMessage does, otherwise adaptive-thinking
            // models (4.7/4.8) return a 400 from Bedrock.
            const mockConverseCommand = vi.mocked(ConverseCommand);
            const opus48Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-8",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            await opus48Handler.completePrompt("Test prompt");
            expect(mockConverseCommand).toHaveBeenCalled();
            const commandArg = mockConverseCommand.mock.calls[0][0];
            // 4.8 must NOT receive temperature in the non-stream inferenceConfig.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("completePrompt should omit temperature for Claude Haiku 5.5 (non-stream path)", async () => {
            // Regression guard for the non-stream path: completePrompt must guard
            // temperature the same way createMessage does, otherwise adaptive-thinking
            // models like Haiku 5.5 return a 400 from Bedrock.
            const mockConverseCommand = vi.mocked(ConverseCommand);
            const haiku55Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-haiku-5-5",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            await haiku55Handler.completePrompt("Test prompt");
            expect(mockConverseCommand).toHaveBeenCalled();
            const commandArg = mockConverseCommand.mock.calls[0][0];
            // Haiku 5.5 must NOT receive temperature in the non-stream inferenceConfig.
            expect(commandArg.inferenceConfig?.temperature).toBeUndefined();
        });
        it("completePrompt should still send temperature for older Claude Opus 4.6 (non-stream path)", async () => {
            // 4.6 and earlier still accept sampling parameters, so completePrompt must
            // continue to send temperature for them.
            const mockConverseCommand = vi.mocked(ConverseCommand);
            const opus46Handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-6-v1",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
            });
            await opus46Handler.completePrompt("Test prompt");
            expect(mockConverseCommand).toHaveBeenCalled();
            const commandArg = mockConverseCommand.mock.calls[0][0];
            // 4.6 must still receive temperature.
            expect(commandArg.inferenceConfig?.temperature).toBeDefined();
        });
        describe("custom ARN base model", () => {
            const appProfileArn = "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abcd1234efgh";
            const createCustomArnHandler = (options = {}) => new AwsBedrockHandler({
                apiModelId: "custom-arn",
                awsCustomArn: appProfileArn,
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-west-2",
                ...options,
            });
            const sendFirstRequest = async (handler) => {
                await handler.createMessage("System prompt", messages).next();
                return mockConverseStreamCommand.mock.calls[0][0];
            };
            it("uses Opus 5.5 capabilities: native 1M context, adaptive thinking, no temperature", async () => {
                const handler = createCustomArnHandler({
                    awsCustomArnBaseModelId: "anthropic.claude-opus-5-5",
                    enableReasoningEffort: true,
                });
                expect(handler.getModel().info.contextWindow).toBe(1_000_000);
                expect(handler.getModel().info.maxTokens).toBe(bedrockModels["anthropic.claude-opus-5-5"].maxTokens);
                const input = await sendFirstRequest(handler);
                expect(input).toMatchObject({
                    modelId: appProfileArn,
                    additionalModelRequestFields: {
                        thinking: { type: "adaptive", display: "summarized" },
                        output_config: { effort: "xhigh" },
                    },
                });
                expect(input.additionalModelRequestFields).not.toMatchObject({
                    anthropic_beta: expect.arrayContaining(["context-1m-2025-08-07"]),
                });
                expect(input.inferenceConfig?.temperature).toBeUndefined();
            });
            it("sends the 1M context beta for an Opus 4.8 base model when enabled", async () => {
                const handler = createCustomArnHandler({
                    awsCustomArnBaseModelId: "anthropic.claude-opus-4-8",
                    awsBedrock1MContext: true,
                });
                expect(handler.getModel().info.contextWindow).toBe(1_000_000);
                const input = await sendFirstRequest(handler);
                expect(input).toMatchObject({
                    modelId: appProfileArn,
                    additionalModelRequestFields: {
                        anthropic_beta: expect.arrayContaining(["context-1m-2025-08-07"]),
                    },
                });
            });
            it("keeps budget thinking and temperature for a Sonnet 4.5 base model", async () => {
                const input = await sendFirstRequest(createCustomArnHandler({
                    awsCustomArnBaseModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
                    enableReasoningEffort: true,
                }));
                expect(input).toMatchObject({ additionalModelRequestFields: { thinking: { type: "enabled" } } });
                expect(input.inferenceConfig?.temperature).toBeDefined();
            });
            it("sends no Anthropic fields for a non-Anthropic base model", async () => {
                const handler = createCustomArnHandler({ awsCustomArnBaseModelId: "meta.llama3-3-70b-instruct-v1:0" });
                const llama = bedrockModels["meta.llama3-3-70b-instruct-v1:0"];
                expect(handler.getModel().info).toMatchObject({
                    contextWindow: llama.contextWindow,
                    maxTokens: llama.maxTokens,
                    inputPrice: llama.inputPrice,
                });
                const input = await sendFirstRequest(handler);
                expect(input.modelId).toBe(appProfileArn);
                expect(input.additionalModelRequestFields).toBeUndefined();
                expect(input.inferenceConfig?.temperature).toBeDefined();
            });
            it("uses the generic fallback with user limits when the model is not listed", () => {
                expect(createCustomArnHandler().getModel().info).toMatchObject({
                    contextWindow: BEDROCK_DEFAULT_CONTEXT,
                    maxTokens: BEDROCK_MAX_TOKENS,
                });
                expect(createCustomArnHandler({ awsModelContextWindow: 32_000, modelMaxTokens: 2048 }).getModel().info).toMatchObject({ contextWindow: 32_000, maxTokens: 2048 });
            });
            it("applies capabilities of a model named in an inference profile ARN", async () => {
                const input = await sendFirstRequest(createCustomArnHandler({
                    awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
                    awsRegion: "us-east-1",
                    awsBedrock1MContext: true,
                }));
                expect(input).toMatchObject({
                    additionalModelRequestFields: { anthropic_beta: expect.arrayContaining(["context-1m-2025-08-07"]) },
                });
                expect(input.inferenceConfig?.temperature).toBeUndefined();
            });
            it("completePrompt omits temperature for an adaptive base model (non-stream path)", async () => {
                const mockConverseCommand = vi.mocked(ConverseCommand);
                mockConverseCommand.mockClear();
                await createCustomArnHandler({ awsCustomArnBaseModelId: "anthropic.claude-opus-5-5" }).completePrompt("Test prompt");
                const input = mockConverseCommand.mock.calls[0][0];
                expect(input.modelId).toBe(appProfileArn);
                expect(input.inferenceConfig?.temperature).toBeUndefined();
            });
            it("ignores the base model for foundation-model ARNs, which already name the invoked model", () => {
                const handler = createCustomArnHandler({
                    awsCustomArn: "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsRegion: "us-east-1",
                    awsCustomArnBaseModelId: "anthropic.claude-opus-5-5",
                });
                expect(handler.getModel().id).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
            });
            it("uses the generic fallback for an explicit Other choice even when the ARN names a model", async () => {
                const profileArn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8";
                const handler = createCustomArnHandler({
                    awsCustomArn: profileArn,
                    awsRegion: "us-east-1",
                    awsCustomArnBaseModelId: BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL,
                    awsBedrock1MContext: true,
                });
                expect(handler.getModel().info).toMatchObject({
                    contextWindow: BEDROCK_DEFAULT_CONTEXT,
                    maxTokens: BEDROCK_MAX_TOKENS,
                });
                expect(handler.getModel().info.inputPrice).toBeUndefined();
                expect(handler.getModel().info.outputPrice).toBeUndefined();
                const input = await sendFirstRequest(handler);
                expect(input.modelId).toBe(profileArn);
                expect(input.additionalModelRequestFields).toBeUndefined();
                expect(input.inferenceConfig?.temperature).toBeDefined();
            });
            it("keeps the named model for a foundation-model ARN even with an explicit Other choice", () => {
                const handler = createCustomArnHandler({
                    awsCustomArn: "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsRegion: "us-east-1",
                    awsCustomArnBaseModelId: BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL,
                });
                expect(handler.getModel()).toMatchObject({
                    id: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    info: { contextWindow: bedrockModels["anthropic.claude-3-5-sonnet-20241022-v2:0"].contextWindow },
                });
            });
        });
        describe("isAdaptiveThinkingModel detection", () => {
            // Unit-cover the private guard directly (same pattern the suite uses for
            // parseBaseModelId). This exercises all four model
            // patterns — including the future-proof sonnet-4-7 / sonnet-4-8 branches
            // that have no registry entry yet — plus negative cases and prefix stripping.
            const handler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                awsAccessKey: "test",
                awsSecretKey: "test",
                awsRegion: "us-east-1",
            });
            const isAdaptiveThinkingModel = handler.isAdaptiveThinkingModel.bind(handler);
            it("returns true for all adaptive-thinking model patterns (opus/sonnet 4.7 and 4.8)", () => {
                expect(isAdaptiveThinkingModel("anthropic.claude-opus-4-7")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-opus-4-8")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-fable-5")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-sonnet-5")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-opus-5")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-opus-5-5")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-haiku-5-5")).toBe(true);
                // Future-proof Sonnet patterns — guarded even before a registry entry exists.
                expect(isAdaptiveThinkingModel("anthropic.claude-sonnet-4-7")).toBe(true);
                expect(isAdaptiveThinkingModel("anthropic.claude-sonnet-4-8")).toBe(true);
            });
            it("returns true when the id carries a cross-region or global prefix", () => {
                expect(isAdaptiveThinkingModel("us.anthropic.claude-opus-4-8")).toBe(true);
                expect(isAdaptiveThinkingModel("global.anthropic.claude-fable-5")).toBe(true);
                expect(isAdaptiveThinkingModel("global.anthropic.claude-sonnet-5")).toBe(true);
                expect(isAdaptiveThinkingModel("global.anthropic.claude-opus-5")).toBe(true);
                expect(isAdaptiveThinkingModel("global.anthropic.claude-opus-5-5")).toBe(true);
                expect(isAdaptiveThinkingModel("global.anthropic.claude-haiku-5-5")).toBe(true);
                expect(isAdaptiveThinkingModel("eu.anthropic.claude-sonnet-4-7")).toBe(true);
                expect(isAdaptiveThinkingModel("global.anthropic.claude-opus-4-8")).toBe(true);
            });
            it("returns false for older / non-adaptive models", () => {
                expect(isAdaptiveThinkingModel("anthropic.claude-opus-4-6-v1")).toBe(false);
                expect(isAdaptiveThinkingModel("anthropic.claude-opus-4-5-20251101-v1:0")).toBe(false);
                expect(isAdaptiveThinkingModel("anthropic.claude-sonnet-4-6")).toBe(false);
                expect(isAdaptiveThinkingModel("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe(false);
                expect(isAdaptiveThinkingModel("anthropic.claude-haiku-4-5-20251001-v1:0")).toBe(false);
                expect(isAdaptiveThinkingModel("amazon.nova-lite-v1:0")).toBe(false);
            });
        });
        describe("completePrompt and createMessage: abort signal and listener lifecycle", () => {
            it("should pass abort signal through to client.send", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                // Set up the mock on the handler's client instance directly
                const clientInstance = handler["client"];
                expect(clientInstance).toBeDefined();
                clientInstance.send = mockSend;
                const controller = new AbortController();
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "response" }] }, stopReason: null },
                });
                await handler.completePrompt("test prompt", { abortSignal: controller.signal });
                expect(mockSend).toHaveBeenCalledWith(expect.any(Object), { abortSignal: controller.signal });
            });
            it("should work without options (backward compatible)", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                expect(clientInstance).toBeDefined();
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "response" }] }, stopReason: null },
                });
                const result = await handler.completePrompt("test prompt");
                expect(result).toBe("response");
                expect(mockSend).toHaveBeenCalledWith(expect.any(Object), undefined);
            });
            it("completePrompt should pass timeoutMs through to client", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "response" }] }, stopReason: null },
                });
                await handler.completePrompt("test prompt", { timeoutMs: 5000 });
                expect(mockSend).toHaveBeenCalled();
                // Verify the second argument (sendOptions) contains an abortSignal derived from timeoutMs
                const sendOptions = mockSend.mock.calls[0][1];
                expect(sendOptions).toBeDefined();
                expect(sendOptions?.abortSignal).toBeDefined();
                // The signal must not be aborted yet (i.e. a real timeout signal was created,
                // not a no-op placeholder)
                expect(sendOptions?.abortSignal.aborted).toBe(false);
            });
            it("completePrompt should merge abortSignal and timeoutMs", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "response" }] }, stopReason: null },
                });
                const controller = new AbortController();
                await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
                expect(mockSend).toHaveBeenCalled();
                const sendOptions = mockSend.mock.calls[0][1];
                expect(sendOptions?.abortSignal).toBeDefined();
                // AbortSignal.any() returns a new composite object; if the merge were skipped and
                // the external signal returned directly, this assertion would fail
                expect(sendOptions?.abortSignal).not.toBe(controller.signal);
                // The merged signal propagates the external abort
                controller.abort();
                expect(sendOptions?.abortSignal.aborted).toBe(true);
            });
            it("should abort the merged signal mid-flight when the external abortSignal fires", async () => {
                // This test keeps client.send pending so it can verify that aborting the external
                // signal while the request is in flight propagates through the composite signal
                // and cancels the SDK call — a post-completion check cannot prove this.
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const controller = new AbortController();
                let internalSignalCaptured;
                const mockSend = vi
                    .fn()
                    .mockImplementation((_command, options) => {
                    internalSignalCaptured = options?.abortSignal;
                    return new Promise((_resolve, reject) => {
                        internalSignalCaptured?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
                    });
                });
                handler["client"].send = mockSend;
                // Pass timeoutMs so mergeAbortSignalAndTimeout creates a composite via AbortSignal.any()
                const sendPromise = handler.completePrompt("test prompt", {
                    abortSignal: controller.signal,
                    timeoutMs: 5000,
                });
                // Wait until client.send is in flight and the composite signal is captured
                await vi.waitFor(() => {
                    expect(internalSignalCaptured).toBeDefined();
                });
                // The composite is a distinct object — not the same reference as the external signal
                expect(internalSignalCaptured).not.toBe(controller.signal);
                expect(internalSignalCaptured?.aborted).toBe(false);
                // Abort mid-flight; the composite must propagate it immediately (synchronous)
                controller.abort();
                expect(internalSignalCaptured?.aborted).toBe(true);
                await expect(sendPromise).rejects.toMatchObject({ name: "AbortError" });
            });
            it("should abort immediately when signal is already aborted and timeoutMs > 0", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "response" }] }, stopReason: null },
                });
                const controller = new AbortController();
                controller.abort(); // Pre-abort the signal
                await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
                expect(mockSend).toHaveBeenCalled();
                const sendOptions = mockSend.mock.calls[0][1];
                expect(sendOptions?.abortSignal).toBeDefined();
                expect(sendOptions?.abortSignal.aborted).toBe(true);
                // AbortSignal.any() always returns a new composite; this distinguishes the merged
                // path from a mutation that returns the pre-aborted external signal directly
                expect(sendOptions?.abortSignal).not.toBe(controller.signal);
            });
            it("should return undefined sendOptions when timeoutMs is 0 and no signal", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "response" }] }, stopReason: null },
                });
                await handler.completePrompt("test prompt", { timeoutMs: 0 });
                expect(mockSend).toHaveBeenCalled();
                const sendOptions = mockSend.mock.calls[0][1];
                // When timeoutMs is 0 and no abortSignal, bedrock.ts returns undefined (no signal created)
                expect(sendOptions).toBeUndefined();
            });
            it("should return empty string when response content is empty", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [{ type: "text", text: "" }] }, stopReason: null },
                });
                const result = await handler.completePrompt("test prompt");
                expect(result).toBe("");
            });
            it("should return empty string when response text extraction throws after validation", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                let textAccessCount = 0;
                const contentBlock = {
                    type: "text",
                    get text() {
                        textAccessCount++;
                        if (textAccessCount >= 3) {
                            throw new Error("text getter failed");
                        }
                        return "response";
                    },
                };
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [contentBlock] }, stopReason: null },
                });
                const result = await handler.completePrompt("test prompt");
                expect(result).toBe("");
            });
            it("should return empty string when response content array is empty", async () => {
                const mockSend = vi.fn();
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const clientInstance = handler["client"];
                clientInstance.send = mockSend;
                mockSend.mockResolvedValueOnce({
                    output: { message: { content: [] }, stopReason: null },
                });
                const result = await handler.completePrompt("test prompt");
                expect(result).toBe("");
            });
            it("completePrompt should reject with AbortError when the signal is aborted while client.send is in flight", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const controller = new AbortController();
                let rejectSend;
                // mockSend hangs until the abort signal fires
                const mockSend = vi
                    .fn()
                    .mockImplementation((_command, options) => {
                    return new Promise((_resolve, reject) => {
                        rejectSend = reject;
                        options?.abortSignal?.addEventListener("abort", () => {
                            const abortError = new DOMException("The operation was aborted.", "AbortError");
                            reject(abortError);
                        }, { once: true });
                    });
                });
                handler["client"].send = mockSend;
                const sendPromise = handler.completePrompt("test prompt", { abortSignal: controller.signal });
                // Wait until send is in flight
                await vi.waitFor(() => {
                    expect(rejectSend).toBeDefined();
                });
                // Abort mid-flight; completePrompt must reject with AbortError.
                // Also assert the ABORT classification is applied: the error message must come
                // from the ABORT template ("Request was aborted"), not the GENERIC fallback.
                // This proves "ABORT" sits in errorTypeOrder before competing patterns.
                controller.abort();
                await expect(sendPromise).rejects.toMatchObject({
                    name: "AbortError",
                    message: expect.stringContaining("Request was aborted"),
                });
            });
            it("createMessage should reject with an AbortError when the external signal is already aborted", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                let sendAbortSignal;
                const mockSend = vi
                    .fn()
                    .mockImplementation(async (_command, options) => {
                    sendAbortSignal = options?.abortSignal;
                    if (options?.abortSignal?.aborted) {
                        const abortError = new Error("The operation was aborted");
                        abortError.name = "AbortError";
                        throw abortError;
                    }
                    return { stream: [] };
                });
                handler["client"].send = mockSend;
                const controller = new AbortController();
                controller.abort();
                const generator = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
                let thrown;
                try {
                    for await (const _chunk of generator) {
                        // error chunks are yielded before the rethrow
                    }
                }
                catch (error) {
                    thrown = error;
                }
                expect(mockSend).toHaveBeenCalledTimes(1);
                // The internal controller must have been aborted by the pre-aborted external signal
                expect(sendAbortSignal).toBeDefined();
                expect(sendAbortSignal?.aborted).toBe(true);
                expect(thrown).toMatchObject({ name: "AbortError" });
            });
            it("createMessage should abort the in-flight request when the external signal is aborted mid-stream", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                let internalSignal;
                const mockSend = vi
                    .fn()
                    .mockImplementation((_command, options) => {
                    internalSignal = options?.abortSignal;
                    return new Promise((_resolve, reject) => {
                        internalSignal?.addEventListener("abort", () => {
                            const abortError = new Error("The operation was aborted");
                            abortError.name = "AbortError";
                            reject(abortError);
                        }, { once: true });
                    });
                });
                handler["client"].send = mockSend;
                const controller = new AbortController();
                // Spy before createMessage so we capture the exact listener the production code registers
                const addSpy = vi.spyOn(controller.signal, "addEventListener");
                const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
                try {
                    const generator = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
                    const consumed = (async () => {
                        for await (const _chunk of generator) {
                            // ignore chunks
                        }
                    })();
                    // Wait until the request is in flight and the internal signal is captured
                    await vi.waitFor(() => {
                        expect(internalSignal).toBeDefined();
                    });
                    expect(internalSignal?.aborted).toBe(false);
                    // Abort the external signal mid-flight; the stream must reject with an AbortError
                    controller.abort();
                    await expect(consumed).rejects.toMatchObject({ name: "AbortError" });
                    // Verify the finally block removed the exact listener it registered (error path cleanup)
                    const registeredListener = addSpy.mock.calls.find(([type]) => type === "abort")?.[1];
                    expect(registeredListener).toBeDefined();
                    expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener);
                }
                finally {
                    addSpy.mockRestore();
                    removeSpy.mockRestore();
                }
            });
            it("createMessage should detach the external abort listener when the request completes", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                const streamChunks = [
                    JSON.stringify({ contentBlockDelta: { delta: { text: "hello" } } }),
                    JSON.stringify({ messageStop: {} }),
                ];
                let secondSendSignal;
                const mockSend = vi
                    .fn()
                    .mockResolvedValueOnce({ stream: streamChunks })
                    .mockImplementation(async (_command, options) => {
                    secondSendSignal = options?.abortSignal;
                    return { stream: streamChunks };
                });
                handler["client"].send = mockSend;
                // First request completes normally with its own external signal.
                // Spy on both add and remove so we can assert the exact same function
                // reference was registered and then detached — expect.any(Function) would
                // pass even if a different listener were removed, leaving the real one attached.
                const firstController = new AbortController();
                const firstAddSpy = vi.spyOn(firstController.signal, "addEventListener");
                const firstRemoveSpy = vi.spyOn(firstController.signal, "removeEventListener");
                const firstGenerator = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: firstController.signal }));
                const firstText = await (async () => {
                    let text = "";
                    for await (const chunk of firstGenerator) {
                        if (chunk.type === "text") {
                            text += chunk.text;
                        }
                    }
                    return text;
                })();
                expect(firstText).toBe("hello");
                // The bridge listener must be detached as soon as the request completes.
                // Extract the exact function reference that was registered so we can assert
                // the same reference (not just any function) was passed to removeEventListener.
                const abortAddCall = firstAddSpy.mock.calls.find(([type]) => type === "abort");
                const registeredAbortListener = abortAddCall?.[1];
                expect(registeredAbortListener).toBeDefined();
                expect(firstRemoveSpy).toHaveBeenCalledWith("abort", registeredAbortListener);
                // Second request starts with a DIFFERENT external signal
                const secondController = new AbortController();
                const secondGenerator = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: secondController.signal }));
                const secondText = await (async () => {
                    let text = "";
                    for await (const chunk of secondGenerator) {
                        if (chunk.type === "text") {
                            text += chunk.text;
                        }
                    }
                    return text;
                })();
                expect(secondText).toBe("hello");
                // Aborting the first (already completed) signal late must not cancel the second request
                firstController.abort();
                expect(secondSendSignal).toBeDefined();
                expect(secondSendSignal?.aborted).toBe(false);
                firstAddSpy.mockRestore();
                firstRemoveSpy.mockRestore();
            });
            it("createMessage should clear the request timeout when the generator is terminated early", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                // The stream yields one chunk and then hangs until released, so the
                // generator is suspended mid-stream when it is terminated early.
                let release;
                const pendingChunk = new Promise((resolve) => {
                    release = resolve;
                });
                const mockStream = async function* () {
                    yield JSON.stringify({ contentBlockDelta: { delta: { text: "hello" } } });
                    await pendingChunk;
                };
                const mockSend = vi.fn().mockImplementation(() => Promise.resolve({ stream: mockStream() }));
                handler["client"].send = mockSend;
                const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
                const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
                const generator = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata());
                // Consume the first chunk; the generator is now suspended mid-stream
                const firstResult = await generator.next();
                expect(firstResult.done).toBe(false);
                expect(firstResult.value).toEqual({ type: "text", text: "hello" });
                // Terminate the generator early (before the stream completes)
                const returnPromise = generator.return(undefined);
                release?.();
                await returnPromise;
                // The 10-minute request timer scheduled by createMessage must have been cleared
                const timerIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 10 * 60 * 1000);
                expect(timerIndex).toBeGreaterThanOrEqual(0);
                const timeoutHandle = setTimeoutSpy.mock.results[timerIndex]?.value;
                expect(timeoutHandle).toBeDefined();
                expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutHandle);
                // Belt and braces: make sure no real 10-minute timer survives the test
                setTimeoutSpy.mockRestore();
                clearTimeoutSpy.mockRestore();
                clearTimeout(timeoutHandle);
            });
            it("createMessage should abort the in-flight request when the 10 minute request timeout fires", async () => {
                const handler = new AwsBedrockHandler({
                    apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
                    awsAccessKey: "test-access-key",
                    awsSecretKey: "test-secret-key",
                    awsRegion: "us-east-1",
                });
                let internalSignal;
                const mockSend = vi
                    .fn()
                    .mockImplementation((_command, options) => {
                    internalSignal = options?.abortSignal;
                    return new Promise((_resolve, reject) => {
                        internalSignal?.addEventListener("abort", () => {
                            const abortError = new Error("The operation was aborted");
                            abortError.name = "AbortError";
                            reject(abortError);
                        }, { once: true });
                    });
                });
                handler["client"].send = mockSend;
                // Capture the 10-minute request timer scheduled by createMessage
                const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
                const generator = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata());
                const consumed = (async () => {
                    for await (const _chunk of generator) {
                        // ignore chunks
                    }
                })();
                // Wait until the request is in flight and the 10-minute timer is scheduled
                let timeoutHandle;
                let timeoutCallback;
                await vi.waitFor(() => {
                    const timerIndex = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 10 * 60 * 1000);
                    expect(timerIndex).toBeGreaterThanOrEqual(0);
                    expect(internalSignal).toBeDefined();
                    timeoutHandle = setTimeoutSpy.mock.results[timerIndex]?.value;
                    timeoutCallback = setTimeoutSpy.mock.calls[timerIndex]?.[0];
                });
                expect(internalSignal?.aborted).toBe(false);
                // Fire the 10-minute request timeout: it must abort the request-local
                // controller, which cancels the in-flight request with an AbortError.
                timeoutCallback?.();
                await expect(consumed).rejects.toMatchObject({ name: "AbortError" });
                // Belt and braces: make sure no real 10-minute timer survives the test
                setTimeoutSpy.mockRestore();
                clearTimeout(timeoutHandle);
            });
        });
        it("adapts Bedrock output_config.effort and budget_tokens when metadata.reasoningEffort is set", async () => {
            mockConverseStreamCommand.mockClear();
            const adaptiveHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-opus-4-7",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            await adaptiveHandler
                .createMessage("System prompt", messages, makeCreateMessageMetadata({ reasoningEffort: "low" }))
                .next();
            expect(mockConverseStreamCommand.mock.calls[0][0].additionalModelRequestFields).toEqual(expect.objectContaining({
                output_config: { effort: "low" },
            }));
            mockConverseStreamCommand.mockClear();
            const budgetHandler = new AwsBedrockHandler({
                apiModelId: "anthropic.claude-3-7-sonnet-20250219-v1:0",
                awsAccessKey: "test-access-key",
                awsSecretKey: "test-secret-key",
                awsRegion: "us-east-1",
                enableReasoningEffort: true,
            });
            await budgetHandler
                .createMessage("System prompt", messages, makeCreateMessageMetadata({ reasoningEffort: "low" }))
                .next();
            expect(mockConverseStreamCommand.mock.calls[0][0].additionalModelRequestFields).toEqual(expect.objectContaining({
                thinking: {
                    type: "enabled",
                    budget_tokens: 2048,
                },
            }));
        });
    });
});
//# sourceMappingURL=bedrock.spec.js.map