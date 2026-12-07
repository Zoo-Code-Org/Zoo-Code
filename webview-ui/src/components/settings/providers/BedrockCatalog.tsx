import { useEffect, useRef, useState } from "react"
import {
	BedrockModelsMessageType,
	providerIdentifiers,
	type BedrockCatalogEntry,
	type ExtensionMessage,
	type OrganizationAllowList,
	type ProviderSettings,
} from "@roo-code/types"
import { vscode } from "@/utils/vscode"
import { Button } from "@/components/ui/button"
import { useAppTranslation } from "@src/i18n/TranslationContext"

const kinds = ["regional", "geographic", "global", "application"] as const

/** The catalog lists any model, so an organization must allow all Bedrock models. */
export const isBedrockCatalogAllowed = (organizationAllowList?: OrganizationAllowList) =>
	!organizationAllowList ||
	organizationAllowList.allowAll ||
	!!organizationAllowList.providers[providerIdentifiers.bedrock]?.allowAll

/** Loads the models of the user's AWS account in the selected region, on request. */
export function useBedrockCatalog(apiConfiguration: ProviderSettings) {
	const [models, setModels] = useState<BedrockCatalogEntry[]>()
	const [error, setError] = useState(false)
	const [loading, setLoading] = useState(false)
	const requestId = useRef<string>()
	const { awsRegion, awsAccessKey, awsSecretKey, awsSessionToken, awsProfile, awsUseProfile, awsUseApiKey } =
		apiConfiguration
	useEffect(() => {
		requestId.current = undefined
		setModels(undefined)
		setLoading(false)
		setError(false)
		const listener = ({ data }: MessageEvent<ExtensionMessage>) => {
			if (
				data.type !== BedrockModelsMessageType.bedrockModels ||
				!requestId.current ||
				data.requestId !== requestId.current
			)
				return
			requestId.current = undefined
			setLoading(false)
			setError(!!data.error)
			setModels(data.error ? undefined : (data.bedrockModels ?? []))
		}
		window.addEventListener("message", listener)
		// A response for older settings no longer matches requestId, so the listener ignores it.
		return () => {
			requestId.current = undefined
			window.removeEventListener("message", listener)
		}
	}, [awsRegion, awsAccessKey, awsSecretKey, awsSessionToken, awsProfile, awsUseProfile, awsUseApiKey])

	const refresh = () => {
		requestId.current = crypto.randomUUID()
		setLoading(true)
		setError(false)
		setModels(undefined)
		vscode.postMessage({
			type: BedrockModelsMessageType.requestBedrockModels,
			requestId: requestId.current,
			apiConfiguration: {
				awsRegion,
				...(awsUseProfile
					? { awsProfile, awsUseProfile: true }
					: { awsAccessKey, awsSecretKey, awsSessionToken, awsUseProfile: false }),
				awsUseApiKey,
			},
		})
	}
	const canRefresh = !loading && !!awsRegion && !awsUseApiKey && !(awsUseProfile && !awsProfile?.trim())
	return { models, error, loading, canRefresh, refresh }
}

export type BedrockCatalog = ReturnType<typeof useBedrockCatalog>

/** Model picker groups, one per place where AWS processes the requests. */
export function useBedrockCatalogGroups(
	{ models }: BedrockCatalog,
	awsRegion?: string,
	organizationAllowList?: OrganizationAllowList,
) {
	const { t } = useAppTranslation()
	// Loaded models stay hidden if the organization removes the permission later.
	if (!isBedrockCatalogAllowed(organizationAllowList)) return []
	return kinds
		.map((kind) => ({
			heading: t(`settings:providers.awsCatalogKinds.${kind}`, { region: awsRegion }),
			options: (models ?? [])
				.filter((model) => model.kind === kind)
				.map(({ arn, name }) => ({ value: arn, label: name })),
		}))
		.filter(({ options }) => options.length)
}

export function BedrockCatalogRefresh({ catalog }: { catalog: BedrockCatalog }) {
	const { t } = useAppTranslation()
	const { models, error, loading, canRefresh, refresh } = catalog
	return (
		<div className="flex flex-col gap-1">
			<Button variant="secondary" disabled={!canRefresh} onClick={refresh}>
				{t(loading ? "settings:providers.awsCatalogLoading" : "settings:providers.awsCatalogRefresh")}
			</Button>
			<div className="text-sm text-vscode-descriptionForeground">
				{t("settings:providers.awsCatalogDescription")}
			</div>
			{error && (
				<div role="alert" className="text-sm text-vscode-errorForeground">
					{t("settings:providers.awsCatalogError")}
				</div>
			)}
			{models && (
				<div role="status" className="text-sm">
					{models.length
						? t("settings:providers.awsCatalogLoaded", { count: models.length })
						: t("settings:providers.awsCatalogEmpty")}
				</div>
			)}
		</div>
	)
}
