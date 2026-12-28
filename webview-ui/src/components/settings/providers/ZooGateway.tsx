import { useEffect, useMemo, useRef } from "react"
import {
	type ProviderSettings,
	type OrganizationAllowList,
	type RouterModels,
	zooGatewayDefaultModelId,
	zooPassDefaultModelId,
	pickZooPassDefaultModelId,
	providerIdentifiers,
} from "@roo-code/types"

import { useExtensionState } from "@src/context/ExtensionStateContext"
import { getZooCodeAuthUrl } from "@src/oauth/urls"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { VSCodeButtonLink } from "@src/components/common/VSCodeButtonLink"

import { ModelPicker } from "../ModelPicker"
import { ApiErrorMessage } from "../ApiErrorMessage"

type ZooGatewayProps = {
	apiConfiguration: ProviderSettings
	setApiConfigurationField: (
		field: keyof ProviderSettings,
		value: ProviderSettings[keyof ProviderSettings],
		isUserAction?: boolean,
	) => void
	routerModels?: RouterModels
	organizationAllowList: OrganizationAllowList
	modelValidationError?: string
	simplifySettings?: boolean
}

type ZooProviderSettingsProps = ZooGatewayProps & {
	provider: typeof providerIdentifiers.zooGateway | typeof providerIdentifiers.zooPass
	modelIdKey: "zooGatewayModelId" | "zooPassModelId"
	serviceName: "Zoo Gateway" | "Zoo Pass"
	signInError: string
	signInDescription: string
	pickDefaultModelId: (modelIds: string[]) => string
}

function isClaudeSonnetModelId(id: string) {
	return /claude.*sonnet/i.test(id)
}

// Exported for unit tests. Picks the default Zoo Gateway model id, preferring
// Claude Sonnet 4.5 → Sonnet 4 → first available Sonnet → first model overall.
export function pickZooGatewayDefaultModelId(modelIds: string[]) {
	if (modelIds.length === 0) {
		return zooGatewayDefaultModelId
	}

	const sonnets = modelIds.filter(isClaudeSonnetModelId)
	if (sonnets.length === 0) {
		return modelIds[0]
	}

	return (
		sonnets.find((id) => id === "anthropic/claude-sonnet-4.5") ??
		sonnets.find((id) => id.includes("claude-sonnet-4.5")) ??
		sonnets.find((id) => /sonnet-4[.-]5/i.test(id)) ??
		sonnets.find((id) => /sonnet-4(?![.-]?\d)/i.test(id)) ??
		sonnets[0]
	)
}

const ZooProviderSettings = ({
	apiConfiguration,
	setApiConfigurationField,
	routerModels,
	organizationAllowList,
	modelValidationError,
	simplifySettings,
	provider,
	modelIdKey,
	serviceName,
	signInError,
	signInDescription,
	pickDefaultModelId,
}: ZooProviderSettingsProps) => {
	const { t } = useAppTranslation()
	const {
		apiConfiguration: savedApiConfiguration,
		zooCodeIsAuthenticated,
		zooCodeUserEmail,
		zooCodeUserName,
		zooCodeBaseUrl,
		uriScheme,
		deviceName,
	} = useExtensionState()

	const authUrl = getZooCodeAuthUrl(uriScheme, zooCodeBaseUrl, deviceName)
	const resolvedDashboardBase = zooCodeBaseUrl?.replace(/\/$/, "") || "https://www.zoocode.dev"

	const zooModels = useMemo(() => routerModels?.[provider] ?? {}, [provider, routerModels])
	const modelIds = useMemo(() => Object.keys(zooModels), [zooModels])
	const resolvedDefaultModelId = useMemo(() => pickDefaultModelId(modelIds), [modelIds, pickDefaultModelId])
	const currentModelId = apiConfiguration[modelIdKey]
	// The welcome view writes its draft to the extension state, so nothing there is a saved ID.
	const savedModelId = simplifySettings ? undefined : savedApiConfiguration?.[modelIdKey]
	const suggestedModelId = useRef<string>()
	const userSelectedModelId = useRef<string>()

	useEffect(() => {
		if (modelIds.length === 0) {
			return
		}

		const runtimeDefault =
			provider === providerIdentifiers.zooGateway ? zooGatewayDefaultModelId : zooPassDefaultModelId
		// A provider change writes the runtime default before the catalog loads.
		const isUnsavedSuggestion =
			currentModelId !== savedModelId &&
			currentModelId !== userSelectedModelId.current &&
			(currentModelId === runtimeDefault || currentModelId === suggestedModelId.current)

		// Requests send the configured ID, even when the model is not available. Keep an ID that the
		// user saved or selected, so the user can see which model to change.
		if (!currentModelId || (isUnsavedSuggestion && !modelIds.includes(currentModelId))) {
			suggestedModelId.current = resolvedDefaultModelId
			// Offer Save when the displayed default differs from the runtime's default.
			setApiConfigurationField(modelIdKey, resolvedDefaultModelId, resolvedDefaultModelId !== runtimeDefault)
		}
	}, [currentModelId, modelIdKey, modelIds, provider, resolvedDefaultModelId, savedModelId, setApiConfigurationField])

	return (
		<>
			<div className="flex flex-col gap-1 rounded-md border border-vscode-panel-border p-2">
				<div className="flex items-center justify-between">
					<label className="block text-sm font-medium">{t("settings:providers.zooGateway.account")}</label>
					{zooCodeIsAuthenticated && zooCodeUserEmail && (
						<span className="text-xs text-vscode-descriptionForeground">{zooCodeUserEmail}</span>
					)}
				</div>
				{!zooCodeIsAuthenticated ? (
					<div className="flex flex-col gap-1">
						<ApiErrorMessage errorMessage={signInError} />
						<p className="text-xs text-vscode-descriptionForeground">{signInDescription}</p>
						<VSCodeButtonLink href={authUrl} appearance="primary">
							{t("settings:providers.zooGateway.signInButton")}
						</VSCodeButtonLink>
					</div>
				) : (
					<div className="flex items-center gap-1">
						<span className="codicon codicon-check text-vscode-charts-green" />
						<span className="text-xs text-vscode-descriptionForeground">
							{zooCodeUserName
								? t("settings:providers.zooGateway.authenticatedAs", { name: zooCodeUserName })
								: t("settings:providers.zooGateway.authenticated")}
						</span>
					</div>
				)}
			</div>
			<ModelPicker
				apiConfiguration={apiConfiguration}
				setApiConfigurationField={setApiConfigurationField}
				defaultModelId={resolvedDefaultModelId}
				models={zooModels}
				modelIdKey={modelIdKey}
				onModelChange={(modelId) => {
					userSelectedModelId.current = modelId
				}}
				serviceName={serviceName}
				serviceUrl={`${resolvedDashboardBase}/dashboard/models`}
				organizationAllowList={organizationAllowList}
				errorMessage={modelValidationError}
				simplifySettings={simplifySettings}
			/>
		</>
	)
}

export const ZooGateway = (props: ZooGatewayProps) => {
	const { t } = useAppTranslation()

	return (
		<ZooProviderSettings
			{...props}
			provider={providerIdentifiers.zooGateway}
			modelIdKey="zooGatewayModelId"
			serviceName="Zoo Gateway"
			signInError={t("settings:validation.zooGatewaySignIn")}
			signInDescription={t("settings:providers.zooGateway.signInDescription")}
			pickDefaultModelId={pickZooGatewayDefaultModelId}
		/>
	)
}

export const ZooPass = (props: ZooGatewayProps) => {
	const { t } = useAppTranslation()

	return (
		<ZooProviderSettings
			{...props}
			provider={providerIdentifiers.zooPass}
			modelIdKey="zooPassModelId"
			serviceName="Zoo Pass"
			signInError={t("settings:validation.zooPassSignIn")}
			signInDescription={t("settings:providers.zooPass.signInDescription")}
			pickDefaultModelId={pickZooPassDefaultModelId}
		/>
	)
}
