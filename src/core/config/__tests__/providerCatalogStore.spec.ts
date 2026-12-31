import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { providerIdentifiers } from "@roo-code/types"

import type { ProviderCatalog } from "../providerCatalog"
import { ProviderCatalogConflict, ProviderCatalogStore } from "../providerCatalogStore"

const revision = "00000000-0000-4000-8000-000000000001"
const catalog = {
	version: 1,
	revision,
	selectedId: "a",
	profiles: { A: { id: "a", apiProvider: providerIdentifiers.anthropic, apiKey: "dummy" } },
}

it.each(["acknowledged", "failed", "lost acknowledgement"] as const)(
	"refuses stale writes after a %s reset",
	async (outcome) => {
		const directory = await mkdtemp(join(tmpdir(), "provider-catalog-"))
		try {
			const stale = JSON.stringify(catalog)
			let persisted = stale
			const store = vi.fn(async (_key: string, raw: string) => {
				if (outcome !== "failed") persisted = raw
				if (outcome !== "acknowledged") throw new Error(outcome)
			})
			const resetter = new ProviderCatalogStore(directory, { get: async () => persisted, store }, "catalog")
			const peer = new ProviderCatalogStore(directory, { get: async () => stale, store }, "catalog")
			await writeFile(join(directory, "revision.json"), JSON.stringify({ revision }))
			expect((await peer.read()).active?.settings.apiKey).toBe("dummy")
			if (outcome === "acknowledged") await resetter.reset()
			else await expect(resetter.reset()).rejects.toThrow(outcome)
			const mutate = vi.fn((current: ProviderCatalog) => current)
			await expect(peer.update(revision, mutate)).rejects.toBeInstanceOf(ProviderCatalogConflict)
			await expect(peer.read()).rejects.toBeInstanceOf(ProviderCatalogConflict)
			expect(mutate).not.toHaveBeenCalled()
			expect(store).toHaveBeenCalledOnce()
			if (outcome === "failed") {
				await expect(resetter.read()).rejects.toBeInstanceOf(ProviderCatalogConflict)
				store.mockImplementationOnce(async (_key, raw) => {
					persisted = raw
				})
				await resetter.reset()
			}
			expect((await resetter.read()).catalog.profiles).toEqual({})
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)
