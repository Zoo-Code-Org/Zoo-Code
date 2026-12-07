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
	// True while a get() is parked on the armed hold.
	heldRead: () => boolean
	getCallCount: () => number
}

function makeSharedSecrets(): SharedSecrets {
	let content: string | undefined = undefined
	let heldWait: Promise<void> | undefined = undefined
	let parked = false
	let getCalls = 0

	const secrets = {
		get: vi.fn(async (_key: string): Promise<string | undefined> => {
			getCalls += 1
			if (heldWait) {
				const wait = heldWait
				heldWait = undefined
				parked = true
				await wait
				parked = false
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
		heldRead: () => parked,
		getCallCount: () => getCalls,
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
		try {
			// Instance B starts an activation of "p"; the test parks its store
			// read so it observes the pending call instead of racing it. On the
			// unfixed manager each instance had its own queue and the activation
			// spanned two turns, so A's removal interleaved between B's read
			// turn and B's commit turn: the stale commit dangled the selection
			// or restored "p" after the removal.
			const activation = managerB.activateProfile({ name: "p" })
			await vi.waitFor(() => expect(store.heldRead()).toBe(true))

			// Instance A removes "p". While B's read is parked, A must not read
			// the store or settle: the shared queue holds its whole turn back.
			const removal = managerA.deleteConfig("p")
			let removalSettled = false
			void removal.then(
				() => (removalSettled = true),
				() => (removalSettled = true),
			)
			const readsBeforeRemoval = store.getCallCount()
			await new Promise((resolve) => setTimeout(resolve, 0))

			expect(store.getCallCount()).toBe(readsBeforeRemoval)
			expect(removalSettled).toBe(false)

			release()

			await expect(activation).resolves.toMatchObject({ name: "p" })
			await removal
			const after = store.read()
			// The removal wins the order: "p" is gone. A stale whole-document
			// commit from B would restore "p" here, and a removal that ran
			// before B's commit would leave the selection dangling on "p".
			expect(Object.hasOwn(after?.apiConfigs ?? {}, "p")).toBe(false)
			expectLiveSelection(store)
		} finally {
			release()
		}
	})

	it("re-points the selection in the same commit when a removal takes the selected profile", async () => {
		await seedProfiles(managerA, ["p", "q"])
		await managerA.activateProfile({ name: "p" })
		expectLiveSelection(store)

		await managerA.deleteConfig("p")
		expectLiveSelection(store)
	})

	it("preserves a live selection when a removal takes a different profile", async () => {
		// Three seeded profiles: the preserved selection "r" differs from the
		// first remaining key ("default"), so an unconditional reset-to-first
		// repair cannot pass this test.
		await seedProfiles(managerA, ["p", "q", "r"])
		await managerA.activateProfile({ name: "r" })
		expect(store.read()?.currentApiConfigName).toBe("r")

		await managerA.deleteConfig("p")

		expect(store.read()?.currentApiConfigName).toBe("r")
		expectLiveSelection(store)
	})

	it("preserves a live selection when a cloud sync removes a different profile", async () => {
		await seedProfiles(managerA, ["p", "q", "r"])
		await managerA.activateProfile({ name: "r" })

		// Publish all three to the cloud, then drop "p" from the cloud report:
		// the sync removes it and must leave the live selection on "r".
		const cloud = (id: string) =>
			({ id, apiProvider: providerIdentifiers.anthropic }) as unknown as ProviderSettings & { id: string }
		await managerA.syncCloudProfiles({ p: cloud("id-p"), q: cloud("id-q"), r: cloud("id-r") }, undefined)
		await managerA.syncCloudProfiles({ q: cloud("id-q"), r: cloud("id-r") }, undefined)

		const after = store.read()
		// The sync really removed "p"; the preservation is not a no-op pass.
		expect(Object.hasOwn(after?.apiConfigs ?? {}, "p")).toBe(false)
		expect(after?.currentApiConfigName).toBe("r")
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

	it("resolves an existing profile by id through getProfile and activates it", async () => {
		await seedProfiles(managerA, ["p", "q"])

		// The acceptance side of the id branches: a lookup through the real
		// manager resolves the profile, and the activation persists it.
		const got = await managerB.getProfile({ id: "id-q" })
		expect(got.name).toBe("q")
		expect(got.id).toBe("id-q")
		expect(got.apiProvider).toBe(providerIdentifiers.anthropic)
		// A lookup must not commit: the stored selection is unchanged.
		expect(store.read()?.currentApiConfigName).toBe("default")

		const activated = await managerB.activateProfile({ id: "id-q" })
		expect(activated.name).toBe("q")
		expect(activated.id).toBe("id-q")
		expect(store.read()?.currentApiConfigName).toBe("q")
		expectLiveSelection(store)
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

	it("repairs the selection onto an empty-named profile after a removal", async () => {
		// import() stores whole documents and the schema admits "" as a profile
		// key: a real store can hold profiles "" and "p" with the selection on
		// "p". The empty name is falsy, so a truthiness check on the fallback
		// skips the repair and keeps the removed name "p".
		await managerA.import({
			currentApiConfigName: "p",
			apiConfigs: {
				"": { id: "id-empty", apiProvider: providerIdentifiers.anthropic },
				p: { id: "id-p", apiProvider: providerIdentifiers.anthropic },
			} as unknown as ProviderProfiles["apiConfigs"],
		})

		await managerA.deleteConfig("p")

		// The only remaining profile is named "": the repair must select it.
		expect(store.read()?.currentApiConfigName).toBe("")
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
