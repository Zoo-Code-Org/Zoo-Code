// npx vitest run src/api/providers/__tests__/bedrock-inference-profiles.spec.ts
import { AWS_INFERENCE_PROFILE_MAPPING, getBedrockInferenceRegionPrefix } from "@roo-code/types";
import { AwsBedrockHandler } from "../bedrock";
// Mock AWS SDK
vitest.mock("@aws-sdk/client-bedrock-runtime", () => {
    return {
        BedrockRuntimeClient: vitest.fn().mockImplementation(function () {
            return {
                send: vitest.fn(),
                config: { region: "us-east-1" },
            };
        }),
        ConverseCommand: vitest.fn(),
        ConverseStreamCommand: vitest.fn(),
    };
});
describe("Amazon Bedrock Inference Profiles", () => {
    // Helper function to create a handler with specific options
    const createHandler = (options = {}) => {
        const defaultOptions = {
            apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            awsRegion: "us-east-1",
            ...options,
        };
        return new AwsBedrockHandler(defaultOptions);
    };
    describe("AWS_INFERENCE_PROFILE_MAPPING constant", () => {
        it("should contain all expected region mappings", () => {
            expect(AWS_INFERENCE_PROFILE_MAPPING).toEqual([
                ["ap-southeast-2", "au."],
                ["ap-southeast-4", "au."],
                ["ap-northeast-", "jp."],
                ["us-gov-", "us-gov."],
                ["us-", "us."],
                ["eu-", "eu."],
                ["ap-", "apac."],
                ["ca-", "ca."],
                ["sa-", "sa."],
            ]);
        });
        it("should be ordered by pattern length (descending)", () => {
            const lengths = AWS_INFERENCE_PROFILE_MAPPING.map(([pattern]) => pattern.length);
            const sortedLengths = [...lengths].sort((a, b) => b - a);
            expect(lengths).toEqual(sortedLengths);
        });
        it("should have valid inference profile prefixes", () => {
            AWS_INFERENCE_PROFILE_MAPPING.forEach(([regionPattern, inferenceProfile]) => {
                expect(regionPattern).toMatch(/^[a-z0-9-]+$/);
                expect(inferenceProfile).toMatch(/^[a-z-]+\.$/);
            });
        });
    });
    describe("getBedrockInferenceRegionPrefix", () => {
        it.each([
            ["us-gov-east-1", "us-gov."],
            ["us-gov-west-1", "us-gov."],
            ["us-east-1", "us."],
            ["us-west-1", "us."],
            ["us-west-2", "us."],
            ["eu-west-1", "eu."],
            ["eu-central-1", "eu."],
            ["eu-north-1", "eu."],
            ["eu-south-1", "eu."],
            ["ap-southeast-2", "au."],
            ["ap-southeast-4", "au."],
            ["ap-northeast-1", "jp."],
            ["ap-northeast-3", "jp."],
            ["ap-southeast-1", "apac."],
            ["ap-south-1", "apac."],
            ["ap-east-1", "apac."],
            ["ca-central-1", "ca."],
            ["ca-west-1", "ca."],
            ["sa-east-1", "sa."],
            ["af-south-1", undefined],
            ["me-south-1", undefined],
            ["cn-north-1", undefined],
            ["invalid-region", undefined],
        ])("maps %s to %s", (region, prefix) => {
            expect(getBedrockInferenceRegionPrefix(region)).toBe(prefix);
        });
    });
    describe("Cross-region inference integration", () => {
        it("should apply us-gov. prefix for US GovCloud regions", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "us-gov-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("us-gov.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should apply us. prefix for US commercial regions", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "us-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("us.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should apply eu. prefix for European regions", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "eu-west-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("eu.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should apply apac. prefix for Asia Pacific regions", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "ap-southeast-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("apac.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should apply ca. prefix for Canada regions", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "ca-central-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("ca.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should apply sa. prefix for South America regions", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "sa-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("sa.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should not apply prefix when cross-region inference is disabled", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: false,
                awsRegion: "us-gov-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            expect(model.id).toBe("anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should handle unsupported regions gracefully", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "af-south-1", // Unsupported region
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const model = handler.getModel();
            // Should remain unchanged when no prefix is found
            expect(model.id).toBe("anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should work with different model IDs", () => {
            const testModels = [
                "anthropic.claude-3-haiku-20240307-v1:0",
                "anthropic.claude-3-opus-20240229-v1:0",
                "amazon.nova-pro-v1:0",
                "meta.llama3-1-70b-instruct-v1:0",
            ];
            testModels.forEach((modelId) => {
                const handler = createHandler({
                    awsUseCrossRegionInference: true,
                    awsRegion: "eu-west-1",
                    apiModelId: modelId,
                });
                const model = handler.getModel();
                expect(model.id).toBe(`eu.${modelId}`);
            });
        });
        it("should prioritize us-gov- over us- in cross-region inference", () => {
            // Test that us-gov-east-1 gets us-gov. prefix, not us.
            const govHandler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "us-gov-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const govModel = govHandler.getModel();
            expect(govModel.id).toBe("us-gov.anthropic.claude-3-sonnet-20240229-v1:0");
            // Test that regular us-east-1 still gets us. prefix
            const usHandler = createHandler({
                awsUseCrossRegionInference: true,
                awsRegion: "us-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
            });
            const usModel = usHandler.getModel();
            expect(usModel.id).toBe("us.anthropic.claude-3-sonnet-20240229-v1:0");
        });
        it("should prioritize global inference over cross-region inference when both are enabled", () => {
            // When both global inference and cross-region inference are enabled,
            // global inference should take precedence
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsUseGlobalInference: true,
                awsRegion: "us-east-1",
                apiModelId: "anthropic.claude-sonnet-4-20250514-v1:0", // Model that supports global inference
            });
            const model = handler.getModel();
            // Should use global. prefix, not us. prefix
            expect(model.id).toBe("global.anthropic.claude-sonnet-4-20250514-v1:0");
        });
        it("should fall back to cross-region inference when global inference is disabled", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsUseGlobalInference: false,
                awsRegion: "us-east-1",
                apiModelId: "anthropic.claude-sonnet-4-20250514-v1:0",
            });
            const model = handler.getModel();
            // Should use cross-region prefix since global is disabled
            expect(model.id).toBe("us.anthropic.claude-sonnet-4-20250514-v1:0");
        });
        it("should not apply global inference prefix to unsupported models even when enabled", () => {
            const handler = createHandler({
                awsUseCrossRegionInference: true,
                awsUseGlobalInference: true,
                awsRegion: "us-east-1",
                apiModelId: "anthropic.claude-3-sonnet-20240229-v1:0", // Model that does NOT support global inference
            });
            const model = handler.getModel();
            // Should fall back to cross-region prefix since model doesn't support global inference
            expect(model.id).toBe("us.anthropic.claude-3-sonnet-20240229-v1:0");
        });
    });
});
//# sourceMappingURL=bedrock-inference-profiles.spec.js.map