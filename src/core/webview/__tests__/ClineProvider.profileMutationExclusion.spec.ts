// npx vitest run --config vitest.core.config.ts core/webview/__tests__/ClineProvider.profileMutationExclusion.spec.ts
import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"

import { TelemetryService } from "@roo-code/telemetry"
import type { ProviderSettings } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { ContextProxy } from "../../config/ContextProxy"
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

// One model id per writer: the marker a write carries is the model id it puts into the stored
// record, so a serialized payload names the writer that produced it and a row can park that
// write on its own marker at the storage boundary.
const MODEL_A = "model-a"
const MODEL_B = "model-b"
const MODEL_DEFAULT = "model-default"
const MODEL_TEST = "model-test"
const MODEL_SEED = "model-seed"
const MODEL_MOVED = "model-moved"
const MODEL_FIRST_WRITER = "model-first-writer"
const PATCHED_SEED_MODEL_ID = "model-seed-patched"

const SETTINGS_A: ProviderSettings = { apiProvider: providerIdentifiers.anthropic, apiModelId: MODEL_A }
const SETTINGS_B: ProviderSettings = { apiProvider: providerIdentifiers.anthropic, apiModelId: MODEL_B }

// The stored provider profiles live under one secrets key: the manager private static scope prefix
// plus api_config (ProviderSettingsManager.secretsKey, which is why one host has one stored
// profile namespace). Both views route their mocked context.secrets through that key, so the two
// views really contend for one stored namespace.
const PROFILES_SECRETS_KEY = "roo_cline_config_api_config"

const storedIdFor = (name: string) => `id-${name}`

/**
 * The recording context.secrets handed to one view: the stored-profiles key is routed to the
 * shared blob, while every other secret key stays view-local.
 */
type ProfilesSecretStorage = {
	get: (key: string) => Promise<string | undefined>
	store: (key: string, value: string) => Promise<void>
	delete: (key: string) => Promise<void>
}

type BoundaryCall = {
	tag: string
	method: "get" | "store" | "delete"
	/** The payload a store wrote, or the payload a get returned. Absent for a delete. */
	payload?: string
	/**
	 * For a store: the names whose stored record this write changed. A write re-serializes the
	 * whole blob, so a name whose record comes out identical was not written by this call.
	 */
	changed?: string[]
}

function createDeferredGate() {
	let release: () => void = () => {}
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

/**
 * Key-sorted serialization, so comparing two records is a comparison of the stored value and not
 * of the key order the schema happened to emit.
 */
function canonical(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "undefined"
	}
	if (Array.isArray(value)) {
		return `[${value.map(canonical).join(",")}]`
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
}

function parsedRecordOf(payload: string | undefined, name: string): Record<string, unknown> | undefined {
	if (payload === undefined) {
		return undefined
	}
	try {
		const profiles = JSON.parse(payload) as { apiConfigs?: Record<string, Record<string, unknown>> }
		return profiles.apiConfigs?.[name]
	} catch {
		return undefined
	}
}

function blobNames(payload: string | undefined): string[] {
	if (payload === undefined) {
		return []
	}
	try {
		const profiles = JSON.parse(payload) as { apiConfigs?: Record<string, unknown> }
		return Object.keys(profiles.apiConfigs ?? {})
	} catch {
		return []
	}
}

function changedNamesBetween(previous: string | undefined, next: string | undefined): string[] {
	const names = new Set([...blobNames(previous), ...blobNames(next)])
	return Array.from(names).filter(
		(name) => canonical(parsedRecordOf(previous, name)) !== canonical(parsedRecordOf(next, name)),
	)
}

function recordHoldsMarker(record: Record<string, unknown> | undefined, marker: string): boolean {
	// Quoted, so a marker cannot be satisfied by a longer model id that merely starts with it.
	return record !== undefined && canonical(record).includes(`"${marker}"`)
}

/**
 * One stored provider-profile namespace shared by two views, which is the shape the host
 * produces: the sidebar and each editor tab build their own ProviderSettingsManager over the same
 * stored profiles. The fixture replaces no manager method. Both views run the real manager - its
 * per-instance lock, its schema parsing, its load and its store - and share only the serialized
 * blob behind a recording context.secrets proxy, which tags every boundary call with the view
 * that made it. Review thread 4748668057 (printed at line 242 with original_line 242) asked for
 * exactly this: the storage boundary is the seam, and a regression inside the manager - a dropped
 * id, a read that stops going through secrets, a read path that takes the shared section - now
 * fails these rows instead of hiding behind a callback that copied production logic.
 *
 * A write parks on the gate of the marker its payload carries. armRecordUnreadableAfter makes the
 * next read after a chosen payload lands return a copy whose apiConfigs lack that name, so the
 * manager own read-back of a landed write fails through its own not-found path and the writer
 * compensates through its own restore paths.
 */
function createSharedProfileStore() {
	// The shape providerProfilesSchema accepts, so the manager own load() parses the seed exactly as
	// it parses a write, and initialize() finds every migration already applied and writes nothing.
	const blob: { value: string | undefined } = {
		value: JSON.stringify(
			{
				currentApiConfigName: "default",
				apiConfigs: {
					default: {
						id: storedIdFor("default"),
						apiProvider: providerIdentifiers.anthropic,
						apiModelId: MODEL_DEFAULT,
					},
					"test-config": {
						id: storedIdFor("test-config"),
						apiProvider: providerIdentifiers.anthropic,
						apiModelId: MODEL_TEST,
					},
					[SEED_PROFILE_NAME]: {
						id: storedIdFor(SEED_PROFILE_NAME),
						apiProvider: providerIdentifiers.anthropic,
						apiModelId: MODEL_SEED,
					},
				},
				modeApiConfigs: {},
				migrations: {
					rateLimitSecondsMigrated: true,
					openAiHeadersMigrated: true,
					consecutiveMistakeLimitMigrated: true,
					toolRepetitionLimitsMigrated: true,
					todoListEnabledMigrated: true,
					claudeCodeLegacySettingsMigrated: true,
					routerProviderMigrated: true,
				},
			},
			null,
			2,
		),
	}

	const entered: BoundaryCall[] = []
	const landed: BoundaryCall[] = []
	const storeGates = new Map<string, ReturnType<typeof createDeferredGate>>()
	let unreadable: { name: string; marker: string } | undefined
	let poisonNextReadOf: string | undefined

	const readBlob = (): string | undefined => {
		const value = blob.value
		if (poisonNextReadOf === undefined) {
			return value
		}
		const name = poisonNextReadOf
		poisonNextReadOf = undefined
		if (value === undefined || parsedRecordOf(value, name) === undefined) {
			return value
		}
		const profiles = JSON.parse(value) as { apiConfigs: Record<string, unknown> }
		delete profiles.apiConfigs[name]
		return JSON.stringify(profiles, null, 2)
	}

	function createSecrets(tag: string) {
		// Secret keys other than the stored profiles stay view-local exactly as the fixture had them;
		// the namespace these rows contend for is the profile namespace.
		const otherKeys: Record<string, string | undefined> = {}
		return {
			get: vi.fn(async (key: string) => {
				if (key !== PROFILES_SECRETS_KEY) {
					return otherKeys[key]
				}
				const call: BoundaryCall = { tag, method: "get" }
				entered.push(call)
				call.payload = readBlob()
				landed.push(call)
				return call.payload
			}),
			store: vi.fn(async (key: string, value: string) => {
				if (key !== PROFILES_SECRETS_KEY) {
					otherKeys[key] = value
					return
				}
				const previous = blob.value
				const call: BoundaryCall = { tag, method: "store", payload: value }
				entered.push(call)
				// A write parks on every gate whose marker its payload carries. A gate stays open once
				// released, so a later write that merely mentions the same model id walks past it.
				for (const [marker, gate] of storeGates) {
					if (value.includes(`"${marker}"`)) {
						await gate.promise
					}
				}
				call.changed = changedNamesBetween(previous, value)
				blob.value = value
				if (unreadable && value.includes(`"${unreadable.marker}"`)) {
					poisonNextReadOf = unreadable.name
					unreadable = undefined
				}
				landed.push(call)
			}),
			delete: vi.fn(async (key: string) => {
				if (key !== PROFILES_SECRETS_KEY) {
					delete otherKeys[key]
					return
				}
				const call: BoundaryCall = { tag, method: "delete" }
				entered.push(call)
				blob.value = undefined
				landed.push(call)
			}),
		}
	}

	const store = {
		/** The stored record of a name, read back out of the blob the way the manager reads it. */
		record: (name: string) => parsedRecordOf(blob.value, name),
		has: (name: string) => parsedRecordOf(blob.value, name) !== undefined,
		blobText: () => blob.value,
		/** A store this view entered whose payload carries marker in the record of name. */
		enteredStoreOf: (tag: string, name: string, marker: string) =>
			entered.some(
				(call) =>
					call.method === "store" &&
					call.tag === tag &&
					recordHoldsMarker(parsedRecordOf(call.payload, name), marker),
			),
		/** Reads this view completed through the shared profiles key. */
		getCount: (tag: string) => landed.filter((call) => call.method === "get" && call.tag === tag).length,
		/** The views that changed the record of name, in the order those writes landed. */
		writersOf: (name: string) =>
			landed.filter((call) => call.method === "store" && call.changed?.includes(name)).map((call) => call.tag),
		hadRecordDelete: () => landed.some((call) => call.method === "delete"),
		deferStoreOf: (marker: string) => {
			storeGates.set(marker, createDeferredGate())
		},
		releaseStore: (marker: string) => storeGates.get(marker)?.release(),
		releaseAll: () => {
			for (const gate of storeGates.values()) {
				gate.release()
			}
		},
		armRecordUnreadableAfter: (name: string, marker: string) => {
			unreadable = { name, marker }
		},
		createSecrets,
	}

	return store
}

function createMockContext(secrets: ProfilesSecretStorage): vscode.ExtensionContext {
	const globalState: Record<string, unknown> = {
		mode: "code",
		currentApiConfigName: "test-config",
		listApiConfigMeta: [
			{ id: storedIdFor("test-config"), name: "test-config" },
			{ id: storedIdFor("default"), name: "default" },
		],
	}

	return {
		extensionPath: "/test/path",
		extensionUri: { fsPath: "/test/path" },
		globalState: {
			get: vi.fn((key: string) => globalState[key]),
			update: vi.fn((key: string, value: unknown) => (globalState[key] = value)),
			keys: vi.fn(() => Object.keys(globalState)),
		},
		secrets,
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
	const context = createMockContext(store.createSecrets(tag))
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
	// The manager constructor fires its own initialize() against the shared blob, and every later
	// call chains onto the same per-instance lock. Draining it here keeps a startup write from
	// landing between the row and its first boundary call, and keeps the seeded records the rows
	// assert on.
	await provider.providerSettingsManager["_lock"]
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

	it("stores the seeded profiles through the real manager read and write paths", async () => {
		// The premise every row below rests on, and the claim review thread 4748668057 (printed at
		// line 242 with original_line 242) asked the fixture to hold: these are the manager own
		// paths. Its load() parses the seeded blob, its profile lookup and selection read go through
		// the mocked context.secrets boundary, and a write lands through its store(), so a regression
		// inside the manager fails these rows instead of hiding behind a replaced method.
		store = createSharedProfileStore()
		const view = await createView(store, "first")
		views = [view]

		await expect(view.providerSettingsManager.getProfile({ name: SEED_PROFILE_NAME })).resolves.toStrictEqual({
			name: SEED_PROFILE_NAME,
			id: storedIdFor(SEED_PROFILE_NAME),
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: MODEL_SEED,
		})
		await expect(view.providerSettingsManager.getCurrentProfileName()).resolves.toBe("default")
		await expect(view.providerSettingsManager.listConfig()).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: SEED_PROFILE_NAME, id: storedIdFor(SEED_PROFILE_NAME) }),
			]),
		)

		// The write half runs the same way: the id the manager generated is the id the shared blob
		// ends up holding, through the settings-schema parse and store().
		const writtenId = await view.providerSettingsManager.saveConfig(PARKED_NAME, SETTINGS_B)
		expect(writtenId).toBeTruthy()
		expect(store.record(PARKED_NAME)).toStrictEqual({ ...SETTINGS_B, id: writtenId })
		expect(store.enteredStoreOf("first", PARKED_NAME, MODEL_B)).toBe(true)
		expect(store.writersOf(PARKED_NAME)).toEqual(["first"])
	})

	it("keeps the record of the writer that succeeded when two views create the same new name", async () => {
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferStoreOf(MODEL_A)
		const firstSave = first.upsertProviderProfile(PROFILE_NAME, SETTINGS_A, false)
		const parked = await waitForRounds(STORE_ROUNDS, () => store!.enteredStoreOf("first", PROFILE_NAME, MODEL_A))
		expect(parked).toBe(true)

		store.deferStoreOf(MODEL_B)
		const secondSave = second.upsertProviderProfile(PROFILE_NAME, SETTINGS_B, false)

		// The interleaving the row names is two snapshots taken before the first write lands. Waiting
		// for the second writer to finish its two profile reads before opening the first gate makes
		// that ordering a fact rather than a hope; on these bytes the writers are serialized on the
		// shared section, so the second one parks there and this wait runs its full length by design.
		await waitForRounds(STORE_ROUNDS, () => store!.getCount("second") >= 2)
		store.releaseStore(MODEL_A)

		const firstResult = await firstSave

		store.armRecordUnreadableAfter(PROFILE_NAME, MODEL_B)
		store.releaseStore(MODEL_B)
		const secondResult = await secondSave
		expect(secondResult).toBeUndefined()

		// The stored record is the successful writer record, not the settings the failed writer
		// rejected, and not a record some compensation deleted out from under it - including the id
		// the successful writer was handed, which the failed writer own rewrite has to preserve.
		expect(firstResult).toBe(store.record(PROFILE_NAME)?.id)
		expect(store.record(PROFILE_NAME)?.apiModelId).toBe(MODEL_A)
		expect(store.record(PROFILE_NAME)).toStrictEqual({ ...SETTINGS_A, id: firstResult })
		expect(store.has(PROFILE_NAME)).toBe(true)

		// Carriers: both writers really reached the store, in that order, and the failed writer
		// compensated by restoring rather than by deleting.
		const writerOrder = Array.from(new Set(store.writersOf(PROFILE_NAME)))
		expect(writerOrder).toEqual(["first", "second"])
		expect(store.hadRecordDelete()).toBe(false)
	})

	it("waits for the stored-record section another view is parked inside before applying a model patch", async () => {
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferStoreOf(MODEL_A)
		const firstSave = first.upsertProviderProfile(PARKED_NAME, SETTINGS_A, false)
		const parked = await waitForRounds(STORE_ROUNDS, () => store!.enteredStoreOf("first", PARKED_NAME, MODEL_A))
		expect(parked).toBe(true)

		let patchSettled = false
		const patch = second
			.updateProfileModel(SEED_PROFILE_NAME, providerIdentifiers.anthropic, { apiModelId: PATCHED_SEED_MODEL_ID })
			.then(() => {
				patchSettled = true
			})
		const settledEarly = await waitForRounds(STORE_ROUNDS, () => patchSettled)

		// Review thread 4748668063 (printed at ClineProvider.ts line 3250 with original_line 3250)
		// moved this expectation. The patch now takes the same stored-record critical section the
		// save above holds, so while that save is parked at the storage boundary the patch waits with
		// it: the mutation queue stays per-view - and its per-view timeout budget is asserted by the
		// provider profile mutation rows in ClineProvider.spec.ts - but the record section is shared,
		// and a patch that wrote through a parked save had its change undone by the save that was
		// still in flight.
		expect(settledEarly).toBe(false)
		expect(store.enteredStoreOf("second", SEED_PROFILE_NAME, PATCHED_SEED_MODEL_ID)).toBe(false)

		store.releaseStore(MODEL_A)
		await Promise.all([firstSave, patch])
		expect(patchSettled).toBe(true)
		expect(store.record(SEED_PROFILE_NAME)?.apiModelId).toBe(PATCHED_SEED_MODEL_ID)
	})
	it("applies a model patch after another view compensates its failed write of the same profile", async () => {
		// The lost update review thread 4748668063 names, at the pair of steps above: the save holds
		// the shared stored-record section, and when its read-back of the landed write fails its
		// compensation re-writes the snapshot it took before that save. A model patch for the same
		// profile from another view that wrote inside that window reported success while the record
		// went back to the older snapshot, because nothing made the patch wait for the section.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferStoreOf(MODEL_A)
		const firstSave = first.upsertProviderProfile(SEED_PROFILE_NAME, SETTINGS_A, false)
		const parked = await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredStoreOf("first", SEED_PROFILE_NAME, MODEL_A),
		)
		expect(parked).toBe(true)

		// The patch runs on the other view own queue, which the parked save does not hold, and it
		// reaches the store only after the save above settles - which is the interleaving the thread
		// names: snapshot taken, write in flight, patch queued behind it.
		const patch = second.updateProfileModel(SEED_PROFILE_NAME, providerIdentifiers.anthropic, {
			apiModelId: PATCHED_SEED_MODEL_ID,
		})
		// The wait below is capped by design, exactly as the row above caps its own: on these bytes
		// the patch cannot reach the store while the save holds the section, so the wait runs its full
		// length, and on the parent bytes the patch reaches the store inside the window and the wait
		// returns early. Either way the save below is released only after the patch had its turn, so
		// the interleaving the thread names is a fact rather than a hope.
		await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredStoreOf("second", SEED_PROFILE_NAME, PATCHED_SEED_MODEL_ID),
		)
		store.armRecordUnreadableAfter(SEED_PROFILE_NAME, MODEL_A)
		store.releaseStore(MODEL_A)
		await Promise.all([firstSave, patch])

		// The patch is the last writer of the name, so the compensation above cannot have put its own
		// older snapshot back over it.
		const writersOfSeed = store.writersOf(SEED_PROFILE_NAME)
		expect(writersOfSeed.at(-1)).toBe("second")
		expect(store.record(SEED_PROFILE_NAME)?.apiModelId).toBe(PATCHED_SEED_MODEL_ID)
	})

	it("declines a patch whose read went stale while it waited for the shared section", async () => {
		// The read is part of the section for the same reason the write is, and this row is what makes
		// that half load-bearing. The patch is queued while the other view parked save is in flight on
		// the same profile. A patch that took only the write half of the section would still merge the
		// provider it read before waiting and store that stale provider back over the record the other
		// view had just written, because the guard would have compared the patch against a record that
		// no longer exists. Reading inside the section makes the guard see the newer provider, so the
		// patch declines to write at all.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		const movedSettings: ProviderSettings = {
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "moved-by-the-other-view",
			openRouterModelId: MODEL_MOVED,
		}
		store.deferStoreOf(MODEL_MOVED)
		const firstSave = first.upsertProviderProfile(SEED_PROFILE_NAME, movedSettings, false)
		const parked = await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredStoreOf("first", SEED_PROFILE_NAME, MODEL_MOVED),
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

		store.releaseStore(MODEL_MOVED)
		await Promise.all([firstSave, patch])
		expect(patchSettled).toBe(true)

		// Only the other view wrote the name: the provider guard saw the newer record and the patch
		// never reached the store.
		const writersOfSeed = store.writersOf(SEED_PROFILE_NAME)
		expect(writersOfSeed).toEqual(["first"])
		expect(store.record(SEED_PROFILE_NAME)?.apiProvider).toBe(providerIdentifiers.openrouter)
	})

	it("keeps writes that do not contend for the record section away from a queued patch", async () => {
		// Scope carrier for the section the row above waits on, and the check that the section is
		// taken only where the record is touched. A patch that grabbed the section before entering
		// its own view queue would hold it while sitting behind the unrelated task below, and the
		// writer below - which needs the section for its own record write - would then wait on a lock
		// nobody was using. On these bytes the patch has not reached the section yet, so the writer
		// completes while the patch has not settled.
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
			apiModelId: MODEL_FIRST_WRITER,
		}
		const firstSave = first.upsertProviderProfile(PARKED_NAME, firstWriterSettings, false)
		const sameNamespaceSettled = await waitForRounds(STORE_ROUNDS, () =>
			store!.enteredStoreOf("first", PARKED_NAME, MODEL_FIRST_WRITER),
		)

		try {
			expect(sameNamespaceSettled).toBe(true)
			expect(patchSettled).toBe(false)
			expect(store.record(SEED_PROFILE_NAME)?.apiModelId).toBe(MODEL_SEED)
		} finally {
			// Review thread 4749096381 (printed at line 590 with original_line 590), carried over from the
			// row this one replaces: the release and the drain belong in the finally, so a failing
			// assertion above cannot leave the queued task and the patch parked on a gate nothing else
			// opens - the afterEach hook releases the stored-profile gates, never this local one.
			queueGate.release()
			await Promise.allSettled([queuedTask, patch, firstSave])
		}
		expect(patchSettled).toBe(true)
		expect(store.record(PARKED_NAME)?.apiModelId).toBe(MODEL_FIRST_WRITER)
	})

	it("lets another view read the stored profiles while a view is parked inside its write group", async () => {
		// Width guard for the same section. While the writer above is parked inside its save at the
		// storage boundary, the locked read paths of another view - the profile list and the profile
		// lookup every consumer uses - still complete through their own manager, so the section bounds
		// the record write group rather than every use of the stored profiles. A shape that put the
		// section around a manager read path, or around every profile entry point, would be wider than
		// the gap the thread names - and on the real manager those reads are the manager own methods,
		// not callbacks the fixture substituted for them.
		store = createSharedProfileStore()
		const [first, second] = await Promise.all([createView(store, "first"), createView(store, "second")])
		views = [first, second]

		store.deferStoreOf(MODEL_A)
		let firstSettled = false
		const firstSave = first.upsertProviderProfile(PARKED_NAME, SETTINGS_A, false).then((id) => {
			firstSettled = true
			return id
		})
		const parked = await waitForRounds(STORE_ROUNDS, () => store!.enteredStoreOf("first", PARKED_NAME, MODEL_A))
		expect(parked).toBe(true)

		let readsDone = false
		const profileReads = Promise.all([
			second.providerSettingsManager.listConfig(),
			second.providerSettingsManager.getProfile({ name: SEED_PROFILE_NAME }),
		]).then(
			() => {
				readsDone = true
			},
			// A rejected read is reported by the wait below, not left dangling: an assertion that fails
			// here would otherwise strand a rejected read behind it.
			() => undefined,
		)
		const readsCompleted = await waitForRounds(STORE_ROUNDS, () => readsDone)

		// The reads finished while the writer above was still parked inside its own write group.
		expect(readsCompleted).toBe(true)
		expect(firstSettled).toBe(false)

		store.releaseStore(MODEL_A)
		await Promise.all([firstSave, profileReads])
		expect(firstSettled).toBe(true)
	})
})
