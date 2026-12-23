import type { ProviderSettings } from "@roo-code/types"
import type { ContextProxy } from "../core/config/ContextProxy"
import { pickActiveProviderValues } from "../core/config/activeProviderSettings"

/** Select a complete test profile through the production mutation fence. */
export function replaceProviderSettings(proxy: ContextProxy, values: ProviderSettings, name?: string) {
	const snapshot = pickActiveProviderValues(values)
	return proxy.withProviderSettingsMutation((commit) => commit(snapshot, name), {
		kind: "select",
		name: name ?? proxy.getGlobalState("currentApiConfigName") ?? "default",
		profile: snapshot,
	})
}
