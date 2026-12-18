import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, ChevronsUpDown } from "lucide-react"
import {
	BedrockModelsMessageType,
	providerIdentifiers,
	type BedrockCatalogEntry,
	type ExtensionMessage,
	type OrganizationAllowList,
	type ProviderSettings,
} from "@roo-code/types"
import { vscode } from "@/utils/vscode"
import { cn } from "@src/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import {
	Button,
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	Popover,
	PopoverAnchor,
	PopoverContent,
	PopoverTrigger,
} from "@src/components/ui"

const kinds = ["regional", "geographic", "global", "application"] as const

// Every ARN contains the region and the account ID, so the search uses only the keywords: the name and the resource ID after the last slash of the ARN.
const filterByKeywords = (_value: string, search: string, keywords?: string[]) =>
	keywords?.some((keyword) => keyword.toLowerCase().includes(search.trim().toLowerCase())) ? 1 : 0

/** The catalog lists any model, so an organization must allow all Bedrock models. */
export const isBedrockCatalogAllowed = (organizationAllowList?: OrganizationAllowList) =>
	!organizationAllowList ||
	organizationAllowList.allowAll ||
	!!organizationAllowList.providers[providerIdentifiers.bedrock]?.allowAll

/** Loads the models of the user's AWS account in the selected region when the list first opens. */
function useBedrockCatalog(apiConfiguration: ProviderSettings) {
	const [open, setOpen] = useState(false)
	const [models, setModels] = useState<BedrockCatalogEntry[]>()
	const [error, setError] = useState(false)
	const [loading, setLoading] = useState(false)
	const requestId = useRef<string>()
	const { awsRegion, awsAccessKey, awsSecretKey, awsSessionToken, awsProfile, awsUseProfile, awsUseApiKey } =
		apiConfiguration
	useEffect(() => {
		// The loaded list belongs to the old connection settings, so the list closes and loads again when it opens.
		setOpen(false)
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

	const canLoad = !!awsRegion && !awsUseApiKey && !(awsUseProfile && !awsProfile?.trim())
	/** Loads the list once per connection settings. After an error, it tries again. */
	const load = () => {
		if (!canLoad || loading || models) return
		requestId.current = crypto.randomUUID()
		setLoading(true)
		setError(false)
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
	const onOpenChange = (next: boolean) => {
		setOpen(next)
		if (next) load()
	}
	return { open, onOpenChange, models, error, loading }
}

type BedrockArnPickerProps = {
	apiConfiguration: ProviderSettings
	onSelect: (arn: string) => void
	/** The ARN text field. The list opens under it. */
	children: ReactNode
}

/** Adds a list of the ARNs of the user's AWS account to the custom ARN field. The list loads when it first opens. */
export function BedrockArnPicker({ apiConfiguration, onSelect, children }: BedrockArnPickerProps) {
	const { t } = useAppTranslation()
	const { open, onOpenChange, models, error, loading } = useBedrockCatalog(apiConfiguration)
	const currentArn = apiConfiguration.awsCustomArn?.trim()
	const groups = kinds
		.map((kind) => ({
			kind,
			options: (models ?? []).filter((model) => model.kind === kind),
		}))
		.filter(({ options }) => options.length)

	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<PopoverAnchor asChild>
				<div className="flex items-end gap-1">
					<div className="flex-1 min-w-0">{children}</div>
					<PopoverTrigger asChild>
						<Button
							variant="combobox"
							size="icon"
							className="rounded-xs"
							aria-label={t("settings:providers.awsCatalogOpen")}
							title={t("settings:providers.awsCatalogOpen")}
							data-testid="bedrock-arn-list-button">
							<ChevronsUpDown className="opacity-50" />
						</Button>
					</PopoverTrigger>
				</div>
			</PopoverAnchor>
			<PopoverContent
				align="end"
				aria-label={t("settings:providers.awsCatalogOpen")}
				className="p-0 w-[var(--radix-popover-trigger-width)]">
				{/* The ARN in the field starts highlighted, so Enter keeps it. */}
				<Command filter={filterByKeywords} defaultValue={currentArn}>
					<CommandInput placeholder={t("settings:modelPicker.searchPlaceholder")} className="h-9" />
					{loading && (
						<div role="status" className="p-2 text-sm">
							{t("settings:providers.awsCatalogLoading")}
						</div>
					)}
					{error && (
						<div role="alert" className="p-2 text-sm text-vscode-errorForeground">
							{t("settings:providers.awsCatalogError")}
						</div>
					)}
					{models?.length === 0 && (
						<div role="status" className="p-2 text-sm">
							{t("settings:providers.awsCatalogEmpty")}
						</div>
					)}
					<CommandList>
						{!!models?.length && <CommandEmpty>{t("settings:modelPicker.noMatchFound")}</CommandEmpty>}
						{groups.map(({ kind, options }) => (
							<CommandGroup
								key={kind}
								heading={t(`settings:providers.awsCatalogKinds.${kind}`, {
									region: apiConfiguration.awsRegion,
								})}>
								{options.map(({ arn, name, regions }) => (
									<CommandItem
										key={arn}
										value={arn}
										aria-checked={arn === currentArn}
										keywords={[name, arn.split("/").pop() ?? arn]}
										onSelect={() => {
											onSelect(arn)
											onOpenChange(false)
										}}>
										{/* Block elements keep a space between the name and the regions in the accessible name. */}
										<div className="min-w-0">
											<div className="truncate" title={arn}>
												{name}
											</div>
											{!!regions?.length && (
												<div className="text-xs text-vscode-descriptionForeground">
													{regions.join(", ")}
												</div>
											)}
										</div>
										<Check
											aria-hidden
											className={cn("ml-auto size-4 shrink-0", arn !== currentArn && "opacity-0")}
										/>
									</CommandItem>
								))}
							</CommandGroup>
						))}
					</CommandList>
					{/* The requirements below also explain why the list stays empty without IAM credentials or a profile. */}
					<div className="p-2 text-xs text-vscode-descriptionForeground border-t border-vscode-dropdown-border">
						{t("settings:providers.awsCatalogDescription")}
					</div>
				</Command>
			</PopoverContent>
		</Popover>
	)
}
