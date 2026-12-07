import { BedrockClient, ListFoundationModelsCommand, paginateListInferenceProfiles } from "@aws-sdk/client-bedrock"
import type { BedrockCatalogEntry, ProviderSettings } from "@roo-code/types"

import { getBedrockCredentials, getBedrockProxyRequestHandler } from "../utils/bedrock-client"

const modelIdOf = (modelArn?: string) => modelArn?.split(":foundation-model/")[1]

/** Query the regional control plane, not a custom inference/runtime endpoint. */
export async function getBedrockCatalog(options: ProviderSettings): Promise<BedrockCatalogEntry[]> {
	if (!options.awsRegion) throw new Error("Select an AWS region before refreshing the catalog.")
	if (options.awsUseApiKey)
		throw new Error("Catalog discovery requires AWS IAM credentials or an AWS profile, not a Bedrock API key.")
	if (options.awsUseProfile && !options.awsProfile?.trim())
		throw new Error("Select an AWS profile before refreshing the catalog.")
	const client = new BedrockClient({
		region: options.awsRegion,
		maxAttempts: 2,
		credentials: getBedrockCredentials(options),
		requestHandler: getBedrockProxyRequestHandler(),
	})
	const abortSignal = AbortSignal.timeout(30_000)
	try {
		const { modelSummaries = [] } = await client.send(new ListFoundationModelsCommand({}), { abortSignal })
		const isUsable = (model: (typeof modelSummaries)[number]) =>
			!!model.outputModalities?.includes("TEXT") &&
			!!model.responseStreamingSupported &&
			model.modelLifecycle?.status !== "LEGACY"
		// Profiles for a model AWS does not list here stay visible; only known unusable models hide a profile.
		const unusableModelIds = new Set(
			modelSummaries.flatMap((model) => (model.modelId && !isUsable(model) ? [model.modelId] : [])),
		)
		const result: BedrockCatalogEntry[] = modelSummaries.flatMap((model) =>
			isUsable(model) && model.modelArn && model.inferenceTypesSupported?.includes("ON_DEMAND")
				? [{ arn: model.modelArn, name: model.modelName ?? model.modelId ?? model.modelArn, kind: "regional" }]
				: [],
		)
		for await (const page of paginateListInferenceProfiles({ client }, {}, { abortSignal })) {
			for (const profile of page.inferenceProfileSummaries ?? []) {
				// Profiles also exist for embedding and video models.
				const models = profile.models ?? []
				if (
					!profile.inferenceProfileArn ||
					profile.status !== "ACTIVE" ||
					!models.length ||
					models.some(({ modelArn }) => unusableModelIds.has(modelIdOf(modelArn) ?? ""))
				)
					continue
				result.push({
					arn: profile.inferenceProfileArn,
					name: profile.inferenceProfileName ?? profile.inferenceProfileId ?? profile.inferenceProfileArn,
					kind:
						profile.type === "APPLICATION"
							? "application"
							: profile.inferenceProfileId?.startsWith("global.")
								? "global"
								: "geographic",
				})
			}
		}
		return result.sort((a, b) => a.name.localeCompare(b.name))
	} finally {
		client.destroy()
	}
}
