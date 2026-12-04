import { useCallback, useState, useEffect } from "react"
import { Checkbox } from "vscrui"
import { VSCodeTextField } from "@vscode/webview-ui-toolkit/react"

import {
	type ProviderSettings,
	type ModelInfo,
	type BedrockServiceTier,
	type OrganizationAllowList,
	providerIdentifiers,
	getBedrockInferenceModelId,
	bedrockDefaultModelId,
	BEDROCK_REGIONS,
	BEDROCK_1M_CONTEXT_MODEL_IDS,
	BEDROCK_GLOBAL_INFERENCE_MODEL_IDS,
	BEDROCK_SERVICE_TIER_MODEL_IDS,
	resolveBedrockCustomArnBaseModelId,
	resolveBedrockErgoRoute,
	isBedrockFoundationModelArn,
} from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, StandardTooltip } from "@src/components/ui"

import { inputEventTransform, noTransform } from "../transforms"
import { BedrockCatalog } from "./BedrockCatalog"

type BedrockProps = {
	apiConfiguration: ProviderSettings
	setApiConfigurationField: (field: keyof ProviderSettings, value: ProviderSettings[keyof ProviderSettings]) => void
	selectedModelInfo?: ModelInfo
	organizationAllowList?: OrganizationAllowList
	simplifySettings?: boolean
}

export const Bedrock = ({
	apiConfiguration,
	setApiConfigurationField,
	selectedModelInfo,
	organizationAllowList,
}: BedrockProps) => {
	const { t } = useAppTranslation()
	const [awsEndpointSelected, setAwsEndpointSelected] = useState(!!apiConfiguration.awsBedrockEndpointEnabled)
	const allowCatalog =
		!organizationAllowList ||
		organizationAllowList.allowAll ||
		organizationAllowList.providers[providerIdentifiers.bedrock]?.allowAll
	const customArn = apiConfiguration.awsCustomArn
	// The "custom-arn" sentinel is not a request model ID; show a placeholder until an ARN is entered.
	const awaitingArn = !customArn?.trim() && apiConfiguration.apiModelId === "custom-arn"
	// Amazon Ergo 1.0 has its own routes; the handler sends the same route ID and rejects an invalid route.
	const ergoRoute = awaitingArn ? undefined : resolveBedrockErgoRoute(apiConfiguration)
	const requestModelId =
		awaitingArn || (ergoRoute && !ergoRoute.valid)
			? "—"
			: ergoRoute
				? ergoRoute.requestId
				: customArn
					? isBedrockFoundationModelArn(customArn)
						? getBedrockInferenceModelId(customArn.split(":foundation-model/")[1])
						: customArn
					: getBedrockInferenceModelId(
							apiConfiguration.apiModelId || bedrockDefaultModelId,
							apiConfiguration.awsRegion,
							apiConfiguration.awsUseCrossRegionInference,
							apiConfiguration.awsUseGlobalInference,
						)

	// For a custom ARN, model capabilities come from the model the ARN points to.
	const capabilityModelId =
		apiConfiguration.apiModelId === "custom-arn"
			? resolveBedrockCustomArnBaseModelId(
					apiConfiguration.awsCustomArn,
					apiConfiguration.awsCustomArnBaseModelId,
				)
			: apiConfiguration.apiModelId

	// Check if the selected model supports 1M context (supported Claude 4 models)
	const supports1MContextBeta =
		!!capabilityModelId && (BEDROCK_1M_CONTEXT_MODEL_IDS as readonly string[]).includes(capabilityModelId)

	// Check if the selected model supports Global Inference profile routing
	const supportsGlobalInference =
		apiConfiguration.apiModelId === "custom-arn"
			? resolveBedrockErgoRoute(apiConfiguration)?.kind === "alias"
			: !!capabilityModelId &&
				(BEDROCK_GLOBAL_INFERENCE_MODEL_IDS as readonly string[]).includes(capabilityModelId)

	// Check if the selected model supports service tiers
	const supportsServiceTiers =
		!!capabilityModelId && (BEDROCK_SERVICE_TIER_MODEL_IDS as readonly string[]).includes(capabilityModelId)

	// Update the endpoint enabled state when the configuration changes
	useEffect(() => {
		setAwsEndpointSelected(!!apiConfiguration.awsBedrockEndpointEnabled)
	}, [apiConfiguration.awsBedrockEndpointEnabled])

	const handleInputChange = useCallback(
		<K extends keyof ProviderSettings, E>(
			field: K,
			transform: (event: E) => ProviderSettings[K] = inputEventTransform,
		) =>
			(event: E | Event) => {
				setApiConfigurationField(field, transform(event as E))
			},
		[setApiConfigurationField],
	)

	return (
		<>
			<div>
				<label className="block font-medium mb-1">{t("settings:providers.awsAuthMethod")}</label>
				<Select
					value={
						apiConfiguration.awsUseApiKey
							? "apikey"
							: apiConfiguration.awsUseProfile
								? "profile"
								: "credentials"
					}
					onValueChange={(value) => {
						if (value === "apikey") {
							setApiConfigurationField("awsUseApiKey", true)
							setApiConfigurationField("awsUseProfile", false)
						} else if (value === "profile") {
							setApiConfigurationField("awsUseApiKey", false)
							setApiConfigurationField("awsUseProfile", true)
						} else {
							setApiConfigurationField("awsUseApiKey", false)
							setApiConfigurationField("awsUseProfile", false)
						}
					}}>
					<SelectTrigger className="w-full">
						<SelectValue placeholder={t("settings:common.select")} />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="credentials">{t("settings:providers.awsCredentials")}</SelectItem>
						<SelectItem value="profile">{t("settings:providers.awsProfile")}</SelectItem>
						<SelectItem value="apikey">{t("settings:providers.awsApiKey")}</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<div className="text-sm text-vscode-descriptionForeground -mt-3">
				{t("settings:providers.apiKeyStorageNotice")}
			</div>
			{apiConfiguration.awsUseApiKey ? (
				<VSCodeTextField
					value={apiConfiguration.awsApiKey || ""}
					type="password"
					onInput={handleInputChange("awsApiKey")}
					placeholder={t("settings:placeholders.apiKey")}
					className="w-full">
					<label className="block font-medium mb-1">{t("settings:providers.awsApiKey")}</label>
				</VSCodeTextField>
			) : apiConfiguration.awsUseProfile ? (
				<VSCodeTextField
					value={apiConfiguration.awsProfile || ""}
					onInput={handleInputChange("awsProfile")}
					placeholder={t("settings:placeholders.profileName")}
					className="w-full">
					<label className="block font-medium mb-1">{t("settings:providers.awsProfileName")}</label>
				</VSCodeTextField>
			) : (
				<>
					<VSCodeTextField
						value={apiConfiguration.awsAccessKey || ""}
						type="password"
						onInput={handleInputChange("awsAccessKey")}
						placeholder={t("settings:placeholders.accessKey")}
						className="w-full">
						<label className="block font-medium mb-1">{t("settings:providers.awsAccessKey")}</label>
					</VSCodeTextField>
					<VSCodeTextField
						value={apiConfiguration.awsSecretKey || ""}
						type="password"
						onInput={handleInputChange("awsSecretKey")}
						placeholder={t("settings:placeholders.secretKey")}
						className="w-full">
						<label className="block font-medium mb-1">{t("settings:providers.awsSecretKey")}</label>
					</VSCodeTextField>
					<VSCodeTextField
						value={apiConfiguration.awsSessionToken || ""}
						type="password"
						onInput={handleInputChange("awsSessionToken")}
						placeholder={t("settings:placeholders.sessionToken")}
						className="w-full">
						<label className="block font-medium mb-1">{t("settings:providers.awsSessionToken")}</label>
					</VSCodeTextField>
				</>
			)}
			<div>
				<label className="block font-medium mb-1">{t("settings:providers.awsRegion")}</label>
				<Select
					value={apiConfiguration.awsRegion || ""}
					onValueChange={(value) => setApiConfigurationField("awsRegion", value)}>
					<SelectTrigger className="w-full">
						<SelectValue placeholder={t("settings:common.select")} />
					</SelectTrigger>
					<SelectContent>
						{BEDROCK_REGIONS.map(({ value, label }) => (
							<SelectItem key={value} value={value}>
								{label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			{supportsServiceTiers && (
				<div>
					<label className="block font-medium mb-1">{t("settings:providers.awsServiceTier")}</label>
					<Select
						value={apiConfiguration.awsBedrockServiceTier || "STANDARD"}
						onValueChange={(value) =>
							setApiConfigurationField("awsBedrockServiceTier", value as BedrockServiceTier)
						}>
						<SelectTrigger className="w-full">
							<SelectValue placeholder={t("settings:common.select")} />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="STANDARD">{t("settings:providers.awsServiceTierStandard")}</SelectItem>
							<SelectItem value="FLEX">{t("settings:providers.awsServiceTierFlex")}</SelectItem>
							<SelectItem value="PRIORITY">{t("settings:providers.awsServiceTierPriority")}</SelectItem>
						</SelectContent>
					</Select>
					<div className="text-sm text-vscode-descriptionForeground mt-1">
						{t("settings:providers.awsServiceTierNote")}
					</div>
				</div>
			)}
			{supportsGlobalInference && (
				<div className="flex flex-col gap-1">
					<Checkbox
						checked={apiConfiguration.awsUseGlobalInference || false}
						onChange={(checked: boolean) => {
							// Global Inference takes priority over cross-region when both are enabled
							setApiConfigurationField("awsUseGlobalInference", checked)
						}}>
						{t("settings:providers.awsGlobalInference")}
					</Checkbox>
					<div className="text-sm text-vscode-descriptionForeground">
						{t("settings:providers.awsGlobalInferenceDescription")}
					</div>
				</div>
			)}
			<div className="flex flex-col gap-1">
				<Checkbox
					checked={apiConfiguration.awsUseCrossRegionInference || false}
					onChange={(checked: boolean) => {
						setApiConfigurationField("awsUseCrossRegionInference", checked)
					}}>
					{t("settings:providers.awsCrossRegion")}
				</Checkbox>
				<div className="text-sm text-vscode-descriptionForeground">
					{t("settings:providers.awsCrossRegionDescription")}
				</div>
			</div>
			<div className="text-sm break-all" data-testid="bedrock-request-model">
				{t("settings:providers.awsRequestModelId")} <code>{requestModelId}</code>
			</div>
			<div className="text-sm text-vscode-descriptionForeground">
				{t(
					customArn || awaitingArn
						? "settings:providers.awsArnRouting"
						: "settings:providers.awsBundledModels",
				)}
			</div>
			{allowCatalog && (
				<BedrockCatalog
					apiConfiguration={apiConfiguration}
					onSelect={(arn) => {
						setApiConfigurationField("apiModelId", "custom-arn")
						if (arn === apiConfiguration.awsCustomArn) return
						// Like typing a new ARN: the underlying model and limits belong to the previous ARN.
						setApiConfigurationField("awsCustomArn", arn)
						setApiConfigurationField("awsCustomArnBaseModelId", "")
						setApiConfigurationField("modelMaxTokens", undefined)
						setApiConfigurationField("modelMaxThinkingTokens", undefined)
						setApiConfigurationField("reasoningEffort", undefined)
						setApiConfigurationField("awsModelContextWindow", undefined)
					}}
				/>
			)}

			{selectedModelInfo?.supportsPromptCache && (
				<>
					<Checkbox
						checked={apiConfiguration.awsUsePromptCache ?? true}
						onChange={handleInputChange("awsUsePromptCache", noTransform)}>
						<div className="flex items-center gap-1">
							<span>{t("settings:providers.enablePromptCaching")}</span>
							<StandardTooltip content={t("settings:providers.enablePromptCachingTitle")}>
								<i
									className="codicon codicon-info text-vscode-descriptionForeground"
									style={{ fontSize: "12px" }}
								/>
							</StandardTooltip>
						</div>
					</Checkbox>
					<div className="text-sm text-vscode-descriptionForeground ml-6 mt-1">
						{t("settings:providers.cacheUsageNote")}
					</div>
				</>
			)}
			{supports1MContextBeta && (
				<div>
					<Checkbox
						checked={apiConfiguration.awsBedrock1MContext ?? false}
						onChange={(checked: boolean) => {
							setApiConfigurationField("awsBedrock1MContext", checked)
						}}>
						{t("settings:providers.awsBedrock1MContextBetaLabel")}
					</Checkbox>
					<div className="text-sm text-vscode-descriptionForeground mt-1 ml-6">
						{t("settings:providers.awsBedrock1MContextBetaDescription")}
					</div>
				</div>
			)}
			<Checkbox
				checked={awsEndpointSelected}
				onChange={(isChecked) => {
					setAwsEndpointSelected(isChecked)
					setApiConfigurationField("awsBedrockEndpointEnabled", isChecked)
				}}>
				{t("settings:providers.awsBedrockVpc.useCustomVpcEndpoint")}
			</Checkbox>
			{awsEndpointSelected && (
				<>
					<VSCodeTextField
						value={apiConfiguration.awsBedrockEndpoint || ""}
						style={{ width: "100%", marginTop: 3, marginBottom: 5 }}
						type="url"
						onInput={handleInputChange("awsBedrockEndpoint")}
						placeholder={t("settings:providers.awsBedrockVpc.vpcEndpointUrlPlaceholder")}
						data-testid="vpc-endpoint-input"
					/>
					<div className="text-sm text-vscode-descriptionForeground ml-6 mt-1 mb-3">
						{t("settings:providers.awsBedrockVpc.examples")}
						<div className="ml-2">• https://vpce-xxx.bedrock.region.vpce.amazonaws.com/</div>
						<div className="ml-2">• https://gateway.my-company.com/route/app/bedrock</div>
					</div>
				</>
			)}
		</>
	)
}
