import { describe, expect, it, vi } from "vitest"
import type * as vscode from "vscode"

import { providerIdentifiers, type RooCodeSettings } from "@roo-code/types"

import { API, ProfilePinClearError } from "../api"
import type { ClineProvider } from "../../core/webview/ClineProvider"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"
import { makeClineProviderFactory } from "../../test-utils/provider"
import { makeExtensionContext } from "../../test-utils/vscode"

vi.mock("@roo-code/ipc", () => ({
	IpcServer: class {},
}))

/** The shape a write report carries: which writes committed, which did not, and the first failure. */
type WriteReport = {
	name: string
	committed: string[]
	failed: string[]
	cause: unknown
}

const isWriteReport = (error: unknown): error is WriteReport =>
	typeof error === "object" &&
	error !== null &&
	"name" in error &&
	"committed" in error &&
	"failed" in error &&
	"cause" in error

/**
 * A real ProviderSettingsManager over an in-memory secrets double, so a record-state row reads
 * the blob the manager actually wrote instead of a double that copies what saveConfig does
 * (review row 4795553781: a test double must not copy production logic). The seed carries every
 * migration flag and a mode map, so the constructor leaves the blob it was given alone and no
 * migration handler is built. saveConfig is spied on the real manager: a row asserts the
 * dispatched target and payload there, and the record state from the store.
 */
const makeRecordStore = (seed: Record<string, Record<string, unknown>>, selection: string) => {
	let blob = JSON.stringify({
		currentApiConfigName: selection,
		apiConfigs: seed,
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
	})
	const baseContext = makeExtensionContext()
	const context = makeExtensionContext({
		secrets: {
			...baseContext.secrets,
			get: vi.fn(async () => blob),
			store: vi.fn(async (_key: string, value: string) => {
				blob = value
			}),
			delete: vi.fn(async () => {}),
		},
	})
	const manager = new ProviderSettingsManager(context)
	const saveConfig = vi.spyOn(manager, "saveConfig")
	const profiles = () => {
		const parsed = JSON.parse(blob) as { apiConfigs: Record<string, Record<string, unknown>> }
		return parsed.apiConfigs
	}
	const read = (name: string) => profiles()[name]
	const names = () => Object.keys(profiles()).sort()
	return { manager, read, names, saveConfig }
}

describe("API - configuration", () => {
	it("hands an explicit provider-settings change to the view that serves it", async () => {
		const setValues = vi.fn().mockResolvedValue(undefined)
		const invalidateViewLocalProfile = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			// The payload names provider settings and no profile, so the record target comes from
			// the shared store; this double holds no selection.
			contextProxy: { setValues, getValue: vi.fn().mockReturnValue(undefined) },
			invalidateViewLocalProfileForSettingsChange: invalidateViewLocalProfile,
			providerSettingsManager: { saveConfig: vi.fn().mockResolvedValue("default-id") },
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "mock-key" })

		// The shared write alone leaves the sidebar view serving the profile pair it
		// already held, which is what getState() prefers over the shared store. The API
		// has to hand the payload to that view; whether the payload names a provider
		// setting is decided there.
		expect(setValues).toHaveBeenCalledWith(
			expect.objectContaining({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "mock-key" }),
		)
		expect(invalidateViewLocalProfile).toHaveBeenCalledWith(
			expect.objectContaining({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "mock-key" }),
		)
	})

	it("persists every supplied mode API config mapping", async () => {
		const setValues = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("default-id")
		const activateProviderProfile = vi.fn().mockResolvedValue(undefined)
		const setModeConfig = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			getProviderProfileEntry: vi.fn().mockReturnValue({ name: "default", id: "default-id" }),
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: { saveConfig },
			activateProviderProfile,
			setModeConfig,
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({
			currentApiConfigName: "default",
			modeApiConfigs: { code: "code-config", architect: "architect-config" },
		})

		// The selection names no provider setting, so it travels with the activation and
		// the shared write keeps only the mode mappings. Review row 4784335507 moved it.
		expect(activateProviderProfile).toHaveBeenCalledWith({ name: "default" })
		expect(saveConfig).not.toHaveBeenCalled()
		expect(setValues).toHaveBeenCalledWith(
			expect.objectContaining({
				modeApiConfigs: expect.anything(),
			}),
		)
		expect(setModeConfig).toHaveBeenCalledTimes(2)
		expect(setModeConfig).toHaveBeenCalledWith("code", "code-config")
		expect(setModeConfig).toHaveBeenCalledWith("architect", "architect-config")
		expect(postStateToWebview).toHaveBeenCalledOnce()
	})

	it("does not persist mode mappings when none are supplied", async () => {
		const setValues = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("default-id")
		const setModeConfig = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			// The payload selects the profile that the record write used to create; the
			// selection now goes through the activation path.
			getProviderProfileEntry: vi.fn().mockReturnValue({ name: "default", id: "default-id" }),
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: { saveConfig },
			activateProviderProfile: vi.fn().mockResolvedValue(undefined),
			setModeConfig,
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ currentApiConfigName: "default" })

		expect(setModeConfig).not.toHaveBeenCalled()
		expect(postStateToWebview).toHaveBeenCalledOnce()
	})

	// The same invariant sentence as the TLA+ invariant SettingsFollowSelection:
	// after a name-only selection, the settings in force belong to the named profile.
	// docs/architecture/tla/AGENTS.md step 10: "Write a property test from the same
	// invariant sentence. Run it on the real code." The domain is enumerated, so this
	// row checks every case rather than a sample of it.
	it("leaves no other profile settings in force after any name-only selection", async () => {
		const profiles = [
			{
				name: "A",
				id: "a-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-a",
			},
			{
				name: "B",
				id: "b-id",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "model-b",
			},
			{
				name: "C",
				id: "c-id",
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "model-c",
			},
		]
		const extras: RooCodeSettings[] = [{}, { timeFormat: "24h" }, { modeApiConfigs: { code: "mode-config" } }]
		for (const pinned of profiles) {
			for (const target of profiles) {
				for (const extra of extras) {
					const label = `pin ${pinned.name} select ${target.name} with ${JSON.stringify(extra)}`
					const shared: Record<string, unknown> = {
						currentApiConfigName: pinned.name,
						apiProvider: pinned.apiProvider,
					}
					const setValues = vi.fn().mockImplementation(async (values: RooCodeSettings) => {
						Object.assign(shared, values)
					})
					const saveConfig = vi.fn().mockResolvedValue("shared-id")
					const activateProviderProfile = vi.fn().mockImplementation(async ({ name }: { name: string }) => {
						const record = profiles.find((profile) => profile.name === name)
						if (record) {
							shared.currentApiConfigName = record.name
							shared.apiProvider = record.apiProvider
						}
					})
					const provider = {
						context: {},
						on: vi.fn(),
						log: vi.fn(),
						contextProxy: { setValues },
						getProviderProfileEntry: vi
							.fn()
							.mockImplementation((name: string) => profiles.find((profile) => profile.name === name)),
						getValues: vi.fn().mockImplementation(() => ({ ...shared })),
						activateProviderProfile,
						providerSettingsManager: { saveConfig },
						invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
						setModeConfig: vi.fn().mockResolvedValue(undefined),
						postStateToWebview: vi.fn().mockResolvedValue(undefined),
					} as unknown as ClineProvider
					const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
					const api = new API(outputChannel, provider, makeClineProviderFactory())

					await api.setConfiguration({ ...extra, currentApiConfigName: target.name })

					// The name never travels alone: the shared write carries no name, and no
					// record write happens for a payload that names no provider setting.
					const written = setValues.mock.calls[0]?.[0] as Record<string, unknown> | undefined
					expect(written === undefined || !("currentApiConfigName" in written), label).toBe(true)
					expect(saveConfig, label).not.toHaveBeenCalled()
					expect(activateProviderProfile, label).toHaveBeenCalledExactlyOnceWith({ name: target.name })
					// The settings in force belong to the profile the name in force names.
					expect(shared.currentApiConfigName, label).toBe(target.name)
					expect(shared.apiProvider, label).toBe(target.apiProvider)
				}
			}
		}
	})
	// The rows below are the profile-selection contract of setConfiguration.
	// Review row 4784335507 (Major, Data Integrity & Integration, created 2026-12-03T12:00:48Z).

	it("routes a name-only profile selection through the profile activation path", async () => {
		// The scenario the review row names: this view pins profile A, the shared store
		// carries profile C (name plus provider settings), and the caller selects profile
		// B by name only. Writing the name into the shared store alone left the view
		// showing B while it used C's provider and credentials.
		const calls: string[] = []
		const setValues = vi.fn().mockImplementation(async () => {
			calls.push("setValues")
		})
		const invalidate = vi.fn().mockImplementation(async () => {
			calls.push("invalidate")
		})
		const saveConfig = vi
			.fn()
			.mockResolvedValue("c-id")
			.mockImplementation(async () => {
				calls.push("saveConfig")
			})
		const activate = vi.fn().mockImplementation(async () => {
			calls.push("activate")
		})
		const setModeConfig = vi.fn().mockImplementation(async () => {
			calls.push("setModeConfig")
		})
		const postStateToWebview = vi.fn().mockImplementation(async () => {
			calls.push("post")
		})
		const records = {
			A: { name: "A", id: "a-id" },
			B: { name: "B", id: "b-id" },
			C: { name: "C", id: "c-id" },
		}
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			getProviderProfileEntry: vi
				.fn()
				.mockImplementation((name: string) => records[name as keyof typeof records]),
			invalidateViewLocalProfileForSettingsChange: invalidate,
			providerSettingsManager: { saveConfig },
			activateProviderProfile: activate,
			setModeConfig,
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ currentApiConfigName: "B", modeApiConfigs: { code: "b-code" } })

		// The selection resolves the profile and applies its settings with its name, on the
		// path that already serves setActiveProfile. The name is not written on its own.
		expect(activate).toHaveBeenCalledExactlyOnceWith({ name: "B" })
		expect(setValues).toHaveBeenCalledWith({ modeApiConfigs: { code: "b-code" } })
		// A save here would rewrite profile B's record from a payload that names no
		// provider setting, and an invalidation would drop the pair the activation carries.
		expect(saveConfig).not.toHaveBeenCalled()
		expect(invalidate).not.toHaveBeenCalled()
		// The mode mappings join after the activation: the activation owns the mapping of
		// the current mode inside its own mutation group, so writing one first is undone.
		expect(calls).toEqual(["setValues", "activate", "setModeConfig", "post"])
		expect(setModeConfig).toHaveBeenCalledExactlyOnceWith("code", "b-code")
		// The activation posts once inside itself; this method adds its own single post.
		expect(postStateToWebview).toHaveBeenCalledOnce()
	})

	it("leaves the same configuration for setActiveProfile as for a name-only setConfiguration", async () => {
		// Two entry points, one user-visible act. The double below applies what an
		// activation applies - the selected record's settings under its name - so the
		// comparison is about the instruction each entry point hands the provider.
		type ProfileRecord = {
			name: string
			id: string
			apiProvider: string
			apiModelId?: string
			openRouterModelId?: string
		}
		const records: Record<string, ProfileRecord> = {
			A: {
				name: "A",
				id: "a-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-a",
			},
			B: {
				name: "B",
				id: "b-id",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "model-b",
			},
		}
		const makeApi = () => {
			const shared: Record<string, unknown> = {
				currentApiConfigName: "A",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-a",
			}
			const provider = {
				context: {},
				on: vi.fn(),
				log: vi.fn(),
				contextProxy: {
					setValues: vi.fn().mockImplementation(async (values: RooCodeSettings) => {
						Object.assign(shared, values)
					}),
				},
				getProviderProfileEntry: vi.fn().mockImplementation((name: string) => records[name]),
				getValues: vi.fn().mockImplementation(() => ({ ...shared })),
				// An activation writes the selected name together with the record settings.
				activateProviderProfile: vi.fn().mockImplementation(async ({ name }: { name: string }) => {
					shared.currentApiConfigName = name
					Object.assign(shared, records[name])
				}),
				providerSettingsManager: { saveConfig: vi.fn().mockResolvedValue("a-id") },
				invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
				setModeConfig: vi.fn().mockResolvedValue(undefined),
				postStateToWebview: vi.fn().mockResolvedValue(undefined),
			} as unknown as ClineProvider
			const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
			return new API(outputChannel, provider, makeClineProviderFactory())
		}

		const viaSetter = makeApi()
		const activeName = await viaSetter.setActiveProfile("B")

		const viaConfiguration = makeApi()
		await viaConfiguration.setConfiguration({ currentApiConfigName: "B" })

		expect(activeName).toBe("B")
		expect(viaConfiguration.getConfiguration()).toEqual(viaSetter.getConfiguration())
		expect(viaConfiguration.getConfiguration().currentApiConfigName).toBe("B")
		expect(viaConfiguration.getConfiguration().apiProvider).toBe(providerIdentifiers.anthropic)
	})
	it("keeps the record write for a payload that names provider settings together with a name", async () => {
		const activate = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("b-id")
		const invalidate = vi.fn().mockResolvedValue(undefined)
		const setValues = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			getProviderProfileEntry: vi.fn().mockReturnValue(undefined),
			invalidateViewLocalProfileForSettingsChange: invalidate,
			providerSettingsManager: { saveConfig },
			activateProviderProfile: activate,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({
			currentApiConfigName: "B",
			apiProvider: providerIdentifiers.anthropic,
			apiKey: "mock-key",
		})

		// The explicit path is unchanged: a payload that names provider settings still
		// writes them shared, still hands the payload to the view, and still writes the
		// record - this name may name a profile the record write creates.
		expect(activate).not.toHaveBeenCalled()
		expect(setValues).toHaveBeenCalledWith(
			expect.objectContaining({ currentApiConfigName: "B", apiProvider: providerIdentifiers.anthropic }),
		)
		expect(invalidate).toHaveBeenCalledWith(
			expect.objectContaining({ currentApiConfigName: "B", apiProvider: providerIdentifiers.anthropic }),
		)
		// The payload names provider settings, so the record write is the partial one that keeps
		// the fields it never named (row 4795553796).
		expect(saveConfig).toHaveBeenCalledExactlyOnceWith(
			"B",
			expect.objectContaining({ apiProvider: providerIdentifiers.anthropic }),
			{ preserveOmittedFields: true },
		)
	})

	it("writes the record of the profile the shared selection names when the payload names only provider settings", async () => {
		// The scenario the finding names: the selection is profile P and the caller changes the
		// provider through the API without naming a profile. Once this view drops its pair, P is
		// the profile every reader follows, so P is also the record the new settings belong to.
		// The row reads the record the real manager wrote instead of a double that copies what
		// saveConfig does, because the question is which record the settings landed in and what
		// they left behind (row 4795553781: a test double must not copy production logic).
		const { manager, read, names, saveConfig } = makeRecordStore(
			{
				P: { id: "p-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-p", apiKey: "p-key" },
				default: {
					id: "default-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "model-default",
					apiKey: "d-key",
				},
			},
			"P",
		)
		const shared: Record<string, unknown> = {
			currentApiConfigName: "P",
			apiProvider: providerIdentifiers.anthropic,
		}
		const setValues = vi.fn().mockImplementation(async (values: RooCodeSettings) => {
			Object.assign(shared, values)
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: {
				setValues,
				getValue: vi.fn((key: string) => shared[key]),
			},
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: manager,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "mock-key" })

		// The dispatch fact: one record write, to the record the selection names, carrying the payload.
		expect(saveConfig.mock.calls.length).toBe(1)
		expect(saveConfig.mock.calls[0]?.[0]).toBe("P")
		expect(saveConfig.mock.calls[0]?.[1]).toMatchObject({
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "mock-key",
		})
		// The state fact, read from the store the manager wrote: the payload provider is in force in
		// that record, and the record the old target named is untouched. The variant schema is the
		// authority over a record field, so a key the new provider does not have is gone whatever
		// the partial-write contract keeps.
		const stored = read("P")
		expect(stored?.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(stored?.openRouterApiKey).toBe("mock-key")
		expect(read("default")?.apiModelId).toBe("model-default")
		expect(names()).toEqual(["P", "default"])
		// And the selection itself did not move: the payload named no profile.
		expect(shared.currentApiConfigName).toBe("P")
	})

	it("keeps the selected profile fields a credential-only update never named", async () => {
		// Review row 4795553796 (Major, Data Integrity & Integration, created 2026-12-04T05:02:12Z):
		// a payload that names provider settings and no profile writes the record the shared selection
		// names (the retarget of row 4784331748), and saveConfig hands back the stored provider and the
		// secrets the payload never named - it does not keep other omitted fields. A credential-only
		// update therefore dropped the model id the selected profile stored. Before the retarget the
		// same payload wrote the built-in record, so the selected profile was untouched: this is the
		// regression the retarget made reachable, and the record keeps what the payload never named.
		const { manager, read, saveConfig } = makeRecordStore(
			{
				P: {
					id: "p-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-sonnet-4",
					apiKey: "p-key",
				},
				default: {
					id: "default-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "model-default",
					apiKey: "d-key",
				},
			},
			"P",
		)
		const setValues = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: {
				setValues,
				getValue: vi.fn((key: string) => (key === "currentApiConfigName" ? "P" : undefined)),
			},
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: manager,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ apiKey: "new-key" })

		// The write went to the record the selection names, and the payload is the credential alone.
		expect(saveConfig.mock.calls.length).toBe(1)
		expect(saveConfig.mock.calls[0]?.[0]).toBe("P")
		expect(saveConfig.mock.calls[0]?.[1]).toMatchObject({ apiKey: "new-key" })
		// The credential is the payload's; the fields it never named survive.
		const stored = read("P")
		expect(stored?.apiKey).toBe("new-key")
		expect(stored?.apiModelId).toBe("claude-sonnet-4")
		expect(stored?.apiProvider).toBe(providerIdentifiers.anthropic)
		// The record the old target named is untouched.
		expect(read("default")?.apiModelId).toBe("model-default")
		expect(setValues).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "new-key" }))
	})
	it("keeps the record target at the fallback and the shared selection alone for a display-only payload", async () => {
		// The boundary the alignment must not cross. A payload that names no provider setting and no
		// profile changes neither selection, and its record write must not be retargeted onto the
		// profile in force: a display payload is not a partial provider-settings write, so the
		// record it targets keeps its replace contract, and the fields it does not name are gone
		// from that record. Moving the target onto P would cost P its model id. The row reads the
		// record the real manager wrote for the same reason as the row above (row 4795553781).
		const { manager, read, names, saveConfig } = makeRecordStore(
			{
				P: { id: "p-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-p", apiKey: "p-key" },
				default: {
					id: "default-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "model-default",
					apiKey: "d-key",
				},
			},
			"P",
		)
		const shared: Record<string, unknown> = {
			currentApiConfigName: "P",
			apiProvider: providerIdentifiers.anthropic,
		}
		const setValues = vi.fn().mockImplementation(async (values: RooCodeSettings) => {
			Object.assign(shared, values)
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: {
				setValues,
				getValue: vi.fn((key: string) => shared[key]),
			},
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: manager,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ timeFormat: "24h" })

		// The dispatch fact: one record write, to the fallback record, carrying the display payload.
		expect(saveConfig.mock.calls.length).toBe(1)
		expect(saveConfig.mock.calls[0]?.[0]).toBe("default")
		expect(saveConfig.mock.calls[0]?.[1]).toMatchObject({ timeFormat: "24h" })
		// The state fact: the fallback record is the one replaced, and it keeps the contract above -
		// the unmentioned secret comes back and the field the payload never named does not, while
		// the record in force is untouched and the store gained no record.
		const targeted = read("default")
		expect(targeted?.apiProvider).toBe(providerIdentifiers.anthropic)
		expect(targeted?.apiKey).toBe("d-key")
		expect(targeted?.apiModelId).toBeUndefined()
		expect(read("P")?.apiModelId).toBe("model-p")
		expect(names()).toEqual(["P", "default"])
		// And the selection did not move.
		expect(shared.currentApiConfigName).toBe("P")
	})

	it("falls back to the default record when the payload names no profile and the store names none", async () => {
		// The remaining shape of the same decision: nothing names a profile anywhere, so the fallback
		// is the answer, and the fallback must still be the string the rest of the store uses
		// rather than an unset name. The record is read from the real manager for the reason the
		// rows above give (row 4795553781).
		const { manager, read, names, saveConfig } = makeRecordStore(
			{
				P: { id: "p-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-p", apiKey: "p-key" },
				default: {
					id: "default-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "model-default",
					apiKey: "d-key",
				},
			},
			"",
		)
		const shared: Record<string, unknown> = {}
		const setValues = vi.fn().mockImplementation(async (values: RooCodeSettings) => {
			Object.assign(shared, values)
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: {
				setValues,
				getValue: vi.fn((key: string) => shared[key]),
			},
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: manager,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "mock-key" })

		// The dispatch fact: one record write, to the fallback record, carrying the payload.
		expect(saveConfig.mock.calls.length).toBe(1)
		expect(saveConfig.mock.calls[0]?.[0]).toBe("default")
		expect(saveConfig.mock.calls[0]?.[1]).toMatchObject({
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "mock-key",
		})
		// The state fact: the fallback record holds the payload, the record in force is untouched, and
		// the store gained no record.
		const targeted = read("default")
		expect(targeted?.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(targeted?.openRouterApiKey).toBe("mock-key")
		expect(read("P")?.apiModelId).toBe("model-p")
		expect(names()).toEqual(["P", "default"])
	})

	it("keeps the record target on the selection the call started with when a sibling activation lands mid-call", async () => {
		// Review row 4795553792 (Minor, Data Integrity & Integration, Heavy lift, created
		// 2026-12-04T05:02:12Z): a payload that names provider settings and no profile reads the
		// shared selection after two awaits - the shared write and the view-pair invalidation -
		// so a sibling activation landing during either await moves the target onto the profile
		// that activation just selected. The shared store then carries that profile settings
		// while this payload settings land in its record, and the record and the shared store
		// disagree. The target is read before the first await, so the record write and the
		// shared write are resolved against one selection.
		const { manager, read, names, saveConfig } = makeRecordStore(
			{
				A: { id: "a-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-a", apiKey: "a-key" },
				B: { id: "b-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-b", apiKey: "b-key" },
			},
			"A",
		)
		const shared: Record<string, unknown> = {
			currentApiConfigName: "A",
			apiProvider: providerIdentifiers.anthropic,
		}
		// The sibling activation lands while this call is between its awaits: it writes its own
		// settings into the shared store and moves the selection to B.
		const setValues = vi.fn().mockImplementation(async (values: RooCodeSettings) => {
			Object.assign(shared, values)
			shared.currentApiConfigName = "B"
			shared.apiProvider = providerIdentifiers.anthropic
			shared.apiModelId = "model-b"
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: {
				setValues,
				getValue: vi.fn((key: string) => shared[key]),
			},
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: manager,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "mock-key" })

		// The dispatch fact: one record write, to the record the selection named when the call
		// started - not to the one the sibling activation moved the selection onto.
		expect(saveConfig.mock.calls.length).toBe(1)
		expect(saveConfig.mock.calls[0]?.[0]).toBe("A")
		expect(saveConfig.mock.calls[0]?.[1]).toMatchObject({
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "mock-key",
		})
		// The state fact: the call-start record holds the payload, and the record the sibling
		// activation selected keeps the settings that activation wrote, so each record holds the
		// settings the store attributes to it.
		const targeted = read("A")
		expect(targeted?.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(targeted?.openRouterApiKey).toBe("mock-key")
		expect(read("B")?.apiModelId).toBe("model-b")
		expect(read("B")?.openRouterApiKey).toBeUndefined()
		expect(names()).toEqual(["A", "B"])
		// And the selection ended where the sibling activation left it.
		expect(shared.currentApiConfigName).toBe("B")
	})

	it("keeps the record target on the name the payload carries when a sibling activation lands mid-call", async () => {
		// The control for the row above: a payload that names its own record never reads the
		// selection, so a sibling activation moving it changes nothing. This row passes on the
		// code before the fix and on the fixed one, which is what makes it a control for the
		// move rather than a second regression.
		const { manager, read, names, saveConfig } = makeRecordStore(
			{
				A: { id: "a-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-a", apiKey: "a-key" },
				B: { id: "b-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-b", apiKey: "b-key" },
				C: { id: "c-id", apiProvider: providerIdentifiers.anthropic, apiModelId: "model-c", apiKey: "c-key" },
			},
			"A",
		)
		const shared: Record<string, unknown> = {
			currentApiConfigName: "A",
			apiProvider: providerIdentifiers.anthropic,
		}
		const setValues = vi.fn().mockImplementation(async (values: RooCodeSettings) => {
			Object.assign(shared, values)
			// The sibling activation moves the selection while this call is in flight.
			shared.currentApiConfigName = "C"
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: {
				setValues,
				getValue: vi.fn((key: string) => shared[key]),
			},
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: manager,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({
			currentApiConfigName: "B",
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "mock-key",
		})

		// The dispatch fact: the payload name is the target, and the shared write carried it.
		expect(saveConfig.mock.calls.length).toBe(1)
		expect(saveConfig.mock.calls[0]?.[0]).toBe("B")
		expect(setValues).toHaveBeenCalledWith(expect.objectContaining({ currentApiConfigName: "B" }))
		// The state fact: the named record holds the payload, and the record the activation
		// selected holds none of it.
		const targeted = read("B")
		expect(targeted?.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(targeted?.openRouterApiKey).toBe("mock-key")
		expect(read("C")?.openRouterApiKey).toBeUndefined()
		expect(names()).toEqual(["A", "B", "C"])
		expect(shared.currentApiConfigName).toBe("C")
	})

	it("rejects a name-only selection of a profile that has no record, before writing anything", async () => {
		// A name with no record is the same mismatch in another shape: the stored name
		// changes while no settings come with it.
		const setValues = vi.fn().mockResolvedValue(undefined)
		const activate = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("default-id")
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			getProviderProfileEntry: vi.fn().mockReturnValue(undefined),
			invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
			providerSettingsManager: { saveConfig },
			activateProviderProfile: activate,
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await expect(api.setConfiguration({ currentApiConfigName: "ghost" })).rejects.toThrow(
			'Profile with name "ghost" does not exist',
		)

		expect(setValues).not.toHaveBeenCalled()
		expect(activate).not.toHaveBeenCalled()
		expect(saveConfig).not.toHaveBeenCalled()
		expect(provider.postStateToWebview).not.toHaveBeenCalled()
	})

	// Review row 4784331782 (Major, Data Integrity & Integration, created 2026-12-03T12:00:25Z):
	// a rejected view-state write stopped everything after it, so the caller learned about a
	// failed per-view clear while the profile record, the mode mappings and the refresh never
	// ran. The row below pins the contract the review asks for: the per-view clear is recovery
	// for one view, not part of the shared save, so the shared save still finishes and the
	// report says which writes committed.
	it("keeps the profile save, the mode mappings and the refresh when the pin clear fails", async () => {
		const pinClearFailure = new Error("the view state record did not land")
		const calls: string[] = []
		const record = (step: string) => async () => {
			calls.push(step)
		}
		const setValues = vi.fn().mockImplementation(async () => {
			await record("setValues")()
		})
		const invalidate = vi.fn().mockImplementation(async () => {
			await record("invalidate")()
			throw pinClearFailure
		})
		const saveConfig = vi.fn().mockImplementation(async () => {
			await record("saveConfig")()
			return "beta-id"
		})
		const setModeConfig = vi.fn().mockImplementation(async () => {
			await record("setModeConfig")()
		})
		const postStateToWebview = vi.fn().mockImplementation(async () => {
			await record("post")()
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			invalidateViewLocalProfileForSettingsChange: invalidate,
			providerSettingsManager: { saveConfig },
			setModeConfig,
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const payload: RooCodeSettings = {
			currentApiConfigName: "beta",
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-b",
			modeApiConfigs: { code: "b-code" },
		}
		const failure = await api.setConfiguration(payload).then(
			() => undefined,
			(error: unknown) => error,
		)

		// Every write the payload asks for still happens: only the per-view clear failed.
		expect(calls).toEqual(["setValues", "invalidate", "saveConfig", "setModeConfig", "post"])
		expect(invalidate).toHaveBeenCalledExactlyOnceWith(payload)
		// The record write is the partial one: the payload names provider settings and the record
		// keeps the fields it never named (row 4795553796).
		expect(saveConfig).toHaveBeenCalledExactlyOnceWith("beta", payload, {
			preserveOmittedFields: true,
		})
		expect(setModeConfig).toHaveBeenCalledExactlyOnceWith("code", "b-code")
		expect(postStateToWebview).toHaveBeenCalledOnce()
		// The caller gets the write report: committed, failed, and the first failure.
		const report = isWriteReport(failure)
			? failure
			: expect.unreachable(
					`the pin clear failure must reach the caller as a write report, got ${String(failure)}`,
				)
		// The same shape ContextProxy.spec.ts:310-311 uses for SettingsWriteError: instance first,
		// then the name, so the export has a reader outside this file.
		expect(report).toBeInstanceOf(ProfilePinClearError)
		expect(report.name).toBe("ProfilePinClearError")
		expect(report.committed).toEqual(["shared settings", "profile record", "mode mappings", "webview state"])
		expect(report.failed).toEqual(["sidebar profile pair"])
		expect(report.cause).toBe(pinClearFailure)
	})

	it("retries the pin clear on the next call and reports the writes without mode mappings", async () => {
		const pinClearFailure = new Error("the view state record did not land")
		const setValues = vi.fn().mockResolvedValue(undefined)
		const invalidate = vi.fn().mockRejectedValueOnce(pinClearFailure).mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("beta-id")
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			invalidateViewLocalProfileForSettingsChange: invalidate,
			providerSettingsManager: { saveConfig },
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())
		const payload: RooCodeSettings = {
			currentApiConfigName: "beta",
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "model-b",
		}

		const first = await api.setConfiguration(payload).then(
			() => undefined,
			(error: unknown) => error,
		)
		const report = isWriteReport(first)
			? first
			: expect.unreachable(`the pin clear failure must reach the caller as a write report, got ${String(first)}`)
		// No mode mappings were asked for, so the report lists only the writes that ran.
		expect(report.committed).toEqual(["shared settings", "profile record", "webview state"])
		expect(report.failed).toEqual(["sidebar profile pair"])
		// The failed clear was not remembered as done: the next call attempts it again.
		await api.setConfiguration(payload)
		expect(invalidate).toHaveBeenCalledTimes(2)
		expect(invalidate).toHaveBeenNthCalledWith(2, payload)
		expect(saveConfig).toHaveBeenCalledTimes(2)
		expect(postStateToWebview).toHaveBeenCalledTimes(2)
	})

	// The other branch, measured after the profile-selection change: a name-only payload
	// never asks for the per-view clear, because the activation carries the new pair itself.
	// A pin clear that is broken cannot block it, and no profile record is written on it.
	it("cannot be blocked by the pin clear on the name-only path", async () => {
		const calls: string[] = []
		const invalidate = vi.fn().mockImplementation(async () => {
			calls.push("invalidate")
			throw new Error("the view state record did not land")
		})
		const setValues = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("b-id")
		const postStateToWebview = vi.fn().mockImplementation(async () => {
			calls.push("post")
		})
		const activate = vi.fn().mockImplementation(async () => {
			calls.push("activate")
			// The activation posts the state once itself (ClineProvider.ts).
			await postStateToWebview()
		})
		const provider = {
			context: {},
			on: vi.fn(),
			log: vi.fn(),
			contextProxy: { setValues },
			getProviderProfileEntry: vi.fn().mockReturnValue({ name: "B", id: "b-id" }),
			activateProviderProfile: activate,
			invalidateViewLocalProfileForSettingsChange: invalidate,
			providerSettingsManager: { saveConfig },
			setModeConfig: vi.fn().mockResolvedValue(undefined),
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ currentApiConfigName: "B" })

		// The name is stripped from the shared write, the activation carries it, and no
		// record write and no per-view clear happen on this path.
		expect(setValues).toHaveBeenCalledExactlyOnceWith({})
		expect(activate).toHaveBeenCalledExactlyOnceWith({ name: "B" })
		expect(invalidate).not.toHaveBeenCalled()
		expect(saveConfig).not.toHaveBeenCalled()
		// The activation posts once inside itself and setConfiguration posts once at the end.
		expect(postStateToWebview).toHaveBeenCalledTimes(2)
		expect(calls).toEqual(["activate", "post", "post"])
	})
	// The same invariant sentence as the TLA+ invariant FailedClearIsReported:
	// a pin clear that failed is never silent, and a pin clear that did not fail never
	// raises a report. docs/architecture/tla/AGENTS.md step 10: "Write a property test from
	// the same invariant sentence. Run it on the real code." The domain is enumerated, so
	// this row checks every case rather than a sample of it.
	it("reports a failed pin clear and only a failed pin clear", async () => {
		const outcomes = ["failed", "ok"] as const
		const payloads: { title: string; value: RooCodeSettings }[] = [
			{
				title: "explicit with mode mappings",
				value: {
					currentApiConfigName: "beta",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "model-b",
					modeApiConfigs: { code: "b-code" },
				},
			},
			{
				title: "explicit without mode mappings",
				value: { currentApiConfigName: "beta", apiProvider: providerIdentifiers.anthropic },
			},
			{
				title: "name only",
				value: { currentApiConfigName: "B" },
			},
		]
		for (const payload of payloads) {
			for (const outcome of outcomes) {
				const label = `${payload.title} with a pin clear that came out ${outcome}`
				const ran: string[] = []
				const setValues = vi.fn().mockImplementation(async () => {
					ran.push("shared settings")
				})
				const invalidate = vi.fn().mockImplementation(async () => {
					if (outcome === "failed" && payload.title !== "name only") {
						throw new Error("the view state record did not land")
					}
				})
				const saveConfig = vi.fn().mockImplementation(async () => {
					ran.push("profile record")
					return "b-id"
				})
				const setModeConfig = vi.fn().mockImplementation(async () => {
					ran.push("mode mappings")
				})
				const postStateToWebview = vi.fn().mockImplementation(async () => {
					ran.push("webview state")
				})
				const provider = {
					context: {},
					on: vi.fn(),
					log: vi.fn(),
					contextProxy: { setValues },
					getProviderProfileEntry: vi.fn().mockReturnValue({ name: "B", id: "b-id" }),
					activateProviderProfile: vi.fn().mockResolvedValue(undefined),
					invalidateViewLocalProfileForSettingsChange: invalidate,
					providerSettingsManager: { saveConfig },
					setModeConfig,
					postStateToWebview,
				} as unknown as ClineProvider
				const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
				const api = new API(outputChannel, provider, makeClineProviderFactory())

				const failure = await api.setConfiguration(payload.value).then(
					() => undefined,
					(error: unknown) => error,
				)

				const expectReport = outcome === "failed" && payload.title !== "name only"
				if (!expectReport) {
					expect(failure, label).toBeUndefined()
					continue
				}
				const report = isWriteReport(failure)
					? failure
					: expect.unreachable(`a failed pin clear must reach the caller as a report: ${label}`)
				// The report names exactly the writes that ran, and nothing else.
				expect(report.committed, label).toEqual(ran)
				expect(report.failed, label).toEqual(["sidebar profile pair"])
				// Every write the payload asked for ran, so the list is the asked-for set.
				expect(ran.includes("profile record"), label).toBe(true)
				expect(ran.includes("webview state"), label).toBe(true)
				expect(ran.includes("mode mappings"), label).toBe(payload.value.modeApiConfigs !== undefined)
			}
		}
	})
	describe("the display settings", () => {
		const setup = () => {
			const setValues = vi.fn().mockResolvedValue(undefined)
			const log = vi.fn()
			const provider = {
				context: {},
				on: vi.fn(),
				log,
				contextProxy: { setValues },
				getProviderProfileEntry: vi.fn().mockReturnValue({ name: "default", id: "default-id" }),
				invalidateViewLocalProfileForSettingsChange: vi.fn().mockResolvedValue(undefined),
				providerSettingsManager: {
					saveConfig: vi.fn().mockResolvedValue("default-id"),
					setModeConfig: vi.fn(),
				},
				activateProviderProfile: vi.fn().mockResolvedValue(undefined),
				postStateToWebview: vi.fn().mockResolvedValue(undefined),
			} as unknown as ClineProvider
			const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
			return { api: new API(outputChannel, provider, makeClineProviderFactory()), setValues, log }
		}

		it.each([
			["timeFormat", "24h"],
			["dateFormat", "ymd"],
			["showRelativeTimes", false],
		])("stores a valid %s = %j", async (key, value) => {
			const { api, setValues, log } = setup()

			await api.setConfiguration({ [key]: value })

			expect(setValues).toHaveBeenCalledWith({ [key]: value })
			expect(log).not.toHaveBeenCalled()
		})

		it("rejects when a setting cannot be stored, and writes nothing after the settings", async () => {
			const { api, setValues } = setup()
			setValues.mockRejectedValue(new Error("storage unavailable"))
			const provider = api["sidebarProvider"]

			await expect(api.setConfiguration({ timeFormat: "24h", currentApiConfigName: "default" })).rejects.toThrow(
				"storage unavailable",
			)

			expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
			expect(provider.postStateToWebview).not.toHaveBeenCalled()
		})

		it.each([
			["timeFormat", "13h"],
			["dateFormat", "dd/mm"],
			["showRelativeTimes", "yes"],
		])("ignores an invalid %s = %j, and keeps the other values", async (key, value) => {
			const { api, setValues, log } = setup()

			// A hand-written value that the typed signature does not allow.
			await api.setConfiguration({ [key]: value, soundEnabled: true } as unknown as RooCodeSettings)

			expect(setValues).toHaveBeenCalledWith({ soundEnabled: true })
			expect(log).toHaveBeenCalledWith(`[setConfiguration] Ignored an invalid value for ${key}`)
		})
	})
})
