import type { ProviderSettings, TaskProviderTuning } from "@roo-code/types"

export type TaskExecutionContext = {
	mode: string
	apiConfigName: string | undefined
	apiConfigId?: string
	usesInlineProvider?: boolean
	providerTuning?: TaskProviderTuning
	apiConfiguration: ProviderSettings
}

export type SavedModeProfile = {
	name?: string
	id?: string
	apiConfiguration: ProviderSettings
}

export function selectHandoffExecutionContext(
	parent: TaskExecutionContext,
	requestedMode: string,
	parentMode: string,
	lockApiConfigAcrossModes: boolean,
	savedModeProfile?: SavedModeProfile,
): TaskExecutionContext {
	if (
		!parent.usesInlineProvider &&
		requestedMode !== parentMode &&
		!lockApiConfigAcrossModes &&
		savedModeProfile?.apiConfiguration.apiProvider
	) {
		return {
			mode: requestedMode,
			apiConfigName: savedModeProfile.name,
			apiConfigId: savedModeProfile.id,
			apiConfiguration: structuredClone(savedModeProfile.apiConfiguration),
		}
	}

	return {
		mode: requestedMode,
		apiConfigName: parent.apiConfigName,
		apiConfigId: parent.apiConfigId,
		usesInlineProvider: parent.usesInlineProvider,
		providerTuning: parent.providerTuning,
		apiConfiguration: structuredClone(parent.apiConfiguration),
	}
}

export function getEffectiveTaskApiConfiguration(
	apiConfiguration: ProviderSettings,
	handoffExecutionContext?: TaskExecutionContext,
): ProviderSettings {
	return handoffExecutionContext?.apiConfiguration ?? apiConfiguration
}
