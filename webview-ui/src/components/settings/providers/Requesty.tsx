import { useCallback, useEffect, useId, useState } from "react"
import { VSCodeCheckbox, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"

import {
	type ProviderSettings,
	type ExtensionMessage,
	type OrganizationAllowList,
	type RouterModels,
	requestyDefaultModelId,
	providerIdentifiers,
	RouterModelsMessageType,
} from "@roo-code/types"

import { useExtensionState } from "@/context/ExtensionStateContext"
import { vscode } from "@src/utils/vscode"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button } from "@src/components/ui"

import { inputEventTransform } from "../transforms"
import { ModelPicker } from "../ModelPicker"
import { RequestyBalanceDisplay } from "./RequestyBalanceDisplay"
import { getCallbackUrl } from "@/oauth/urls"
import { toRequestyServiceUrl, REQUESTY_BASE_URL } from "@roo/utils/requesty"

type RequestyProps = {
	apiConfiguration: ProviderSettings
	setApiConfigurationField: (field: keyof ProviderSettings, value: ProviderSettings[keyof ProviderSettings]) => void
	routerModels?: RouterModels
	refetchRouterModels: () => void
	organizationAllowList: OrganizationAllowList
	modelValidationError?: string
	uriScheme?: string
	simplifySettings?: boolean
}

export const Requesty = ({
	apiConfiguration,
	setApiConfigurationField,
	routerModels,
	organizationAllowList,
	modelValidationError,
	uriScheme,
	simplifySettings,
}: RequestyProps) => {
	const { t } = useAppTranslation()
	const { apiConfiguration: savedConfiguration } = useExtensionState()
	// A draft URL must not trigger an authenticated request to a partial hostname.
	const balanceMatchesSavedProfile =
		savedConfiguration?.apiProvider === providerIdentifiers.requesty &&
		apiConfiguration.requestyBaseUrl === savedConfiguration.requestyBaseUrl &&
		apiConfiguration.requestyApiKey === savedConfiguration.requestyApiKey

	const [refreshError, setRefreshError] = useState<string>()
	const urlErrorId = useId()
	useEffect(() => {
		setRefreshError(undefined)
	}, [apiConfiguration.requestyBaseUrl, apiConfiguration.requestyApiKey])
	useEffect(() => {
		const handleMessage = (event: MessageEvent<ExtensionMessage>) => {
			const message = event.data
			if (
				message.type === RouterModelsMessageType.singleRouterModelFetchResponse &&
				message.values?.provider === providerIdentifiers.requesty
			) {
				setRefreshError(
					message.success ? undefined : message.error || t("settings:providers.refreshModels.error"),
				)
			} else if (
				message.type === RouterModelsMessageType.routerModels &&
				message.routerModels?.requesty &&
				Object.keys(message.routerModels.requesty).length > 0
			) {
				setRefreshError(undefined)
			}
		}
		window.addEventListener("message", handleMessage)
		return () => window.removeEventListener("message", handleMessage)
	}, [t])

	const [requestyEndpointSelected, setRequestyEndpointSelected] = useState(!!apiConfiguration.requestyBaseUrl)

	// This ensures that the "Use custom URL" checkbox is hidden when the user deletes the URL.
	useEffect(() => {
		setRequestyEndpointSelected(!!apiConfiguration.requestyBaseUrl)
	}, [apiConfiguration.requestyBaseUrl])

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

	const getApiKeyUrl = () => {
		try {
			const callbackUrl = new URL(decodeURIComponent(getCallbackUrl(providerIdentifiers.requesty, uriScheme)))
			const routerBaseUrl = toRequestyServiceUrl(apiConfiguration.requestyBaseUrl)
			if (routerBaseUrl !== REQUESTY_BASE_URL) callbackUrl.searchParams.set("baseUrl", routerBaseUrl)
			const baseUrl = toRequestyServiceUrl(apiConfiguration.requestyBaseUrl, "app")
			const authorizationUrl = new URL("oauth/authorize", baseUrl)
			authorizationUrl.searchParams.set("callback_url", callbackUrl.toString())
			return authorizationUrl.toString()
		} catch {
			// A custom URL can be incomplete while the user edits it.
			return undefined
		}
	}
	const apiKeyUrl = getApiKeyUrl()

	return (
		<>
			<VSCodeTextField
				value={apiConfiguration.requestyApiKey || ""}
				type="password"
				onInput={handleInputChange("requestyApiKey")}
				placeholder={t("settings:providers.getRequestyApiKey")}
				className="w-full">
				<div className="flex justify-between items-center mb-1">
					<label className="block font-medium">{t("settings:providers.requestyApiKey")}</label>
					{balanceMatchesSavedProfile && savedConfiguration?.requestyApiKey && (
						<RequestyBalanceDisplay
							baseUrl={savedConfiguration.requestyBaseUrl}
							apiKey={savedConfiguration.requestyApiKey}
						/>
					)}
				</div>
			</VSCodeTextField>
			<div className="text-sm text-vscode-descriptionForeground -mt-2">
				{t("settings:providers.apiKeyStorageNotice")}
			</div>
			{apiKeyUrl ? (
				<a
					href={apiKeyUrl}
					target="_blank"
					rel="noopener noreferrer"
					className="inline-flex items-center justify-center whitespace-nowrap text-sm font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring bg-vscode-button-background text-vscode-button-foreground shadow hover:bg-vscode-button-background/90 h-9 rounded-md px-3 w-full no-underline">
					{t("settings:providers.getRequestyApiKey")}
				</a>
			) : (
				<button
					type="button"
					disabled
					aria-describedby={urlErrorId}
					className="inline-flex items-center justify-center whitespace-nowrap text-sm font-medium rounded-md px-3 h-9 w-full bg-vscode-button-background text-vscode-button-foreground shadow opacity-50">
					{t("settings:providers.getRequestyApiKey")}
				</button>
			)}

			{(!apiKeyUrl || refreshError) && (
				<div id={urlErrorId} role="alert" className="text-sm text-vscode-errorForeground">
					{!apiKeyUrl ? t("settings:providers.requestyInvalidBaseUrl") : refreshError}
				</div>
			)}

			<VSCodeCheckbox
				checked={requestyEndpointSelected}
				onChange={(e: any) => {
					const isChecked = e.target.checked === true
					if (!isChecked) {
						setApiConfigurationField("requestyBaseUrl", undefined)
					}

					setRequestyEndpointSelected(isChecked)
				}}>
				{t("settings:providers.requestyUseCustomBaseUrl")}
			</VSCodeCheckbox>
			{requestyEndpointSelected && (
				<VSCodeTextField
					value={apiConfiguration.requestyBaseUrl || ""}
					type="text"
					onInput={handleInputChange("requestyBaseUrl")}
					placeholder={t("settings:providers.getRequestyBaseUrl")}
					className="w-full">
					<div className="flex justify-between items-center mb-1">
						<label className="block font-medium">{t("settings:providers.getRequestyBaseUrl")}</label>
					</div>
				</VSCodeTextField>
			)}
			<Button
				variant="outline"
				onClick={() => {
					setRefreshError(undefined)
					vscode.postMessage({
						type: RouterModelsMessageType.requestRouterModels,
						values: { provider: providerIdentifiers.requesty, refresh: true },
					})
				}}>
				<div className="flex items-center gap-2">
					<span className="codicon codicon-refresh" />
					{t("settings:providers.refreshModels.label")}
				</div>
			</Button>
			<ModelPicker
				apiConfiguration={apiConfiguration}
				setApiConfigurationField={setApiConfigurationField}
				defaultModelId={requestyDefaultModelId}
				models={routerModels?.requesty ?? {}}
				modelIdKey="requestyModelId"
				serviceName="Requesty"
				serviceUrl="https://requesty.ai"
				organizationAllowList={organizationAllowList}
				errorMessage={modelValidationError}
				simplifySettings={simplifySettings}
			/>
		</>
	)
}
