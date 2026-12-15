import type { SerializedCustomToolDefinition } from "@roo-code/types"

import type { ClineProvider } from "./ClineProvider"

// The settings view shows the last posted error until another post replaces it.
const shownErrors = new WeakMap<ClineProvider, string | undefined>()

export async function postCustomToolsResult(
	provider: ClineProvider,
	tools: SerializedCustomToolDefinition[],
	error: string | undefined,
	{ onlyIfChanged = false } = {},
): Promise<void> {
	if (onlyIfChanged && shownErrors.get(provider) === error) return
	shownErrors.set(provider, error)
	await provider.postMessageToWebview({ type: "customToolsResult", tools, error })
}
