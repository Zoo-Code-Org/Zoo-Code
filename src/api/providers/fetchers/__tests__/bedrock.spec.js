import { BedrockClient, ListFoundationModelsCommand } from "@aws-sdk/client-bedrock";
import { fromIni } from "@aws-sdk/credential-providers";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { HttpsProxyAgent } from "https-proxy-agent";
import { HttpProxyAgent } from "http-proxy-agent";
import { getBedrockCatalog } from "../bedrock";
const { send, destroy, pages, proxyUrl } = vi.hoisted(() => ({
    send: vi.fn(),
    destroy: vi.fn(),
    pages: vi.fn(),
    proxyUrl: vi.fn(),
}));
vi.mock("@aws-sdk/client-bedrock", () => ({
    BedrockClient: vi.fn().mockImplementation(function () {
        return { send, destroy };
    }),
    ListFoundationModelsCommand: vi.fn(),
    paginateListInferenceProfiles: (...args) => pages(...args),
}));
vi.mock("@aws-sdk/credential-providers", () => ({ fromIni: vi.fn(() => "profile-provider") }));
vi.mock("../../../../utils/networkProxy", () => ({ getSystemProxyUrl: () => proxyUrl() }));
vi.mock("@smithy/node-http-handler", () => ({ NodeHttpHandler: vi.fn() }));
const foundationArn = (modelId) => `arn:aws:bedrock:eu-west-1::foundation-model/${modelId}`;
const textModel = (modelId, inferenceTypesSupported = ["ON_DEMAND"]) => ({
    modelId,
    modelArn: foundationArn(modelId),
    modelName: modelId,
    outputModalities: ["TEXT"],
    responseStreamingSupported: true,
    inferenceTypesSupported,
});
const profile = (arn, inferenceProfileId, modelIds, extra = {}) => ({
    inferenceProfileArn: arn,
    inferenceProfileId,
    inferenceProfileName: arn,
    status: "ACTIVE",
    type: "SYSTEM_DEFINED",
    models: modelIds.map((modelId) => ({ modelArn: foundationArn(modelId) })),
    ...extra,
});
const mockProfiles = (...summaries) => pages.mockImplementation(async function* () {
    for (const inferenceProfileSummaries of summaries)
        yield { inferenceProfileSummaries };
});
beforeEach(() => {
    vi.clearAllMocks();
    proxyUrl.mockReturnValue(undefined);
    send.mockResolvedValue({});
    mockProfiles();
});
it.each([
    ["without a system proxy", undefined],
    ["through the system proxy", "http://proxy.example:8080"],
])("sends catalog requests %s", async (_name, proxy) => {
    proxyUrl.mockReturnValue(proxy);
    await getBedrockCatalog({ awsRegion: "eu-west-3" });
    if (proxy) {
        expect(NodeHttpHandler).toHaveBeenCalledWith({
            httpAgent: expect.any(HttpProxyAgent),
            httpsAgent: expect.any(HttpsProxyAgent),
            requestTimeout: 0,
        });
    }
    else {
        expect(NodeHttpHandler).not.toHaveBeenCalled();
    }
    expect(BedrockClient).toHaveBeenCalledWith(expect.objectContaining({ requestHandler: proxy ? vi.mocked(NodeHttpHandler).mock.instances[0] : undefined }));
});
it("lists streaming text models and the profiles that route to them, from every profile page", async () => {
    send.mockResolvedValue({
        modelSummaries: [textModel("text-model"), { ...textModel("no-stream"), responseStreamingSupported: false }],
    });
    mockProfiles([profile("geo", "eu.text-model", ["text-model"])], [
        profile("world", "global.text-model", ["text-model"]),
        profile("app", "application", ["text-model"], { type: "APPLICATION" }),
        profile("inactive", "eu.text-model", ["text-model"], { status: "CREATING" }),
    ]);
    const result = await getBedrockCatalog({
        awsRegion: "eu-west-3",
        awsAccessKey: "key",
        awsSecretKey: "secret",
        awsSessionToken: "session",
    });
    expect(BedrockClient).toHaveBeenCalledWith(expect.objectContaining({
        region: "eu-west-3",
        credentials: { accessKeyId: "key", secretAccessKey: "secret", sessionToken: "session" },
    }));
    expect(ListFoundationModelsCommand).toHaveBeenCalledWith({});
    expect(result).toEqual([
        { arn: "app", name: "app", kind: "application", regions: ["eu-west-1"] },
        { arn: "geo", name: "geo", kind: "geographic", regions: ["eu-west-1"] },
        { arn: foundationArn("text-model"), name: "text-model", kind: "regional" },
        { arn: "world", name: "world", kind: "global" },
    ]);
    expect(destroy).toHaveBeenCalledOnce();
});
it("keeps profiles for unlisted models and skips profiles for known unusable models", async () => {
    send.mockResolvedValue({
        modelSummaries: [
            textModel("profile-only", ["INFERENCE_PROFILE"]),
            { ...textModel("legacy"), modelLifecycle: { status: "LEGACY" } },
            { ...textModel("cohere.embed-v4"), outputModalities: ["EMBEDDING"] },
            { ...textModel("no-stream"), responseStreamingSupported: undefined },
        ],
    });
    mockProfiles([
        profile("text", "eu.profile-only", ["profile-only"]),
        profile("unlisted", "eu.unlisted", ["not-listed-here"]),
        profile("embedding", "eu.embed", ["cohere.embed-v4"]),
        profile("legacy", "eu.legacy", ["legacy"]),
        profile("no-stream", "eu.no-stream", ["no-stream"]),
        profile("mixed", "eu.mixed", ["profile-only", "cohere.embed-v4"]),
        profile("empty", "eu.empty", []),
        { ...profile("no-arn", "eu.profile-only", ["profile-only"]), inferenceProfileArn: undefined },
    ]);
    await expect(getBedrockCatalog({ awsRegion: "eu-west-3" })).resolves.toEqual([
        { arn: "text", name: "text", kind: "geographic", regions: ["eu-west-1"] },
        { arn: "unlisted", name: "unlisted", kind: "geographic", regions: ["eu-west-1"] },
    ]);
});
it("lists each destination region of a profile once, and treats a profile with a global model as worldwide", async () => {
    // AWS says that the name prefix alone does not show where a profile sends requests.
    const models = ["eu-west-3", "eu-central-1", "eu-west-3", "eu-north-1"].map((region) => ({
        modelArn: `arn:aws:bedrock:${region}::foundation-model/text-model`,
    }));
    // A global model ARN has no region, so the profile can process requests worldwide.
    const withGlobalModel = [...models, { modelArn: "arn:aws:bedrock:::foundation-model/text-model" }];
    mockProfiles([
        profile("geo", "eu.text-model", [], { models }),
        profile("app", "abcd1234", [], { models, type: "APPLICATION" }),
        profile("world", "global.text-model", [], { models }),
        profile("app-copy-of-global", "efgh5678", [], { models: withGlobalModel, type: "APPLICATION" }),
        profile("geo-with-global-model", "eu.text-model", [], { models: withGlobalModel }),
    ]);
    const regions = ["eu-central-1", "eu-north-1", "eu-west-3"];
    await expect(getBedrockCatalog({ awsRegion: "eu-west-3" })).resolves.toEqual([
        { arn: "app", name: "app", kind: "application", regions },
        { arn: "app-copy-of-global", name: "app-copy-of-global", kind: "global" },
        { arn: "geo", name: "geo", kind: "geographic", regions },
        { arn: "geo-with-global-model", name: "geo-with-global-model", kind: "global" },
        { arn: "world", name: "world", kind: "global" },
    ]);
});
it("uses ID and ARN fallbacks for display names", async () => {
    send.mockResolvedValue({
        modelSummaries: [
            { ...textModel("b-id"), modelName: undefined },
            { ...textModel("c-id"), modelName: undefined, modelId: undefined },
            { ...textModel("missing-arn"), modelArn: undefined },
        ],
    });
    mockProfiles([
        { ...profile("a-arn", "global.b-id", ["b-id"]), inferenceProfileName: undefined },
        { ...profile("d-arn", "eu.b-id", ["b-id"]), inferenceProfileName: undefined, inferenceProfileId: undefined },
    ]);
    await expect(getBedrockCatalog({ awsRegion: "eu-west-3" })).resolves.toEqual([
        { arn: foundationArn("c-id"), name: foundationArn("c-id"), kind: "regional" },
        { arn: foundationArn("b-id"), name: "b-id", kind: "regional" },
        { arn: "d-arn", name: "d-arn", kind: "geographic", regions: ["eu-west-1"] },
        { arn: "a-arn", name: "global.b-id", kind: "global" },
    ]);
    expect(BedrockClient).toHaveBeenCalledWith(expect.objectContaining({ credentials: undefined }));
});
it("uses a profile and releases the client on permission failure without fabricating availability", async () => {
    send.mockRejectedValue(new Error("AccessDenied"));
    await expect(getBedrockCatalog({
        awsRegion: "us-east-1",
        awsUseProfile: true,
        awsProfile: "work",
        awsAccessKey: "retained-key",
        awsSecretKey: "retained-secret",
    })).rejects.toThrow("AccessDenied");
    expect(fromIni).toHaveBeenCalledWith({ profile: "work", ignoreCache: true });
    expect(BedrockClient).toHaveBeenCalledWith(expect.objectContaining({ credentials: "profile-provider" }));
    expect(destroy).toHaveBeenCalledOnce();
});
it.each([
    ["an incomplete profile (undefined)", { awsUseProfile: true, awsProfile: undefined }, "Select an AWS profile"],
    ["an incomplete profile (empty)", { awsUseProfile: true, awsProfile: "  " }, "Select an AWS profile"],
    ["a Bedrock API key", { awsUseApiKey: true }, "IAM credentials"],
    ["a missing region", { awsRegion: undefined }, "Select an AWS region"],
])("rejects %s before creating a client", async (_name, options, message) => {
    await expect(getBedrockCatalog({
        awsRegion: "eu-west-3",
        awsAccessKey: "retained-key",
        awsSecretKey: "retained-secret",
        ...options,
    })).rejects.toThrow(message);
    expect(BedrockClient).not.toHaveBeenCalled();
});
it("accepts empty AWS responses without inventing models", async () => {
    mockProfiles([]);
    await expect(getBedrockCatalog({ awsRegion: "eu-west-3" })).resolves.toEqual([]);
    expect(destroy).toHaveBeenCalledOnce();
});
it("releases the client if a later profile page fails instead of returning partial availability", async () => {
    pages.mockImplementation(async function* () {
        yield { inferenceProfileSummaries: [] };
        throw new Error("Pagination denied");
    });
    await expect(getBedrockCatalog({ awsRegion: "eu-west-3" })).rejects.toThrow("Pagination denied");
    expect(destroy).toHaveBeenCalledOnce();
});
it.each([
    ["foundations", "a foundation request", true],
    ["profiles", "a profile page", true],
    // Credential resolution runs before the request and does not see the request signal.
    ["foundations", "a credential wait", false],
])("stops %s discovery during %s after 30 seconds and releases the client", async (operation, _wait, cancellable) => {
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const pending = vi.fn((signal) => new Promise((_resolve, reject) => {
        if (cancellable)
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    send.mockImplementation((_command, { abortSignal }) => operation === "foundations" ? pending(abortSignal) : Promise.resolve({}));
    pages.mockImplementation(async function* (_config, _input, { abortSignal }) {
        yield {};
        await pending(abortSignal);
    });
    try {
        const rejected = expect(getBedrockCatalog({ awsRegion: "eu-west-3" })).rejects.toThrow("timed out");
        await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
        expect(destroy).not.toHaveBeenCalled();
        timeout.abort(new Error("timed out"));
        await rejected;
        expect(timeoutSpy).toHaveBeenCalledWith(30_000);
        expect(pending.mock.calls[0][0]).toBe(timeout.signal);
        expect(destroy).toHaveBeenCalledOnce();
    }
    finally {
        timeoutSpy.mockRestore();
    }
});
//# sourceMappingURL=bedrock.spec.js.map