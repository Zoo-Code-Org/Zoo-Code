import { useState } from "react"

import type { Experiments } from "@roo-code/types"

import { EXPERIMENT_IDS, experimentDefault } from "@roo/experiments"

import { ExperimentalSettings } from "../ExperimentalSettings"
import { AppProviders } from "../../../../playwright/AppProviders"

export function ExperimentalSettingsStory() {
	const [experiments, setExperiments] = useState<Experiments>({
		...experimentDefault,
		[EXPERIMENT_IDS.DYNAMIC_THINKING_EFFORT]: true,
	})

	// The subagent section renders only with a cached-state setter; a live value
	// keeps the screenshot deterministic and shows the enabled controls.
	const [subagentsEnabled, setSubagentsEnabled] = useState(true)
	const [maxConcurrentSubagents, setMaxConcurrentSubagents] = useState(3)
	const [defaultSubagentMaxTurns, setDefaultSubagentMaxTurns] = useState(12)

	return (
		<AppProviders>
			<div
				data-testid="experimental-settings-story"
				className="w-[488px] max-w-full rounded-lg border border-vscode-panel-border bg-vscode-editor-background p-4 text-vscode-editor-foreground">
				<ExperimentalSettings
					experiments={experiments}
					apiConfiguration={{}}
					setExperimentEnabled={(id, enabled) => setExperiments((current) => ({ ...current, [id]: enabled }))}
					subagentsEnabled={subagentsEnabled}
					maxConcurrentSubagents={maxConcurrentSubagents}
					defaultSubagentMaxTurns={defaultSubagentMaxTurns}
					setCachedStateField={(field, value) => {
						if (field === "subagentsEnabled") {
							setSubagentsEnabled(Boolean(value))
						}
						if (field === "maxConcurrentSubagents") {
							setMaxConcurrentSubagents(Number(value))
						}
						if (field === "defaultSubagentMaxTurns") {
							setDefaultSubagentMaxTurns(Number(value))
						}
					}}
				/>
			</div>
		</AppProviders>
	)
}
