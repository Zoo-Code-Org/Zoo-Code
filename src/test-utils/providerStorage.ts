import type { ExtensionContext } from "vscode"

/** Fresh mechanical lock and revision doubles for one isolated unit suite. */
export function makeProviderStorageMock() {
	const revisions = new WeakMap<ExtensionContext, { version: 1; revision: string; namespace: string }>()
	return {
		readProviderRevision: async (context: ExtensionContext) => revisions.get(context),
		reserveProviderRevision: async (context: ExtensionContext, revision: string, namespace: string) => {
			revisions.set(context, { version: 1, revision, namespace })
		},
	}
}
