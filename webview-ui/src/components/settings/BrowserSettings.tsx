import { type FormEvent, HTMLAttributes } from "react"
import { Compass } from "lucide-react"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { BROWSER_VIEWPORT_SIZES, DEFAULT_BROWSER_SETTINGS, type BrowserViewportSize } from "@roo-code/types"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui"

import { SetCachedStateField } from "./types"
import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"

const VIEWPORT_OPTIONS = [
	{ value: "1280x800", labelKey: "settings:browser.viewport.options.largeDesktop" },
	{ value: "1440x900", labelKey: "settings:browser.viewport.options.wideDesktop" },
	{ value: "1024x768", labelKey: "settings:browser.viewport.options.smallDesktop" },
	{ value: "900x600", labelKey: "settings:browser.viewport.options.compact" },
] as const

const isCheckboxTarget = (target: EventTarget | null): target is EventTarget & { checked: boolean } =>
	target !== null && "checked" in target && typeof target.checked === "boolean"

type BrowserSettingsProps = HTMLAttributes<HTMLDivElement> & {
	browserToolEnabled?: boolean
	browserHeadless?: boolean
	browserUseSystemChrome?: boolean
	browserViewportSize?: BrowserViewportSize
	setCachedStateField: SetCachedStateField<
		"browserToolEnabled" | "browserHeadless" | "browserUseSystemChrome" | "browserViewportSize"
	>
}

export const BrowserSettings = ({
	browserToolEnabled = DEFAULT_BROWSER_SETTINGS.browserToolEnabled,
	browserHeadless = DEFAULT_BROWSER_SETTINGS.browserHeadless,
	browserUseSystemChrome = DEFAULT_BROWSER_SETTINGS.browserUseSystemChrome,
	browserViewportSize = DEFAULT_BROWSER_SETTINGS.browserViewportSize,
	setCachedStateField,
	...props
}: BrowserSettingsProps) => {
	const { t } = useAppTranslation()

	const handleCheckboxChange =
		(field: "browserToolEnabled" | "browserHeadless" | "browserUseSystemChrome") =>
		(event: Event | FormEvent<HTMLElement>) => {
			if (isCheckboxTarget(event.target)) {
				setCachedStateField(field, event.target.checked)
			}
		}

	return (
		<div {...props}>
			<SectionHeader>
				<div className="flex items-center gap-2">
					<Compass className="w-4" />
					<div>{t("settings:sections.browser")}</div>
				</div>
			</SectionHeader>

			<Section>
				<SearchableSetting
					settingId="browser-tool-enabled"
					section="browser"
					label={t("settings:browser.enabled.label")}>
					<VSCodeCheckbox checked={browserToolEnabled} onChange={handleCheckboxChange("browserToolEnabled")}>
						<span className="font-medium">{t("settings:browser.enabled.label")}</span>
					</VSCodeCheckbox>
					<div className="text-vscode-descriptionForeground text-sm mt-1">
						{t("settings:browser.enabled.description")}
					</div>
				</SearchableSetting>

				<SearchableSetting
					settingId="browser-headless"
					section="browser"
					label={t("settings:browser.headless.label")}>
					<VSCodeCheckbox
						checked={browserHeadless}
						disabled={!browserToolEnabled}
						onChange={handleCheckboxChange("browserHeadless")}>
						<span className="font-medium">{t("settings:browser.headless.label")}</span>
					</VSCodeCheckbox>
					<div className="text-vscode-descriptionForeground text-sm mt-1">
						{t("settings:browser.headless.description")}
					</div>
				</SearchableSetting>

				<SearchableSetting
					settingId="browser-use-system-chrome"
					section="browser"
					label={t("settings:browser.useSystemChrome.label")}>
					<VSCodeCheckbox
						checked={browserUseSystemChrome}
						disabled={!browserToolEnabled}
						onChange={handleCheckboxChange("browserUseSystemChrome")}>
						<span className="font-medium">{t("settings:browser.useSystemChrome.label")}</span>
					</VSCodeCheckbox>
					<div className="text-vscode-descriptionForeground text-sm mt-1">
						{t("settings:browser.useSystemChrome.description")}
					</div>
				</SearchableSetting>

				<SearchableSetting
					settingId="browser-viewport-size"
					section="browser"
					label={t("settings:browser.viewport.label")}>
					<span className="block font-medium mb-1">{t("settings:browser.viewport.label")}</span>
					<Select
						value={browserViewportSize}
						disabled={!browserToolEnabled}
						onValueChange={(value) => {
							if ((BROWSER_VIEWPORT_SIZES as readonly string[]).includes(value)) {
								setCachedStateField("browserViewportSize", value as BrowserViewportSize)
							}
						}}>
						<SelectTrigger className="w-full" data-testid="browser-viewport-select">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{VIEWPORT_OPTIONS.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{t(option.labelKey)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<div className="text-vscode-descriptionForeground text-sm mt-1">
						{t("settings:browser.viewport.description")}
					</div>
				</SearchableSetting>
			</Section>
		</div>
	)
}
