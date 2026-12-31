import { writeFileSync } from "node:fs"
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
			await writeFile(join(directory, "revision.json"), JSON.stringify({ catalogKey: "catalog", revision }))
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

it("does not import again after reset or missing metadata with an existing secret", async () => {
	const directory = await mkdtemp(join(tmpdir(), "provider-provision-"))
	try {
		let persisted: string | undefined
		const store = vi.fn(async (_key: string, raw: string) => {
			persisted = raw
		})
		const open = () => new ProviderCatalogStore(directory, { get: async () => persisted, store }, "catalog")
		const prepare = vi.fn(() => ({ ...catalog, version: 1 as const }))
		store.mockRejectedValueOnce(new Error("Interrupted migration"))
		await expect(open().provision(prepare)).rejects.toThrow("Interrupted migration")
		await expect(open().read()).rejects.toBeInstanceOf(ProviderCatalogConflict)
		expect(store).toHaveBeenCalledOnce()
		await open().reset()
		expect((await open().read()).catalog.profiles).toEqual({})
		await rm(join(directory, "revision.json"))
		await expect(open().open(prepare)).rejects.toBeInstanceOf(ProviderCatalogConflict)
		expect(store).toHaveBeenCalledTimes(2)
		expect(prepare).toHaveBeenCalledOnce()
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

it.each([false, true])("recovers only a first write with a missing acknowledgement (stored: %s)", async (stored) => {
	const directory = await mkdtemp(join(tmpdir(), "provider-initialization-"))
	try {
		let persisted: string | undefined
		const store = vi.fn(async (_key: string, raw: string) => {
			persisted = raw
		})
		store.mockImplementationOnce(async (_key, raw) => {
			if (stored) persisted = raw
			throw new Error("Interrupted migration")
		})
		const open = () => new ProviderCatalogStore(directory, { get: async () => persisted, store }, "catalog")
		const prepare = vi.fn(() => ({ ...catalog, version: 1 as const }))
		await expect(open().open(prepare)).rejects.toThrow("Interrupted migration")
		await expect(open().read()).rejects.toBeInstanceOf(ProviderCatalogConflict)
		expect((await open().open(prepare)).catalog.selectedId).toBe("a")
		expect(prepare).toHaveBeenCalledTimes(stored ? 1 : 2)

		await open().reset()
		persisted = undefined
		await expect(open().open(prepare)).rejects.toBeInstanceOf(ProviderCatalogConflict)
		expect(prepare).toHaveBeenCalledTimes(stored ? 1 : 2)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

it("recovers an interrupted metadata replacement and rejects a changed reservation at commit", async () => {
	const directory = await mkdtemp(join(tmpdir(), "provider-reservation-"))
	try {
		const store = vi.fn(async (_key: string, _raw: string) => {})
		const reader = new ProviderCatalogStore(
			directory,
			{ get: async () => JSON.stringify(catalog), store },
			"catalog",
		)
		await writeFile(
			join(directory, ".revision.json.bak_interrupted.tmp"),
			JSON.stringify({ catalogKey: "catalog", revision }),
		)
		expect((await reader.read()).catalog.revision).toBe(revision)
		await expect(
			reader.update(revision, (current) => {
				writeFileSync(
					join(directory, "revision.json"),
					JSON.stringify({ catalogKey: "catalog", revision: "00000000-0000-4000-8000-000000000002" }),
				)
				return current
			}),
		).rejects.toBeInstanceOf(ProviderCatalogConflict)
		expect(store).not.toHaveBeenCalled()
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

it("does not use a host reservation for a different secret even when revisions match", async () => {
	const directory = await mkdtemp(join(tmpdir(), "provider-binding-"))
	try {
		await writeFile(join(directory, "revision.json"), JSON.stringify({ catalogKey: "other", revision }))
		const get = vi.fn(async () => JSON.stringify(catalog))
		const store = vi.fn(async () => {})
		const catalogStore = new ProviderCatalogStore(directory, { get, store }, "catalog")
		await expect(catalogStore.read()).rejects.toBeInstanceOf(ProviderCatalogConflict)
		await expect(catalogStore.reset()).rejects.toBeInstanceOf(ProviderCatalogConflict)
		expect(get).not.toHaveBeenCalled()
		expect(store).not.toHaveBeenCalled()
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

it("reads legacy data once when two windows try to migrate the same catalog", async () => {
	const directory = await mkdtemp(join(tmpdir(), "provider-migrate-"))
	try {
		let persisted: string | undefined
		const secrets = {
			get: async () => persisted,
			store: async (_key: string, raw: string) => {
				persisted = raw
			},
		}
		const prepare = vi.fn(async () => ({ ...catalog, version: 1 as const }))
		const first = new ProviderCatalogStore(directory, secrets, "catalog")
		const second = new ProviderCatalogStore(directory, secrets, "catalog")
		const results = await Promise.allSettled([first.provision(prepare), second.provision(prepare)])
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
		expect(prepare).toHaveBeenCalledOnce()
		expect((await second.read()).catalog.selectedId).toBe("a")
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

it("invalidates the synchronous projection before refreshing an external secret change", async () => {
	const directory = await mkdtemp(join(tmpdir(), "catalog-snapshot-"))
	try {
		let persisted: string | undefined
		const secrets = {
			get: async () => persisted,
			store: async (_key: string, raw: string) => {
				persisted = raw
			},
		}
		const reader = new ProviderCatalogStore(directory, secrets, "catalog")
		const writer = new ProviderCatalogStore(directory, secrets, "catalog")
		await reader.open(() => ({ ...catalog, version: 1 }))
		expect(reader.getSnapshot()?.active?.settings.apiKey).toBe("dummy")
		let notify: (event: { key: string }) => void = () => {}
		const subscription = reader.watch((listener) => {
			notify = listener
			return { dispose: vi.fn() }
		})
		try {
			await writer.reset()
			notify({ key: "other" })
			expect(reader.getSnapshot()?.active?.settings.apiKey).toBe("dummy")
			notify({ key: "catalog" })
			expect(reader.getSnapshot()).toBeUndefined()
			await vi.waitFor(() => expect(reader.getSnapshot()?.catalog.profiles).toEqual({}))
		} finally {
			subscription.dispose()
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
