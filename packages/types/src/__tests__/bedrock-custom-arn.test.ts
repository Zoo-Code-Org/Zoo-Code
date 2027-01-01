import {
	BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL,
	BEDROCK_GLOBAL_INFERENCE_MODEL_IDS,
	bedrockDefaultModelId,
	getBedrockInferenceModelId,
	isBedrockFoundationModelArn,
	resolveBedrockCustomArnBaseModelId,
	resolveBedrockRequestModelId,
} from "../providers/bedrock.js"

const appProfileArn = "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abcd1234efgh"

describe("resolveBedrockCustomArnBaseModelId", () => {
	it("returns the explicit base model when it is a known Bedrock model", () => {
		expect(resolveBedrockCustomArnBaseModelId(appProfileArn, "anthropic.claude-opus-5-5")).toBe(
			"anthropic.claude-opus-5-5",
		)
	})

	it("prefers the explicit base model over one named in the ARN", () => {
		const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8"
		expect(resolveBedrockCustomArnBaseModelId(arn, "meta.llama3-3-70b-instruct-v1:0")).toBe(
			"meta.llama3-3-70b-instruct-v1:0",
		)
	})

	it("detects a model named at the end of the ARN", () => {
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
				undefined,
			),
		).toBe("anthropic.claude-opus-4-8")
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0",
				"",
			),
		).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0")
	})

	it("falls back to the model named in the ARN when the saved base model is unknown", () => {
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
				"anthropic.claude-retired-model",
			),
		).toBe("anthropic.claude-opus-4-8")
	})

	it("treats an empty base model, stored after an ARN change, as auto-detect", () => {
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
				"",
			),
		).toBe("anthropic.claude-opus-4-8")
	})

	it("lets an explicit Other choice override a model named in the ARN", () => {
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
				BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL,
			),
		).toBeUndefined()
	})

	it("always resolves a foundation-model ARN to the model it names", () => {
		const foundationArn = "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0"

		expect(resolveBedrockCustomArnBaseModelId(foundationArn, "anthropic.claude-opus-5-5")).toBe(
			"anthropic.claude-3-5-sonnet-20241022-v2:0",
		)
		expect(resolveBedrockCustomArnBaseModelId(foundationArn, BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL)).toBe(
			"anthropic.claude-3-5-sonnet-20241022-v2:0",
		)
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1::foundation-model/vendor.unlisted-model-v1:0",
				"anthropic.claude-opus-5-5",
			),
		).toBeUndefined()
	})

	it("returns undefined when neither the setting nor the ARN identifies a model", () => {
		expect(resolveBedrockCustomArnBaseModelId(appProfileArn, undefined)).toBeUndefined()
		expect(resolveBedrockCustomArnBaseModelId(appProfileArn, "")).toBeUndefined()
		expect(resolveBedrockCustomArnBaseModelId(appProfileArn, "not-a-bedrock-model")).toBeUndefined()
		expect(resolveBedrockCustomArnBaseModelId(undefined, undefined)).toBeUndefined()
	})

	it("ignores spaces around the ARN", () => {
		const foundationArn = " arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0 "
		expect(resolveBedrockCustomArnBaseModelId(foundationArn, "anthropic.claude-opus-5-5")).toBe(
			"anthropic.claude-3-5-sonnet-20241022-v2:0",
		)
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8 ",
				undefined,
			),
		).toBe("anthropic.claude-opus-4-8")
	})

	it("does not confuse models whose IDs share a suffix", () => {
		expect(
			resolveBedrockCustomArnBaseModelId(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-2-lite-v1:0",
				undefined,
			),
		).toBe("amazon.nova-2-lite-v1:0")
	})
})

describe("isBedrockFoundationModelArn", () => {
	it("recognizes foundation-model ARNs in any partition", () => {
		expect(isBedrockFoundationModelArn("arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-v2")).toBe(
			true,
		)
		expect(
			isBedrockFoundationModelArn("arn:aws-us-gov:bedrock:us-gov-west-1::foundation-model/anthropic.claude-v2"),
		).toBe(true)
		expect(isBedrockFoundationModelArn(" arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-v2 ")).toBe(
			true,
		)
	})

	it("rejects other ARN types and missing values", () => {
		expect(isBedrockFoundationModelArn(appProfileArn)).toBe(false)
		expect(
			isBedrockFoundationModelArn(
				"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
			),
		).toBe(false)
		expect(isBedrockFoundationModelArn(undefined)).toBe(false)
		expect(isBedrockFoundationModelArn("")).toBe(false)
	})
})

describe("getBedrockInferenceModelId", () => {
	const globalModel = BEDROCK_GLOBAL_INFERENCE_MODEL_IDS[0]
	const regionalOnlyModel = "amazon.titan-text-express-v1"

	it.each(["anthropic.claude-sonnet-5-6", "anthropic.claude-opus-5-6"])(
		"requires a profile for %s and does not use Global inference in GovCloud",
		(modelId) => {
			expect(getBedrockInferenceModelId(modelId, "us-east-1", false, false)).toBeUndefined()
			expect(getBedrockInferenceModelId(modelId, "us-gov-west-1", true, true)).toBeUndefined()
		},
	)

	it.each([
		["us-east-1", "us.", "us."],
		["ca-central-1", "us.", "us."],
		["us-gov-west-1", undefined, undefined],
		["ap-south-1", "in.", undefined],
		["ap-south-2", "in.", undefined],
		["eu-west-1", undefined, undefined],
		["ap-northeast-1", undefined, undefined],
		["ap-southeast-2", undefined, undefined],
		["ap-southeast-1", undefined, undefined],
	] as const)("resolves the Claude 5.6 geographic profiles from %s", (region, sonnetPrefix, opusPrefix) => {
		const sonnet = "anthropic.claude-sonnet-5-6"
		const opus = "anthropic.claude-opus-5-6"
		expect(getBedrockInferenceModelId(sonnet, region, true, false)).toBe(
			sonnetPrefix ? sonnetPrefix + sonnet : undefined,
		)
		expect(getBedrockInferenceModelId(opus, region, true, false)).toBe(opusPrefix ? opusPrefix + opus : undefined)
	})

	it.each(["anthropic.claude-sonnet-5-6", "anthropic.claude-opus-5-6"])(
		"uses the selected global profile for %s from Europe",
		(modelId) => {
			expect(getBedrockInferenceModelId(modelId, "eu-west-1", true, true)).toBe(`global.${modelId}`)
		},
	)

	it.each([
		[
			"strips an existing regional prefix",
			"us.anthropic.claude-opus-4-8",
			"eu-west-1",
			false,
			false,
			"anthropic.claude-opus-4-8",
		],
		["strips an existing global prefix", `global.${globalModel}`, undefined, false, false, globalModel],
		[
			"uses the global profile for a supported model",
			globalModel,
			"us-east-1",
			true,
			true,
			`global.${globalModel}`,
		],
		[
			"falls back to the regional profile for a model without a global profile",
			regionalOnlyModel,
			"us-east-1",
			true,
			true,
			`us.${regionalOnlyModel}`,
		],
		[
			"maps a region to its geography prefix",
			regionalOnlyModel,
			"eu-west-1",
			true,
			false,
			`eu.${regionalOnlyModel}`,
		],
		[
			"strips the GovCloud prefix, so the routing options decide",
			`us-gov.${regionalOnlyModel}`,
			"us-gov-west-1",
			false,
			false,
			regionalOnlyModel,
		],
		[
			"replaces the old GovCloud prefix with the AWS prefix",
			`ug.${regionalOnlyModel}`,
			"us-gov-west-1",
			true,
			false,
			`us-gov.${regionalOnlyModel}`,
		],
		[
			// The routing text says only that Zoo Code adds no prefix, because AWS still routes an unknown profile prefix.
			"sends a profile prefix that Zoo Code does not know unchanged",
			"in.openai.gpt-5.6-terra",
			"ap-south-1",
			false,
			false,
			"in.openai.gpt-5.6-terra",
		],
		["keeps the model ID when no region is given", regionalOnlyModel, undefined, true, false, regionalOnlyModel],
		[
			"keeps the model ID for an unmapped region",
			regionalOnlyModel,
			"me-central-1",
			true,
			false,
			regionalOnlyModel,
		],
		[
			"keeps the model ID when cross-region is off",
			regionalOnlyModel,
			"us-east-1",
			false,
			false,
			regionalOnlyModel,
		],
	] as const)("%s", (_name, modelId, region, crossRegion, global, expected) => {
		expect(getBedrockInferenceModelId(modelId, region, crossRegion, global)).toBe(expected)
	})
})

describe("resolveBedrockRequestModelId", () => {
	const ergo = "amazon.ergo-1.0"
	const profileArn = "arn:aws:bedrock:eu-west-3:123456789012:inference-profile/eu.anthropic.claude-opus-4-8"
	const ergoProfileArn = `arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.${ergo}`

	it.each([
		["an empty custom ARN", { apiModelId: "custom-arn", awsCustomArn: "  " }, undefined],
		[
			"an empty custom ARN with a stale Ergo base model",
			{ apiModelId: "custom-arn", awsCustomArn: " ", awsCustomArnBaseModelId: ergo },
			undefined,
		],
		[
			"an Ergo route that Europe cannot use",
			{ apiModelId: ergo, awsRegion: "eu-west-3", awsUseCrossRegionInference: true },
			undefined,
		],
		[
			"a valid Ergo route",
			{ apiModelId: ergo, awsRegion: "eu-west-3", awsUseGlobalInference: true },
			`global.${ergo}`,
		],
		[
			"an Ergo foundation-model ARN with routing",
			{
				apiModelId: "custom-arn",
				awsCustomArn: `arn:aws:bedrock:us-east-1::foundation-model/${ergo}`,
				awsUseCrossRegionInference: true,
			},
			`us.${ergo}`,
		],
		[
			"a foundation-model ARN, which ignores the routing options",
			{
				apiModelId: "custom-arn",
				awsCustomArn: "arn:aws:bedrock:eu-west-3::foundation-model/meta.llama3-3-70b-instruct-v1:0",
				awsRegion: "eu-west-3",
				awsUseCrossRegionInference: true,
			},
			"meta.llama3-3-70b-instruct-v1:0",
		],
		[
			"an inference-profile ARN",
			{ apiModelId: "custom-arn", awsCustomArn: ` ${profileArn} `, awsUseGlobalInference: true },
			profileArn,
		],
		[
			"an Ergo inference-profile ARN with spaces",
			{ apiModelId: "custom-arn", awsCustomArn: ` ${ergoProfileArn} `, awsCustomArnBaseModelId: ergo },
			ergoProfileArn,
		],
		[
			"a bundled model with geographic routing",
			{ apiModelId: "anthropic.claude-opus-4-8", awsRegion: "eu-west-3", awsUseCrossRegionInference: true },
			"eu.anthropic.claude-opus-4-8",
		],
		["no selected model", { awsRegion: "eu-west-3" }, bedrockDefaultModelId],
	] as const)("resolves %s", (_name, options, expected) => {
		expect(resolveBedrockRequestModelId(options)).toBe(expected)
	})
})
