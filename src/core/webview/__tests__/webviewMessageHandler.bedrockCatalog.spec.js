// npx vitest core/webview/__tests__/webviewMessageHandler.bedrockCatalog.spec.ts
import { BedrockModelsMessageType } from "@roo-code/types";
import { webviewMessageHandler } from "../webviewMessageHandler";
const { getBedrockCatalog } = vi.hoisted(() => ({ getBedrockCatalog: vi.fn() }));
vi.mock("../../../api/providers/fetchers/bedrock", () => ({ getBedrockCatalog }));
vi.mock("../../../api/providers/fetchers/modelCache");
describe("webviewMessageHandler - requestBedrockModels", () => {
    // The handler uses only these members for this message.
    const postMessageToWebview = vi.fn();
    const log = vi.fn();
    const setValue = vi.fn();
    const provider = { postMessageToWebview, log, contextProxy: { setValue } };
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("discovers models with unsaved settings and does not persist the credentials", async () => {
        const apiConfiguration = { awsRegion: "eu-west-3", awsAccessKey: "draft-key", awsSecretKey: "draft-secret" };
        const bedrockModels = [{ arn: "profile", name: "EU model", kind: "geographic" }];
        getBedrockCatalog.mockResolvedValue(bedrockModels);
        await webviewMessageHandler(provider, {
            type: BedrockModelsMessageType.requestBedrockModels,
            requestId: "draft",
            apiConfiguration,
        });
        expect(getBedrockCatalog).toHaveBeenCalledWith(apiConfiguration);
        expect(setValue).not.toHaveBeenCalled();
        expect(postMessageToWebview).toHaveBeenCalledWith({
            type: BedrockModelsMessageType.bedrockModels,
            requestId: "draft",
            bedrockModels,
        });
    });
    it("ignores a request without a requestId because no listener can accept the reply", async () => {
        await webviewMessageHandler(provider, { type: BedrockModelsMessageType.requestBedrockModels });
        expect(getBedrockCatalog).not.toHaveBeenCalled();
        expect(postMessageToWebview).not.toHaveBeenCalled();
    });
    it.each([
        [
            "an AWS error",
            Object.assign(new Error("User is not authorized to perform: bedrock:ListInferenceProfiles"), {
                name: "AccessDeniedException",
            }),
            "AccessDeniedException: User is not authorized to perform: bedrock:ListInferenceProfiles",
        ],
        ["a value that is not an Error", "throttled", "throttled"],
    ])("logs %s and sends a generic failure to the webview", async (_name, error, logged) => {
        getBedrockCatalog.mockRejectedValue(error);
        await webviewMessageHandler(provider, {
            type: BedrockModelsMessageType.requestBedrockModels,
            requestId: "failed",
        });
        expect(log).toHaveBeenCalledWith(`Bedrock catalog discovery failed: ${logged}`);
        expect(postMessageToWebview).toHaveBeenCalledWith({
            type: BedrockModelsMessageType.bedrockModels,
            requestId: "failed",
            error: "Bedrock catalog discovery failed",
        });
        expect(JSON.stringify(postMessageToWebview.mock.calls)).not.toContain("authorized");
    });
});
//# sourceMappingURL=webviewMessageHandler.bedrockCatalog.spec.js.map