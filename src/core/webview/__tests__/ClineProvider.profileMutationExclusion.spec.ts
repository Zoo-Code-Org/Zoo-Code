// npx vitest run --config vitest.core.config.ts core/webview/__tests__/ClineProvider.profileMutationExclusion.spec.ts
import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"

import { TelemetryService } from "@roo-code/telemetry"
import type { ProviderSettings, ProviderSettingsWithId } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { ContextProxy } from "../../config/ContextProxy"
import type { ProviderSettingsManager } from "../../config/ProviderSettingsManager"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { ClineProvider } from "../ClineProvider"

// Mock setup mirrors ClineProvider.apiHandlerRebuild.spec.ts, the proven shape for
// building live ClineProvider instances under vitest.core.config.ts.
vi.mock("fs/promises", () => ({
	mkdir: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue(""),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../utils/storage", () => ({
	getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
}))

vi.mock("p-wait-for", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("delay", () => {
	const delayFn = (_ms: number) => Promise.resolve()
	delayFn.createDelay = () => delayFn
	delayFn.reject = () => Promise.reject(new Error("Delay rejected"))
	delayFn.range = () => Promise.resolve()
	return { default: delayFn }
})

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	Disposable: { from: (...subscriptions: vscode.Disposable[]) => makeCompositeDisposable(...subscriptions) },
	Uri: {
		joinPath: vi.fn(),
		file: vi.fn(),
	},
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
			update: vi.fn(),
		}),
		onDidChangeConfiguration: vi.fn().mockImplementation(() => {
			return {
				dispose: vi.fn(),
			}
		}),
	},
	env: {
		uriScheme: "vscode",
		language: "en",
		appName: "Visual Studio Code",
	},
	ExtensionMode: {
		Production: 1,
		Development: 2,
		Test: 3,
	},
	version: "1.85.0",
}))

vi.mock("../../../utils/tts", () => ({
	setTtsEnabled: vi.fn(),
	setTtsSpeed: vi.fn(),
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(),
}))

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => {
	return {
		default: vi.fn().mockImplementation(function () {
			return {
				initializeFilePaths: vi.fn(),
				dispose: vi.fn(),
			}
		}),
	}
})

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function () {
		return {
			taskId: "test-task-id",
			api: undefined,
			abortTask: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
			emit: vi.fn(),
			setTaskApiConfigName: vi.fn(),
			updateApiConfiguration: vi.fn(),
		}
	}),
}))

vi.mock("@roo-code/cloud", () => ({
	CloudService: {
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return {
				isAuthenticated: vi.fn().mockReturnValue(false),
			}
		},
	},
	getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}))

const PROFILE_NAME = "shared-new-profile"
const PARKED_NAME = "parked-new-profile"
const SEED_PROFILE_NAME = "seed-profile"
const STORE_ROUNDS = 300

const SETTINGS_A: ProviderSettings = { apiProvider: providerIdentifiers.anthropic, apiModelId: "model-a" }
const SETTINGS_B: ProviderSettings = { apiProvider: providerIdentifiers.anthropic, apiModelId: "model-b" }
const PATCHED_SEED_MODEL_ID = "model-seed-patched"

const storedIdFor = (name: string) => `id-${name}`

type StoreCall = { tag: string; method: string; name: string }

function createDeferredGate() {
	let release: () => void = () => {}
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

/**
 * One stored provider-profile namespace shared by two views, which is the shape the host
 * produces: the sidebar and each editor tab build their own `ProviderSettingsManager` over
 * the same stored profiles. Every storage call is recorded twice, on entry and on return,
 * tagged by the view that made it, so a row can name which writer reached the store and
 * when. Each write can be parked on a gate opened by payload identity, and the read-back of
 * a name can be armed to fail once a chosen write has landed - that is how a writer is made
 * to reject after its own save succeeded.
 */
function createSharedProfileStore() {
	const records = new Map<string, ProviderSettingsWithId>()
	const entered: StoreCall[] = []
	const returned: StoreCall[] = []
	const saveGates = new Map<object, ReturnType<typeof createDeferredGate>>()
	const unreadable = new Set<string>()
	let unreadableMarker: { name: string; marker: ProviderSettings } | undefined
	let currentProfileName = "default"

	records.set("default", {
		id: storedIdFor("default"),
		apiProvider: providerIdentifiers.anthropic,
		apiModelId: "model-default",
	})
	records.set("test-config", {
		id: storedIdFor("test-config"),
		apiProvider: providerIdentifiers.anthropic,
		apiModelId: "model-test",
	})
	records.set(SEED_PROFILE_NAME, {
		id: storedIdFor(SEED_PROFILE_NAME),
		apiProvider: providerIdentifiers.anthropic,
		apiModelId: "model-seed",
	})

	const nameForId = (id: string) => Array.from(records.entries()).find(([, record]) => record.id === id)?.[0]

	const read = (name: string): ProviderSettingsWithId => {
		const record = records.get(name)
		if (!record) {
			throw new Error(`Config with name ${name} was not found`)
		}
		if (unreadable.has(name)) {
			throw new Error(`Config with name ${name} could not be read back`)
		}
		return record
	}

	const store = {
		record: (name: string) => records.get(name),
		has: (name: string) => records.has(name),
		calls: () => entered,
		enteredCall: (tag: string, method: string, name?: string) =>
			entered.some(
				(call) => call.tag === tag && call.method === method && (name === undefined || call.name === name),
			),
		returnedCallCount: (tag: string) => returned.filter((call) => call.tag === tag).length,
		deferSaveOf: (settings: ProviderSettings) => {
			saveGates.set(settings, createDeferredGate())
		},
		releaseSave: (settings: ProviderSettings) => saveGates.get(settings)?.release(),
		releaseAll: () => {
			for (const gate of saveGates.values()) {
				gate.release()
			}
		},
		armReadBackFailureAfter: (name: string, marker: ProviderSettings) => {
			unreadableMarker = { name, marker }
		},
		attach(manager: ProviderSettingsManager, tag: string) {
			vi.spyOn(manager, "hasConfig").mockImplementation(async (name) => {
				entered.push({ tag, method: "hasConfig", name })
				const exists = records.has(name)
				returned.push({ tag, method: "hasConfig", name })
				return exists
			})
			vi.spyOn(manager, "getProfile").mockImplementation(async (params) => {
				const name = "name" in params ? params.name : (nameForId(params.id) ?? "")
				entered.push({ tag, method: "getProfile", name })
				const record = read(name)
				returned.push({ tag, method: "getProfile", name })
				return { ...record, name }
			})
			vi.spyOn(manager, "saveConfig").mockImplementation(async (name, config) => {
				entered.push({ tag, method: "saveConfig", name })
				const gate = saveGates.get(config)
				if (gate) {
					await gate.promise
				}
				const id = config.id ?? records.get(name)?.id ?? storedIdFor(name)
				records.set(name, { ...config, id })
				// A landed write makes the name readable again: an armed read-back failure costs the
				// writer it was armed for one read, and the writer that runs after it in the shared
				// section reads the record the compensation above just stored, not a poisoned name.
				unreadable.delete(name)
				if (unreadableMarker && unreadableMarker.name === name && unreadableMarker.marker === config) {
					unreadable.add(name)
				}
				returned.push({ tag, method: "saveConfig", name })
				return id
			})
			vi.spyOn(manager, "deleteConfig").mockImplementation(async (name) => {
				entered.push({ tag, method: "deleteConfig", name })
				records.delete(name)
				returned.push({ tag, method: "deleteConfig", name })
			})
			vi.spyOn(manager, "listConfig").mockImplementation(async () => {
				entered.push({ tag, method: "listConfig", name: "*" })
				const entries = Array.from(records.entries()).map(([name, record]) => ({ name, id: record.id ?? "" }))
				returned.push({ tag, method: "listConfig", name: "*" })
				return entries
			})
			vi.spyOn(manager, "getCurrentProfileName").mockImplementation(async () => {
				entered.push({ tag, method: "getCurrentProfileName", name: currentProfileName })
				const name = currentProfileName
				returned.push({ tag, method: "getCurrentProfileName", name })
				return name
			})
			vi.spyOn(manager, "activateProfile").mockImplementation(async (args) => {
				const name = "name" in args ? args.name : (nameForId(args.id) ?? "")
				entered.push({ tag, method: "activateProfile", name })
				const record = read(name)
				currentProfileName = name
				returned.push({ tag, method: "activateProfile", name })
				return { ...record, name }
			})
			vi.spyOn(manager, "setModeConfig").mockImplementation(async (mode, configId) => {
				entered.push({ tag, method: "setModeConfig", name: `${mode}:${configId}` })
				returned.push({ tag, method: "setModeConfig", name: `${mode}:${configId}` })
			})
			vi.spyOn(manager, "getModeConfigId").mockImplementation(async (mode) => {
				entered.push({ tag, method: "getModeConfigId", name: mode })
				returned.push({ tag, method: "getModeConfigId", name: mode })
				return undefined
			})
			vi.spyOn(manager, "getModeConfigIds").mockImplementation(async () => {
				entered.push({ tag, method: "getModeConfigIds", name: "*" })
				returned.push({ tag, method: "getModeConfigIds", name: "*" })
				return {}
			})
		},
	}

	return store
}

function createMockContext(): vscode.ExtensionContext {
	const globalState: Record<string, unknown> = {
		mode: "code",
		currentApiConfigName: "test-config",
		listApiConfigMeta: [
			{ id: storedIdFor("test-config"), name: "test-config" },
			{ id: storedIdFor("default"), name: "default" },
		],
	}
	const secrets: Record<string, string | undefined> = {}

	return {
		extensionPath: "/test/path",
		extensionUri: { fsPath: "/test/path" },
		globalState: {
			get: vi.fn((key: string) => globalState[key]),
			update: vi.fn((key: string, value: unknown) => (globalState[key] = value)),
			keys: vi.fn(() => Object.keys(globalState)),
		},
		secrets: {
			get: vi.fn((key: string) => secrets[key]),
			store: vi.fn((key: string, value: string | undefined) => (secrets[key] = value)),
			delete: vi.fn((key: string) => delete secrets[key]),
		},
		workspaceState: {
			get: vi.fn(() => undefined),
			update: vi.fn().mockResolvedValue(undefined),
			keys: vi.fn(() => []),
		},
		subscriptions: [],
		extension: { packageJSON: { version: "1.0.0" } },
		globalStorageUri: { fsPath: "/test/storage/path" },
	} as unknown as vscode.ExtensionContext
}

async function createView(store: ReturnType<typeof createSharedProfileStore>, tag: string): Promise<ClineProvider> {
	const context = createMockContext()
	const outputChannel = {
		appendLine: vi.fn(),
		clear: vi.fn(),
		dispose: vi.fn(),
	} as unknown as vscode.OutputChannel
	const view = {
		webview: {
			postMessage: vi.fn().mockResolvedValue(true),
			html: "",
			options: {},
			onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
			asWebviewUri: vi.fn((uri: string) => uri),
			cspSource: "vscode-webview://test-csp-source",
		},
		visible: true,
		onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
	} as unknown as vscode.WebviewView

	const provider = new ClineProvider(
		context,
		outputChannel,
		"sidebar",
		new ContextProxy(context),
		new WebviewFocusTracker(),
	)
	// The persisted mode map is not part of this scenario; seed the window-local copy empty.
	provider["initialModeConfigIds"] = Promise.resolve({})
	store.attach(provider.providerSettingsManager, tag)
	await provider.resolveWebviewView(view)

	return provider
}

async function waitForRounds(rounds: number, condition: () => boolean): Promise<boolean> {
	for (let round = 0; round < rounds; round++) {
		if (condition()) {
			return true
		}
		await new Promise((resolve) => setTimeout(resolve, 0))
	}
	return condition()
}

describe("ClineProvider - provider profile mutation exclusion", () => {
	let store: ReturnType<typeof createSharedProfileStore> | undefined
	let views: ClineProvider[] = []

	beforeEach(() => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}
	})

	afterEach(async () => {
		store?.releaseAll()
		// Drain any mutation still queued behind a released gate before the next row builds
		// providers over a fresh store, so a parked writer cannot bleed into the next row.
		await waitForRounds(20, () => false)
		for (const view of views) {
			await view.dispose().catch(() => {})
		}
		views = []
		store = undefined
	})

	it("keeps the record of the writer that succeeded when two views create the same new name", async () => {
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferSaveOf(SETTINGS_A)
		const firstSave = first.upsertProviderProfile(PROFILE_NAME, SETTINGS_A, false)
		const parked = await waitForRounds(STORE_ROUNDS, () => store!.enteredCall("first", "saveConfig", PROFILE_NAME))
		expect(parked).toBe(true)

		store.deferSaveOf(SETTINGS_B)
		const secondSave = second.upsertProviderProfile(PROFILE_NAME, SETTINGS_B, false)

		// The interleaving the row names is two snapshots taken before the first write lands.
		// Waiting for the second writer to finish its two store reads before opening the first
		// gate makes that ordering a fact rather than a hope; when the writers are serialized the
		// second one parks on the shared exclusion instead, so this wait is capped by design.
		await waitForRounds(STORE_ROUNDS, () => store!.returnedCallCount("second") >= 2)
		store.releaseSave(SETTINGS_A)

		const firstResult = await firstSave
		expect(firstResult).toBe(storedIdFor(PROFILE_NAME))

		store.armReadBackFailureAfter(PROFILE_NAME, SETTINGS_B)
		store.releaseSave(SETTINGS_B)
		const secondResult = await secondSave
		expect(secondResult).toBeUndefined()

		// The stored record is the successful writer record, not the settings the failed writer
		// rejected, and not a record some compensation deleted out from under it.
		expect(store.record(PROFILE_NAME)?.apiModelId).toBe(SETTINGS_A.apiModelId)
		expect(store.record(PROFILE_NAME)).toStrictEqual({ ...SETTINGS_A, id: storedIdFor(PROFILE_NAME) })
		expect(store.has(PROFILE_NAME)).toBe(true)

		// Carriers: both writers really reached the store, in that order, and the failed writer
		// compensated by restoring rather than by deleting.
		const writerOrder = Array.from(
			new Set(
				store
					.calls()
					.filter((call) => call.method === "saveConfig" && call.name === PROFILE_NAME)
					.map((call) => call.tag),
			),
		)
		expect(writerOrder).toEqual(["first", "second"])
		expect(store.calls().some((call) => call.method === "deleteConfig")).toBe(false)
	})

	it("waits for the stored-record section another view is parked inside before applying a model patch", async () => {
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferSaveOf(SETTINGS_A)
		const firstSave = first.upsertProviderProfile(PARKED_NAME, SETTINGS_A, false)
		const parked = await waitForRounds(STORE_ROUNDS, () => store!.enteredCall("first", "saveConfig", PARKED_NAME))
		expect(parked).toBe(true)

		let patchSettled = false
		const patch = second
			.updateProfileModel(SEED_PROFILE_NAME, providerIdentifiers.anthropic, { apiModelId: PATCHED_SEED_MODEL_ID })
			.then(() => {
				patchSettled = true
			})
		const settledEarly = await waitForRounds(STORE_ROUNDS, () => patchSettled)

		// Review thread 4748668063 (printed at ClineProvider.ts line 3250 with original_line
		// 3250) moved this expectation. The patch now takes the same stored-record critical
		// section the save above holds, so while that save is parked the patch waits with it: the
		// mutation queue stays per-view - and its per-view timeout budget is asserted by the
		// provider profile mutation rows in ClineProvider.spec.ts - but the record section is
		// shared, and a patch that wrote through a parked save had its change undone by the save
		// that was still in flight.
		expect(settledEarly).toBe(false)
		expect(store.enteredCall("second", "saveConfig", SEED_PROFILE_NAME)).toBe(false)

		store.releaseSave(SETTINGS_A)
		await Promise.all([firstSave, patch])
		expect(patchSettled).toBe(true)
		expect(store.record(SEED_PROFILE_NAME)?.apiModelId).toBe(PATCHED_SEED_MODEL_ID)
	})

	it("applies a model patch after another view compensates its failed write of the same profile", async () => {
		// The lost update review thread 4748668063 names, at the pair of steps above: the save
		// holds the shared stored-record section, and when its read-back fails its compensation
		// re-writes the snapshot it took before that save. A model patch for the same profile from
		// another view that wrote inside that window reported success while the record went back to
		// the older snapshot, because nothing made the patch wait for the section.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferSaveOf(SETTINGS_A)
		const firstSave = first.upsertProviderProfile(SEED_PROFILE_NAME, SETTINGS_A, false)
		const parked = await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredCall("first", "saveConfig", SEED_PROFILE_NAME),
		)
		expect(parked).toBe(true)

		// The patch runs on the other view own queue, which the parked save does not hold, and it
		// reaches the store only after the save above settles - which is the interleaving the thread
		// names: snapshot taken, save in flight, patch queued behind it.
		const patch = second.updateProfileModel(SEED_PROFILE_NAME, providerIdentifiers.anthropic, {
			apiModelId: PATCHED_SEED_MODEL_ID,
		})
		// The wait below is capped by design, exactly as the row above caps its own: on these
		// bytes the patch cannot reach the store while the save holds the section, so it runs its
		// full length, and on the parent bytes the patch reaches the store inside the window and
		// the wait returns early. Either way the save below is released only after the patch had
		// its turn, so the interleaving the thread names is a fact rather than a hope.
		await waitForRounds(STORE_ROUNDS, () => store!.enteredCall("second", "saveConfig", SEED_PROFILE_NAME))
		store.armReadBackFailureAfter(SEED_PROFILE_NAME, SETTINGS_A)
		store.releaseSave(SETTINGS_A)
		await Promise.all([firstSave, patch])

		// The patch is the last writer of the name, so the compensation above cannot have put its
		// own older snapshot back over it.
		const writersOfSeed = store
			.calls()
			.filter((call) => call.method === "saveConfig" && call.name === SEED_PROFILE_NAME)
			.map((call) => call.tag)
		expect(writersOfSeed.at(-1)).toBe("second")
		expect(store.record(SEED_PROFILE_NAME)?.apiModelId).toBe(PATCHED_SEED_MODEL_ID)
	})

	it("declines a patch whose read went stale while it waited for the shared section", async () => {
		// The read is part of the section for the same reason the write is, and this row is what
		// makes that half load-bearing. The patch is queued while the other view parked save is in
		// flight on the same profile. A patch that took only the write half of the section would
		// still merge the provider it read before waiting and store that stale provider back over
		// the record the other view had just written, because the guard above would have compared
		// the patch against a record that no longer exists. Reading inside the section makes the
		// guard see the newer provider, so the patch declines to write at all.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		const movedSettings: ProviderSettings = {
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "moved-by-the-other-view",
			openRouterModelId: "model-moved",
		}
		store.deferSaveOf(movedSettings)
		const firstSave = first.upsertProviderProfile(SEED_PROFILE_NAME, movedSettings, false)
		const parked = await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredCall("first", "saveConfig", SEED_PROFILE_NAME),
		)
		expect(parked).toBe(true)

		let patchSettled = false
		const patch = second
			.updateProfileModel(SEED_PROFILE_NAME, providerIdentifiers.anthropic, { apiModelId: PATCHED_SEED_MODEL_ID })
			.then(() => {
				patchSettled = true
			})
		const settledEarly = await waitForRounds(STORE_ROUNDS, () => patchSettled)
		expect(settledEarly).toBe(false)

		store.releaseSave(movedSettings)
		await Promise.all([firstSave, patch])
		expect(patchSettled).toBe(true)

		// Only the other view wrote the name: the provider guard saw the newer record and the patch
		// never reached the store.
		const writersOfSeed = store
			.calls()
			.filter((call) => call.method === "saveConfig" && call.name === SEED_PROFILE_NAME)
			.map((call) => call.tag)
		expect(writersOfSeed).toEqual(["first"])
		expect(store.record(SEED_PROFILE_NAME)?.apiProvider).toBe(providerIdentifiers.openrouter)
	})

	it("keeps writes that do not contend for the record section away from a queued patch", async () => {
		// Scope carrier for the section the row above waits on, and the check that the section is
		// taken only where the record is touched. A patch that grabbed the section before entering
		// its own view queue would hold it while sitting behind the unrelated task below, and the
		// writer below - which needs the section for its own record write - would then wait on a
		// lock nobody was using. On these bytes the patch has not reached the section yet, so the
		// writer completes while the patch has not settled.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		// An unrelated task holds the patch view own queue without ever touching the section.
		const queueGate = createDeferredGate()
		const queuedTask = second["enqueueProviderProfileMutation"](() => queueGate.promise, {
			runToCompletion: true,
		})
		let patchSettled = false
		const patch = second
			.updateProfileModel(SEED_PROFILE_NAME, providerIdentifiers.anthropic, { apiModelId: PATCHED_SEED_MODEL_ID })
			.then(() => {
				patchSettled = true
			})
		await waitForRounds(50, () => false)

		const firstWriterSettings: ProviderSettings = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-first-writer",
		}
		const firstSave = first.upsertProviderProfile(PARKED_NAME, firstWriterSettings, false)
		const sameNamespaceSettled = await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredCall("first", "saveConfig", PARKED_NAME),
		)

		try {
			expect(sameNamespaceSettled).toBe(true)
			expect(patchSettled).toBe(false)
			expect(store.record(SEED_PROFILE_NAME)?.apiModelId).toBe("model-seed")
		} finally {
			// Review thread 4749096381 (printed at line 590 with original_line 590): the release and the
			// queue drain used to sit after the assertions above, so a failing assertion left the queued
			// task and the patch parked on a gate nothing else opened - the afterEach hook releases only
			// the store save gates, never this local one - and the run then sat out the mutation-queue
			// timeout, with an unhandled rejection behind the reported failure. Both belong in a finally,
			// so the gate opens and the queue drains whichever way the assertions go.
			queueGate.release()
			await Promise.allSettled([queuedTask, patch, firstSave])
		}

		expect(patchSettled).toBe(true)
		expect(store.record(PARKED_NAME)?.apiModelId).toBe("model-first-writer")
	})

	it("lets another view read the stored profiles while a view is parked inside its write group", async () => {
		// Width guard for the same section. While the writer above is parked inside its save, the
		// locked read paths of another view - the profile list and the profile lookup every
		// consumer uses - still complete, so the section bounds the record write group rather than
		// every use of the stored profiles. A shape that put the section around the manager read
		// path, or around every profile entry point, would be wider than the gap the thread names.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferSaveOf(SETTINGS_A)
		let firstSettled = false
		const firstSave = first.upsertProviderProfile(PARKED_NAME, SETTINGS_A, false).then((id) => {
			firstSettled = true
			return id
		})
		const parked = await waitForRounds(STORE_ROUNDS, () => store!.enteredCall("first", "saveConfig", PARKED_NAME))
		expect(parked).toBe(true)

		let readsDone = false
		const profileReads = Promise.all([
			second.providerSettingsManager.listConfig(),
			second.providerSettingsManager.getProfile({ name: SEED_PROFILE_NAME }),
		]).then(() => {
			readsDone = true
		})
		const readsCompleted = await waitForRounds(STORE_ROUNDS, () => readsDone)

		// The reads finished while the writer above was still parked inside its own write group.
		expect(readsCompleted).toBe(true)
		expect(firstSettled).toBe(false)

		store.releaseSave(SETTINGS_A)
		await Promise.all([firstSave, profileReads])
		expect(firstSettled).toBe(true)
	})
})
