import { BedrockClient, ListFoundationModelsCommand, paginateListInferenceProfiles } from "@aws-sdk/client-bedrock";
import { getBedrockCredentials, getBedrockProxyRequestHandler } from "../utils/bedrock-client";
const modelIdOf = (modelArn) => modelArn?.split(":foundation-model/")[1];
const regionOf = (modelArn) => modelArn?.split(":")[3];
/** Query the regional control plane, not a custom inference/runtime endpoint. */
export async function getBedrockCatalog(options) {
    if (!options.awsRegion)
        throw new Error("Select an AWS region before refreshing the catalog.");
    if (options.awsUseApiKey)
        throw new Error("Catalog discovery requires AWS IAM credentials or an AWS profile, not a Bedrock API key.");
    if (options.awsUseProfile && !options.awsProfile?.trim())
        throw new Error("Select an AWS profile before refreshing the catalog.");
    const client = new BedrockClient({
        region: options.awsRegion,
        maxAttempts: 2,
        credentials: getBedrockCredentials(options),
        requestHandler: getBedrockProxyRequestHandler(),
    });
    const abortSignal = AbortSignal.timeout(30_000);
    // The signal also ends a wait on credentials (for example a hung credential_process), which the SDK does not cancel.
    const timedOut = new Promise((_resolve, reject) => abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true }));
    try {
        return await Promise.race([listCatalog(client, abortSignal), timedOut]);
    }
    finally {
        client.destroy();
    }
}
async function listCatalog(client, abortSignal) {
    const { modelSummaries = [] } = await client.send(new ListFoundationModelsCommand({}), { abortSignal });
    const isUsable = (model) => !!model.outputModalities?.includes("TEXT") &&
        !!model.responseStreamingSupported &&
        model.modelLifecycle?.status !== "LEGACY";
    // Profiles for a model AWS does not list here stay visible; only known unusable models hide a profile.
    const unusableModelIds = new Set(modelSummaries.flatMap((model) => (model.modelId && !isUsable(model) ? [model.modelId] : [])));
    const result = modelSummaries.flatMap((model) => isUsable(model) && model.modelArn && model.inferenceTypesSupported?.includes("ON_DEMAND")
        ? [{ arn: model.modelArn, name: model.modelName ?? model.modelId ?? model.modelArn, kind: "regional" }]
        : []);
    for await (const page of paginateListInferenceProfiles({ client }, {}, { abortSignal })) {
        for (const profile of page.inferenceProfileSummaries ?? []) {
            // Profiles also exist for embedding and video models.
            const models = profile.models ?? [];
            if (!profile.inferenceProfileArn ||
                profile.status !== "ACTIVE" ||
                !models.length ||
                models.some(({ modelArn }) => unusableModelIds.has(modelIdOf(modelArn) ?? "")))
                continue;
            // AWS advises to check the destination regions, because the name prefix alone does not prove where requests go.
            const regions = models.flatMap(({ modelArn }) => regionOf(modelArn) || []);
            // A global model ARN has no region, so a profile with one, for example a copy of a global profile, can process requests worldwide.
            const worldwide = profile.inferenceProfileId?.startsWith("global.") || regions.length < models.length;
            const kind = worldwide ? "global" : profile.type === "APPLICATION" ? "application" : "geographic";
            result.push({
                arn: profile.inferenceProfileArn,
                name: profile.inferenceProfileName ?? profile.inferenceProfileId ?? profile.inferenceProfileArn,
                kind,
                ...(!worldwide && { regions: [...new Set(regions)].sort() }),
            });
        }
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
}
//# sourceMappingURL=bedrock.js.map