import { HTMLAttributes } from "react"
import { VSCodeCheckbox, VSCodeDropdown, VSCodeOption, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"

import type { Experiments, ImageGenerationProvider, ProviderSettings, ProviderSettingsEntry } from "@roo-code/types"

import { EXPERIMENT_IDS, experimentConfigsMap } from "@roo/experiments"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@src/lib/utils"

import { SetCachedStateField, SetExperimentEnabled } from "./types"
import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"
import { ExperimentalFeature } from "./ExperimentalFeature"
import { ImageGenerationSettings } from "./ImageGenerationSettings"
import { CustomToolsSettings } from "./CustomToolsSettings"

type ExperimentalSettingsProps = HTMLAttributes<HTMLDivElement> & {
	experiments: Experiments
	setExperimentEnabled: SetExperimentEnabled
	apiConfiguration: ProviderSettings
	setApiConfigurationField?: unknown
	imageGenerationProvider?: ImageGenerationProvider
	openRouterImageApiKey?: string
	openRouterImageGenerationSelectedModel?: string
	setImageGenerationProvider?: (provider: ImageGenerationProvider) => void
	setOpenRouterImageApiKey?: (apiKey: string) => void
	setImageGenerationSelectedModel?: (model: string) => void
	webSearchProvider?: "duckduckgo" | "tavily" | "brave"
	webSearchApiKey?: string
	subagentApiConfigName?: string
	autoMemoryEnabled?: boolean
	lifecycleHooksJson?: string
	listApiConfigMeta?: ProviderSettingsEntry[]
	setCachedStateField?: SetCachedStateField<
		"webSearchProvider" | "webSearchApiKey" | "subagentApiConfigName" | "autoMemoryEnabled" | "lifecycleHooksJson"
	>
}

export const ExperimentalSettings = ({
	experiments,
	setExperimentEnabled,
	apiConfiguration: _apiConfiguration,
	setApiConfigurationField: _setApiConfigurationField,
	imageGenerationProvider,
	openRouterImageApiKey,
	openRouterImageGenerationSelectedModel,
	setImageGenerationProvider,
	setOpenRouterImageApiKey,
	setImageGenerationSelectedModel,
	webSearchProvider = "duckduckgo",
	webSearchApiKey = "",
	subagentApiConfigName = "",
	autoMemoryEnabled = true,
	lifecycleHooksJson = "",
	listApiConfigMeta = [],
	setCachedStateField,
	className,
	...props
}: ExperimentalSettingsProps) => {
	const { t } = useAppTranslation()

	return (
		<div className={cn("flex flex-col gap-2", className)} {...props}>
			<SectionHeader>{t("settings:sections.experimental")}</SectionHeader>

			<Section>
				{Object.entries(experimentConfigsMap)
					.filter(([key]) => key in EXPERIMENT_IDS)
					.filter(([, config]) => config.showInSettings !== false)
					.map((config) => {
						// Use the same translation key pattern as ExperimentalFeature
						const experimentKey = config[0]
						const label = t(`settings:experimental.${experimentKey}.name`)

						if (
							config[0] === "IMAGE_GENERATION" &&
							setImageGenerationProvider &&
							setOpenRouterImageApiKey &&
							setImageGenerationSelectedModel
						) {
							return (
								<SearchableSetting
									key={config[0]}
									settingId={`experimental-${config[0].toLowerCase()}`}
									section="experimental"
									label={label}>
									<ImageGenerationSettings
										enabled={experiments[EXPERIMENT_IDS.IMAGE_GENERATION] ?? false}
										onChange={(enabled) =>
											setExperimentEnabled(EXPERIMENT_IDS.IMAGE_GENERATION, enabled)
										}
										imageGenerationProvider={imageGenerationProvider}
										openRouterImageApiKey={openRouterImageApiKey}
										openRouterImageGenerationSelectedModel={openRouterImageGenerationSelectedModel}
										setImageGenerationProvider={setImageGenerationProvider}
										setOpenRouterImageApiKey={setOpenRouterImageApiKey}
										setImageGenerationSelectedModel={setImageGenerationSelectedModel}
									/>
								</SearchableSetting>
							)
						}
						if (config[0] === "CUSTOM_TOOLS") {
							return (
								<SearchableSetting
									key={config[0]}
									settingId={`experimental-${config[0].toLowerCase()}`}
									section="experimental"
									label={label}>
									<CustomToolsSettings
										enabled={experiments[EXPERIMENT_IDS.CUSTOM_TOOLS] ?? false}
										onChange={(enabled) =>
											setExperimentEnabled(EXPERIMENT_IDS.CUSTOM_TOOLS, enabled)
										}
									/>
								</SearchableSetting>
							)
						}
						return (
							<SearchableSetting
								key={config[0]}
								settingId={`experimental-${config[0].toLowerCase()}`}
								section="experimental"
								label={label}>
								<ExperimentalFeature
									experimentKey={config[0]}
									enabled={
										experiments[EXPERIMENT_IDS[config[0] as keyof typeof EXPERIMENT_IDS]] ?? false
									}
									onChange={(enabled) =>
										setExperimentEnabled(
											EXPERIMENT_IDS[config[0] as keyof typeof EXPERIMENT_IDS],
											enabled,
										)
									}
								/>
							</SearchableSetting>
						)
					})}
			</Section>

			{setCachedStateField && (
				<Section>
					<SearchableSetting
						settingId="experimental-auto-memory"
						section="experimental"
						label={t("settings:experimental.autoMemory.name")}>
						<div className="flex flex-col gap-1">
							<VSCodeCheckbox
								checked={autoMemoryEnabled !== false}
								onChange={(e: unknown) => {
									const target = (e as { target?: { checked?: boolean } })?.target
									setCachedStateField("autoMemoryEnabled", Boolean(target?.checked))
								}}>
								<span className="font-medium">{t("settings:experimental.autoMemory.name")}</span>
							</VSCodeCheckbox>
							<div className="text-xs text-vscode-descriptionForeground">
								{t("settings:experimental.autoMemory.description")}
							</div>
						</div>
					</SearchableSetting>

					<SearchableSetting
						settingId="experimental-web-search"
						section="experimental"
						label={t("settings:experimental.webSearch.name")}>
						<div className="flex flex-col gap-2">
							<span className="font-medium">{t("settings:experimental.webSearch.name")}</span>
							<VSCodeDropdown
								value={webSearchProvider}
								onChange={(e: unknown) => {
									const val = (e as { target?: { value?: string } })?.target?.value
									if (val === "duckduckgo" || val === "tavily" || val === "brave") {
										setCachedStateField("webSearchProvider", val)
									}
								}}
								className="w-full">
								<VSCodeOption value="duckduckgo">
									{t("settings:experimental.webSearch.duckduckgo")}
								</VSCodeOption>
								<VSCodeOption value="tavily">
									{t("settings:experimental.webSearch.tavily")}
								</VSCodeOption>
								<VSCodeOption value="brave">{t("settings:experimental.webSearch.brave")}</VSCodeOption>
							</VSCodeDropdown>
							{webSearchProvider !== "duckduckgo" && (
								<VSCodeTextField
									type="password"
									value={webSearchApiKey}
									onInput={(e: unknown) => {
										const val = (e as { target?: { value?: string } })?.target?.value ?? ""
										setCachedStateField("webSearchApiKey", val)
									}}
									placeholder={t("settings:experimental.webSearch.apiKeyPlaceholder")}
									className="w-full"
								/>
							)}
						</div>
					</SearchableSetting>

					<SearchableSetting
						settingId="experimental-subagent-profile"
						section="experimental"
						label={t("settings:experimental.subagentProfile.name")}>
						<div className="flex flex-col gap-1.5">
							<span className="font-medium">{t("settings:experimental.subagentProfile.name")}</span>
							<VSCodeDropdown
								value={subagentApiConfigName}
								onChange={(e: unknown) => {
									const val = (e as { target?: { value?: string } })?.target?.value ?? ""
									setCachedStateField("subagentApiConfigName", val)
								}}
								className="w-full">
								<VSCodeOption value="">
									{t("settings:experimental.subagentProfile.inherit")}
								</VSCodeOption>
								{listApiConfigMeta.map((profile) => (
									<VSCodeOption key={profile.id} value={profile.name}>
										{profile.name}
									</VSCodeOption>
								))}
							</VSCodeDropdown>
							<div className="text-xs text-vscode-descriptionForeground">
								{t("settings:experimental.subagentProfile.description")}
							</div>
						</div>
					</SearchableSetting>

					<SearchableSetting
						settingId="experimental-lifecycle-hooks"
						section="experimental"
						label={t("settings:experimental.lifecycleHooks.name")}>
						<div className="flex flex-col gap-1.5">
							<span className="font-medium">{t("settings:experimental.lifecycleHooks.name")}</span>
							<textarea
								rows={3}
								value={lifecycleHooksJson}
								onChange={(e) => setCachedStateField("lifecycleHooksJson", e.target.value)}
								placeholder={'{"afterFileEdit": ["pnpm lint"]}'}
								className="w-full rounded border border-vscode-input-border bg-vscode-input-background p-2 font-mono text-xs text-vscode-input-foreground"
							/>
							<div className="text-xs text-vscode-descriptionForeground">
								{t("settings:experimental.lifecycleHooks.description")}
							</div>
						</div>
					</SearchableSetting>
				</Section>
			)}
		</div>
	)
}
