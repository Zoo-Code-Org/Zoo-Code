import { HTMLAttributes } from "react"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import {
	DEFAULT_MAX_CONCURRENT_SUBAGENTS,
	DEFAULT_SUBAGENT_MAX_TURNS,
	MAX_CONCURRENT_SUBAGENTS,
	MAX_SUBAGENT_MAX_TURNS,
	MIN_CONCURRENT_SUBAGENTS,
	UNLIMITED_SUBAGENT_MAX_TURNS,
} from "@roo-code/types"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { Slider } from "@/components/ui"

import { SetCachedStateField } from "./types"
import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"

type SubagentSettingsProps = HTMLAttributes<HTMLDivElement> & {
	subagentsEnabled?: boolean
	maxConcurrentSubagents?: number
	defaultSubagentMaxTurns?: number
	setCachedStateField: SetCachedStateField<"subagentsEnabled" | "maxConcurrentSubagents" | "defaultSubagentMaxTurns">
	/** Render the settings as sibling rows of another section, without a top-level header or wrapper. */
	embedded?: boolean
}

export const SubagentSettings = ({
	subagentsEnabled,
	maxConcurrentSubagents,
	defaultSubagentMaxTurns,
	setCachedStateField,
	embedded = false,
	...props
}: SubagentSettingsProps) => {
	const { t } = useAppTranslation()

	// Separation between rows matches the surrounding section: the embedded
	// case inherits the parent Section's gap, so no per-row margin is needed.
	const rowGap = embedded ? "" : "mt-4"

	const currentMaxTurns = defaultSubagentMaxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS
	const isUnlimited = currentMaxTurns === UNLIMITED_SUBAGENT_MAX_TURNS

	const rows = [
		<SearchableSetting
			key="enable"
			settingId="subagents-enable"
			section="experimental"
			label={t("settings:subagents.enable.label")}>
			<VSCodeCheckbox
				checked={subagentsEnabled ?? false}
				onChange={(e) => {
					setCachedStateField("subagentsEnabled", (e.target as HTMLInputElement).checked)
				}}>
				<span className="font-medium">{t("settings:subagents.enable.label")}</span>
			</VSCodeCheckbox>
			<div className="text-vscode-descriptionForeground text-sm mt-1">
				{t("settings:subagents.enable.description")}
			</div>
		</SearchableSetting>,
		<SearchableSetting
			key="concurrency"
			settingId="subagents-concurrency"
			section="experimental"
			label={t("settings:subagents.concurrency.label")}
			className={rowGap}>
			<label className="block text-sm font-medium mb-2">{t("settings:subagents.concurrency.label")}</label>
			<div className="flex items-center gap-2">
				<Slider
					min={MIN_CONCURRENT_SUBAGENTS}
					max={MAX_CONCURRENT_SUBAGENTS}
					step={1}
					value={[maxConcurrentSubagents ?? DEFAULT_MAX_CONCURRENT_SUBAGENTS]}
					onValueChange={([value]) => {
						setCachedStateField("maxConcurrentSubagents", value)
					}}
					className="flex-1"
					data-testid="subagent-concurrency-slider"
				/>
				<span className="w-12 text-center">{maxConcurrentSubagents ?? DEFAULT_MAX_CONCURRENT_SUBAGENTS}</span>
			</div>
			<div className="text-vscode-descriptionForeground text-sm mt-1">
				{t("settings:subagents.concurrency.description")}
			</div>
		</SearchableSetting>,
		<SearchableSetting
			key="maxTurns"
			settingId="subagents-max-turns"
			section="experimental"
			label={t("settings:subagents.maxTurns.label")}
			className={rowGap}>
			<label className="block text-sm font-medium mb-2">{t("settings:subagents.maxTurns.label")}</label>
			<div className="flex items-center gap-2">
				<Slider
					min={UNLIMITED_SUBAGENT_MAX_TURNS}
					max={MAX_SUBAGENT_MAX_TURNS}
					step={1}
					value={[currentMaxTurns]}
					onValueChange={([value]) => {
						setCachedStateField("defaultSubagentMaxTurns", value)
					}}
					className="flex-1"
					data-testid="subagent-max-turns-slider"
				/>
				<span className="w-12 text-center">{isUnlimited ? "∞" : currentMaxTurns}</span>
			</div>
			<div className="text-vscode-descriptionForeground text-sm mt-1">
				{t("settings:subagents.maxTurns.description")}
			</div>
		</SearchableSetting>,
	]

	// The concurrency and max-turn sub-options only appear when subagents are enabled.
	const visibleRows = subagentsEnabled ? rows : rows.slice(0, 1)

	return (
		<div {...props}>
			{/* Embedded: rows render as siblings of the surrounding section's rows. */}
			{embedded ? (
				<div className="flex flex-col gap-4">{visibleRows}</div>
			) : (
				<>
					<SectionHeader>{t("settings:sections.subagents")}</SectionHeader>
					<Section>{visibleRows}</Section>
				</>
			)}
		</div>
	)
}
