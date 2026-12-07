// npx vitest src/core/config/__tests__/ProviderSettingsSelectionOrder.spec.ts
//
// Issue #2778: no cross-instance ordering between a profile activation and the
// removal of the profile it selects. Two ProviderSettingsManager instances share
// one secret store, like several ClineProvider instances in one window: the
// manager write queue is static, so it serializes them. Separate windows are
// separate processes; there every whole-document write re-reads the store, which
// keeps the at-rest selection live. The invariant under test: the persisted
// currentApiConfigName always names a profile that is still in apiConfigs after
// every settled operation.
// Mirrors docs/architecture/tla/ProfileSelectionOrder.tla (invariant NoDangling).

import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"

import { makeExtensionContext } from "../../../test-utils/vscode"

import { ProviderSettingsManager, ProviderProfiles } from "../ProviderSettingsManager"

// export() builds an API handler per profile; these tests never call it. The mock
// keeps this suite isolated from the real api module graph, matching
// ProviderSettingsManager.spec.ts.
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(() => ({
		dispose: vi.fn(),
	})),
}))

interface SharedSecrets {
	secrets: {
		get: (key: string) => Promise<string | undefined>
		store: (key: string, value: string) => Promise<void>
		delete: (key: string) => Promise<void>
	}
	read: () => ProviderProfiles | undefined
	holdNextGet: () => () => void
}

function makeSharedSecrets(): SharedSecrets {
	let content: string | undefined = undefined
	let heldWait: Promise<void> | undefined = undefined

	const secrets = {
		get: vi.fn(async (_key: string): Promise<string | undefined> => {
			if (heldWait) {
				const wait = heldWait
				heldWait = undefined
				await wait
			}
			return content
		}),
		store: vi.fn(async (_key: string, value: string): Promise<void> => {
			content = value
		}),
		delete: vi.fn(async (_key: string): Promise<void> => {
			content = undefined
		}),
	}

	return {
		secrets: secrets as unknown as SharedSecrets["secrets"],
		read: () => (content === undefined ? undefined : (JSON.parse(content) as ProviderProfiles)),
		// Parks the first get() call after arming until the returned release runs.
		holdNextGet: () => {
			let release!: () => void
			heldWait = new Promise<void>((resolve) => {
				release = resolve
			})
			return release
		},
	}
}

function makeManager(store: SharedSecrets): ProviderSettingsManager {
	const base = makeExtensionContext()
	return new ProviderSettingsManager(makeExtensionContext({ secrets: { ...base.secrets, ...store.secrets } }))
}

async function seedProfiles(manager: ProviderSettingsManager, names: string[]): Promise<void> {
	for (const name of names) {
		await manager.saveConfig(name, {
			id: `id-${name}`,
			apiProvider: providerIdentifiers.anthropic,
		} as unknown as ProviderSettings)
	}
}

function expectLiveSelection(store: SharedSecrets): void {
	const profiles = store.read()
	expect(profiles).toBeDefined()
	const current = profiles?.currentApiConfigName
	expect(current).toBeDefined()
	// Own-key check: a name like "constructor" must not read Object.prototype.
	expect(Object.hasOwn(profiles?.apiConfigs ?? {}, current as string)).toBe(true)
}

describe("ProviderSettingsManager selection ordering (issue 2778)", () => {
	let store: SharedSecrets
	let managerA: ProviderSettingsManager
	let managerB: ProviderSettingsManager

	beforeEach(async () => {
		store = makeSharedSecrets()
		managerA = makeManager(store)
		managerB = makeManager(store)
		// Both constructors fire initialize() without awaiting; each listConfig
		// call queues behind its own manager's initialize, so both have settled.
		await managerA.listConfig()
		await managerB.listConfig()
	})

	it("serializes a held activation against a removal and keeps the selection live", async () => {
		await seedProfiles(managerA, ["p", "q"])

		const release = store.holdNextGet()
		// Instance B starts an activation of "p"; its read is held inside the
		// store so the test controls when it completes. On the unfixed manager
		// each instance had its own queue and the activation spanned two turns,
		// so A's removal interleaved between B's read turn and B's commit turn
		// and the stale commit dangled the selection. After the fix the static
		// queue serializes the two turns: this test pins that order and the
		// live selection it leaves.
		const activation = managerB.activateProfile({ name: "p" })
		// Instance A removes "p"; it queues behind B's held turn.
		const removal = managerA.deleteConfig("p")
		release()

		await expect(activation).resolves.toMatchObject({ name: "p" })
		await removal
		expectLiveSelection(store)
	})

	it("re-points the selection in the same commit when a removal takes the selected profile", async () => {
		await seedProfiles(managerA, ["p", "q"])
		await managerA.activateProfile({ name: "p" })
		expectLiveSelection(store)

		await managerA.deleteConfig("p")
		expectLiveSelection(store)
	})

	it.each([
		{ by: "name", params: { name: "missing" }, message: "Config with name 'missing' not found" },
		{ by: "id", params: { id: "missing-id" }, message: "Config with ID 'missing-id' not found" },
		// Absent but inherited: only an own-key check rejects this name.
		{
			by: "prototype-key name",
			params: { name: "constructor" },
			message: "Config with name 'constructor' not found",
		},
	])("rejects an activation of a missing profile by $by without touching the store", async ({ params, message }) => {
		await seedProfiles(managerA, ["p", "q"])
		await managerA.activateProfile({ name: "p" })
		const before = store.read()

		await expect(managerB.activateProfile(params)).rejects.toThrow(`Failed to activate profile: ${message}`)

		// A failed activation must not commit anything: the document is byte-identical.
		expect(store.read()).toStrictEqual(before)
	})

	it("re-points the selection when a profile named like a prototype key is removed", async () => {
		await seedProfiles(managerA, ["p", "q", "constructor"])
		await managerA.activateProfile({ name: "constructor" })
		expectLiveSelection(store)

		// "constructor" reads Object.prototype through the parse round trip, so an
		// inherited-key check would skip the re-point and store a dead selection.
		await managerA.deleteConfig("constructor")
		expectLiveSelection(store)
	})

	it("keeps the selection live when a cloud sync removes the selected profile", async () => {
		await seedProfiles(managerA, ["p", "q"])

		// Sync "p" in as a cloud-managed profile and select it.
		await managerA.syncCloudProfiles(
			{
				p: { id: "id-p", apiProvider: providerIdentifiers.anthropic } as unknown as ProviderSettings & {
					id: string
				},
			},
			"p",
		)
		await managerA.activateProfile({ name: "p" })
		expectLiveSelection(store)

		// The cloud no longer reports "p", so the sync removes it.
		await managerA.syncCloudProfiles({}, undefined)
		expectLiveSelection(store)
	})

	it.each([1, 2, 3])("holds the live-selection invariant across a seeded op walk %#", async (seed: number) => {
		await seedProfiles(managerA, ["p", "q", "r"])

		let state = seed
		const random = () => {
			state = (state * 1103515245 + 12345) % 2147483648
			return state / 2147483648
		}

		const violations: string[] = []
		for (let step = 0; step < 30; step++) {
			const profiles = store.read()
			const names = Object.keys(profiles?.apiConfigs ?? {})
			const remove = random() < 0.5 && names.length > 1
			const target = names[Math.floor(random() * names.length)]

			if (remove) {
				await managerA.deleteConfig(target)
			} else {
				await managerB.activateProfile({ name: target })
			}

			const after = store.read()
			if (!after?.currentApiConfigName || !Object.hasOwn(after.apiConfigs, after.currentApiConfigName)) {
				violations.push(`step ${step}: ${remove ? "delete" : "activate"} ${target} left a dead selection`)
			}
		}

		expect(violations).toStrictEqual([])
	})
})
