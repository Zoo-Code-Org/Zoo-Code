import { bedrockModels, getBedrockModelInfoWithPrices, resolveBedrockErgoRoute } from "../providers/bedrock.js"

const ergoId = "amazon.ergo-1.0"
const info = bedrockModels[ergoId]
const regions = ["us-east-1", "eu-west-1", "us-gov-west-1"] as const
const toggles = [undefined, false, true] as const
const aliases = regions.flatMap((region) =>
	[false, true].flatMap((arn) =>
		toggles.flatMap((global) => toggles.map((cross) => ({ region, arn, global, cross }))),
	),
)

describe("Ergo route and price contract", () => {
	it.each(aliases)("resolves aliases consistently for %j", ({ region, arn, global, cross }) => {
		// Expected profiles use explicit regions, separate from the production prefix lookup.
		const profile = global ? "global" : cross && region === "us-east-1" ? "us" : undefined
		const route = resolveBedrockErgoRoute({
			apiModelId: arn ? "custom-arn" : ergoId,
			awsCustomArn: arn ? `arn:aws:bedrock:${region}::foundation-model/${ergoId}` : undefined,
			awsRegion: arn ? (region === "us-east-1" ? "eu-west-1" : "us-east-1") : region,
			awsUseGlobalInference: global,
			awsUseCrossRegionInference: cross,
			awsCustomArnBaseModelId: "other",
		})
		expect(route).toEqual({
			kind: "alias",
			region,
			profile,
			valid: !!profile,
			requestId: profile ? `${profile}.${ergoId}` : ergoId,
		})
		expect(getBedrockModelInfoWithPrices(info, route)).toMatchObject(
			profile === "us"
				? { inputPrice: 1.1, outputPrice: 3.3, cacheReadsPrice: 0.033, cacheWritesPrice: 1.375 }
				: info,
		)
	})

	it.each(["global", "us"].flatMap((profile) => [false, true].map((enabled) => ({ profile, enabled }))))(
		"preserves explicit profiles for %j",
		({ profile, enabled }) => {
			const arn = `arn:aws:bedrock:eu-west-1:123456789012:inference-profile/${profile}.${ergoId}`
			const route = resolveBedrockErgoRoute({
				awsCustomArn: arn,
				awsRegion: "us-east-1",
				awsUseGlobalInference: enabled,
				awsUseCrossRegionInference: enabled,
			})
			expect(route).toEqual({ kind: "profile", region: "eu-west-1", profile, valid: true, requestId: arn })
			expect(getBedrockModelInfoWithPrices(info, route).inputPrice).toBe(profile === "us" ? 1.1 : 1)
		},
	)

	it.each(
		["application-inference-profile", "prompt-router"].flatMap((resource) =>
			regions.map((region) => ({ resource, region })),
		),
	)("keeps opaque routing separate from estimates for %j", ({ resource, region }) => {
		const arn = `arn:aws:bedrock:${region}:123456789012:${resource}/example`
		const route = resolveBedrockErgoRoute({
			awsCustomArn: arn,
			awsCustomArnBaseModelId: ergoId,
			awsRegion: "eu-west-1",
			awsUseGlobalInference: true,
		})
		expect(route).toEqual({ kind: "opaque", region, profile: undefined, valid: true, requestId: arn })
		expect(getBedrockModelInfoWithPrices(info, route).inputPrice).toBe(region === "us-east-1" ? 1.1 : 1)
	})

	it.each([
		{ apiModelId: "anthropic.claude-v2" },
		{
			awsCustomArn: `arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.${ergoId}`,
			awsCustomArnBaseModelId: "other",
		},
		{ awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/example" },
	])("leaves other models and unknown metadata unchanged for %j", (options) => {
		const route = resolveBedrockErgoRoute(options)
		expect(route).toBeUndefined()
		expect(getBedrockModelInfoWithPrices(info, route)).toBe(info)
	})
})
