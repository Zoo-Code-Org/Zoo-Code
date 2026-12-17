// npx vitest src/core/config/__tests__/importExport.spec.ts

import fs from "fs/promises"
import { z } from "zod"
import { providerSettingsSchema } from "@roo-code/types"
import * as path from "path"

import * as vscode from "vscode"

import { TelemetryService } from "@roo-code/telemetry"

import { clearAllMocks } from "../../../test-utils/reset"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"

import {
	importSettings,
	importSettingsFromFile,
	importSettingsFromPath,
	importSettingsWithFeedback,
	exportSettings,
	withCommandListLock,
} from "../importExport"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { ContextProxy, ProviderSettingsConflictError } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY } from "../activeProviderSettings"
import { CustomModesManager } from "../CustomModesManager"
import { Package } from "../../../shared/package"
import { flushMacrotasks } from "../../../test-utils/timers"
import { makeWorkspaceConfiguration } from "../../../test-utils/vscode"
import { safeWriteJson } from "../../../utils/safeWriteJson"

import type { Mock } from "vitest"
import { providerIdentifiers, retiredProviderIdentifiers } from "@roo-code/types/provider-identifiers"

function createDeferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise
	})
	return { promise, resolve }
}

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn(),
		}),
	},
	window: {
		showOpenDialog: vi.fn(),
		showSaveDialog: vi.fn(),
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
	},
	Uri: {
		file: vi.fn((filePath) => ({ fsPath: filePath })),
	},
	ConfigurationTarget: {
		Global: 1,
		Workspace: 2,
		WorkspaceFolder: 3,
	},
}))

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
		mkdir: vi.fn(),
		writeFile: vi.fn(),
		access: vi.fn(),
		constants: {
			F_OK: 0,
			R_OK: 4,
		},
	},
	readFile: vi.fn(),
	mkdir: vi.fn(),
	writeFile: vi.fn(),
	access: vi.fn(),
	constants: {
		F_OK: 0,
		R_OK: 4,
	},
}))

vi.mock("os", () => ({
	default: {
		homedir: vi.fn(() => "/mock/home"),
	},
	homedir: vi.fn(() => "/mock/home"),
}))

vi.mock("../../../utils/safeWriteJson")

// Mock buildApiHandler to avoid issues with provider instantiation in tests
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockImplementation((config) => {
		// Return different model info based on the provider and model
		const getModelInfo = () => {
			if (
				config.apiProvider === providerIdentifiers.anthropic &&
				config.apiModelId === "claude-3-5-sonnet-20241022"
			) {
				return {
					id: "claude-3-5-sonnet-20241022",
					info: {
						supportsReasoningBudget: true,
						requiredReasoningBudget: true,
					},
				}
			}
			// Default fallback
			return {
				id: config.apiModelId || "claude-sonnet-4-5",
				info: {
					supportsReasoningBudget: false,
					requiredReasoningBudget: false,
				},
			}
		}

		return {
			getModel: vi.fn().mockReturnValue(getModelInfo()),
		}
	}),
}))

describe("importExport", () => {
	let mockProviderSettingsManager: ReturnType<typeof vi.mocked<ProviderSettingsManager>>
	let mockContextProxy: ReturnType<typeof vi.mocked<ContextProxy>>
	let mockExtensionContext: vscode.ExtensionContext
	let mockCustomModesManager: ReturnType<typeof vi.mocked<CustomModesManager>>

	beforeEach(() => {
		clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		mockProviderSettingsManager = {
			export: vi.fn(),
			import: vi.fn(),
			listConfig: vi.fn(),
		} as unknown as ReturnType<typeof vi.mocked<ProviderSettingsManager>>

		mockProviderSettingsManager.getStoredProfiles = mockProviderSettingsManager.export

		mockContextProxy = {
			setValues: vi.fn(),
			setValue: vi.fn(),
			export: vi.fn().mockImplementation(() => {
				return Promise.resolve({})
			}),
			setProviderSettings: vi.fn(),
			withProviderSettingsMutation: vi.fn(
				async (operation: Parameters<ContextProxy["withProviderSettingsMutation"]>[0]) =>
					operation((values, name) => mockContextProxy.setProviderSettings(values, name)),
			),
			getValue: vi.fn(),
		} as unknown as ReturnType<typeof vi.mocked<ContextProxy>>

		mockCustomModesManager = { updateCustomMode: vi.fn() } as unknown as ReturnType<
			typeof vi.mocked<CustomModesManager>
		>

		const map = new Map<string, string>()

		// Secrets are Map-backed so real ProviderSettingsManager instances can
		// round-trip configs; the rest of the context comes from the shared builder.
		const baseContext = makeExtensionContext()
		mockExtensionContext = makeExtensionContext({
			secrets: {
				...baseContext.secrets,
				get: vi.fn().mockImplementation((key: string) => {
					return map.get(key)
				}),
				store: vi.fn().mockImplementation((key: string, value: string) => {
					return map.set(key, value)
				}),
			},
		})
	})

	// A configuration double that records what each layer holds, so a case can
	// assert the layer an operation left behind instead of the calls it made. A
	// call assertion passes when the undo is attempted and its effect is lost;
	// only the layer can fail then. `inspect()` reports the recorded layer, so
	// the rollback sees its own write, as the real API does.
	function mockLayeredCommandListConfig(prior: Record<string, string[] | undefined>, rejectKey?: string) {
		const layers: Record<string, string[] | undefined> = { ...prior }
		const config = makeWorkspaceConfiguration()
		const update = vi.mocked(config.update)
		update.mockImplementation(async (key: string, value: string[] | undefined) => {
			if (key === rejectKey) {
				throw new Error(`${key} write failed`)
			}
			layers[key] = value
		})
		vi.mocked(config.inspect).mockImplementation((key: string) => ({ key, globalValue: layers[key] }))
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
		return { update, layers }
	}

	describe("importSettingsFromPath persistence", () => {
		const validFileContent = JSON.stringify({
			providerProfiles: {
				currentApiConfigName: "test",
				apiConfigs: {
					test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
				},
			},
			globalSettings: { mode: "code" },
		})
		const previousProviderProfiles = {
			currentApiConfigName: "default",
			apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
		}
		const profileMetadata = [
			{ name: "test", id: "test-id", apiProvider: providerIdentifiers.openai },
			{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
		]

		beforeEach(() => {
			;(fs.readFile as Mock).mockResolvedValue(validFileContent)
			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
			mockProviderSettingsManager.import.mockResolvedValue(undefined)
			mockProviderSettingsManager.listConfig.mockResolvedValue(profileMetadata)
			mockContextProxy.setValues.mockResolvedValue(undefined)
			mockContextProxy.setValue.mockResolvedValue(undefined)
			mockContextProxy.setProviderSettings.mockResolvedValue(undefined)
		})

		it.each([undefined, "removed-provider"])(
			"rejects an import with only unbound credentials: %s",
			async (apiProvider) => {
				;(fs.readFile as Mock).mockResolvedValue(
					JSON.stringify({
						providerProfiles: {
							currentApiConfigName: "unbound",
							apiConfigs: { unbound: { apiProvider, apiKey: "unbound-key", id: "unbound-id" } },
						},
						globalSettings: {
							mode: "code",
							customModes: [{ slug: "probe", name: "Probe", roleDefinition: "Probe", groups: [] }],
						},
					}),
				)
				const result = await importSettingsFromPath("/mock/path/settings.json", {
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})
				expect(result).toMatchObject({ success: false, error: expect.stringContaining("no provider") })
				expect(mockContextProxy.setValues).not.toHaveBeenCalled()
				expect(mockContextProxy.setProviderSettings).not.toHaveBeenCalled()
				expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
				expect(mockCustomModesManager.updateCustomMode).not.toHaveBeenCalled()
			},
		)
		it.each([undefined, ""])("imports a keyless explicit provider: %s", async (apiKey) => {
			;(fs.readFile as Mock).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "keyless",
						apiConfigs: {
							keyless: { apiProvider: providerIdentifiers.anthropic, apiKey, id: "keyless-id" },
						},
					},
					globalSettings: {},
				}),
			)
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result.success).toBe(true)
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(
				expect.objectContaining({ apiProvider: providerIdentifiers.anthropic }),
				"keyless",
			)
		})
		it("keeps an unbound imported profile inactive and retains its recovery data", async () => {
			;(fs.readFile as Mock).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "unbound",
						apiConfigs: {
							unbound: { apiProvider: "removed-provider", apiKey: "recovery-key", id: "unbound-id" },
							bound: { apiProvider: providerIdentifiers.openai, id: "bound-id" },
						},
					},
					globalSettings: {},
				}),
			)
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result.success).toBe(true)
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(
				expect.objectContaining({ apiProvider: providerIdentifiers.openai }),
				"bound",
			)
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith(
				expect.objectContaining({
					currentApiConfigName: "bound",
					apiConfigs: expect.objectContaining({
						unbound: expect.objectContaining({ apiKey: "recovery-key" }),
					}),
				}),
			)
		})

		it("rejects a global-only import before writes when the saved selection has unbound credentials", async () => {
			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "unbound",
				apiConfigs: { unbound: { id: "unbound-id", apiKey: "recovery-key" } },
			})
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					providerProfiles: { currentApiConfigName: "none", apiConfigs: {} },
					globalSettings: { mode: "code" },
				}),
			)
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result).toMatchObject({ success: false, error: expect.stringContaining("no provider") })
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
		})

		it("retains existing unbound credentials during an internal import merge", async () => {
			const manager = new ProviderSettingsManager(mockExtensionContext)
			await manager.import({
				currentApiConfigName: "recovery",
				apiConfigs: { recovery: { id: "recovery-id", apiKey: "recovery-key" } },
			})
			const proxy = new ContextProxy(mockExtensionContext)
			await proxy.initialize()
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: manager,
				contextProxy: proxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result.success).toBe(true)
			expect((await manager.getStoredProfiles()).apiConfigs.recovery.apiKey).toBe("recovery-key")
			expect((await manager.export()).apiConfigs.recovery.apiKey).toBeUndefined()
		})

		it("rejects a stale import before custom modes, command lists or global state change", async () => {
			const manager = new ProviderSettingsManager(mockExtensionContext)
			await manager.saveConfig("prior", { apiProvider: providerIdentifiers.openai, id: "prior-id" })
			const stale = new ContextProxy(mockExtensionContext)
			await stale.initialize()
			const other = new ContextProxy(mockExtensionContext)
			await other.initialize()
			await other.setProviderSettings({ apiProvider: providerIdentifiers.openai }, "prior")
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "next",
						apiConfigs: { next: { apiProvider: providerIdentifiers.openai, id: "next-id" } },
					},
					globalSettings: {
						mode: "code",
						allowedCommands: ["imported"],
						customModes: [{ slug: "probe", name: "Probe", roleDefinition: "Probe", groups: [] }],
					},
				}),
			)
			vi.mocked(mockExtensionContext.globalState.update).mockClear()
			vi.mocked(vscode.workspace.getConfiguration).mockClear()
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: manager,
				contextProxy: stale,
				customModesManager: mockCustomModesManager,
			})
			expect(result).toMatchObject({ success: false, error: expect.stringContaining("another window") })
			expect(mockCustomModesManager.updateCustomMode).not.toHaveBeenCalled()
			expect(mockExtensionContext.globalState.update).not.toHaveBeenCalled()
			expect(vscode.workspace.getConfiguration).not.toHaveBeenCalled()
		})

		it.each([undefined, 0, 3])(
			"imports an overlapping provider rate limit without taking the provider lock twice: %s",
			async (profileLimit) => {
				const context = makeExtensionContext({
					...mockExtensionContext,
					globalStorageUri: makeUri(`/mock/import-rate-${profileLimit ?? "unset"}`),
				})
				const manager = new ProviderSettingsManager(context)
				await manager.saveConfig("local", {
					id: "local-id",
					apiProvider: providerIdentifiers.openai,
					openAiApiKey: "local-key",
				})
				const proxy = new ContextProxy(context)
				await proxy.initialize()
				vi.mocked(fs.readFile).mockResolvedValue(
					JSON.stringify({
						providerProfiles: {
							currentApiConfigName: "limited",
							apiConfigs: {
								limited: {
									apiProvider: providerIdentifiers.openai,
									id: "limited-id",
									rateLimitSeconds: profileLimit,
								},
							},
						},
						globalSettings: { rateLimitSeconds: 7 },
					}),
				)
				let timer: ReturnType<typeof setTimeout> | undefined
				try {
					const result = await Promise.race([
						importSettingsFromPath("/mock/path/settings.json", {
							providerSettingsManager: manager,
							contextProxy: proxy,
							customModesManager: mockCustomModesManager,
						}),
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => reject(new Error("Import waited on its own provider lock")), 2000)
						}),
					])
					expect(result.success).toBe(true)
					expect(proxy.getProviderSettings().rateLimitSeconds).toBe(profileLimit)
					expect((await manager.getStoredProfiles()).apiConfigs.limited.rateLimitSeconds).toBe(profileLimit)
					expect((await manager.getStoredProfiles()).apiConfigs.local.openAiApiKey).toBe("local-key")
					expect((await manager.getStoredProfiles()).apiConfigs.local.rateLimitSeconds).toBeUndefined()
				} finally {
					clearTimeout(timer)
				}
			},
		)

		it("holds the active-writer fence until the saved-profile import finishes", async () => {
			const manager = new ProviderSettingsManager(mockExtensionContext)
			await manager.saveConfig("prior", { apiProvider: providerIdentifiers.openai, id: "prior-id" })
			const proxy = new ContextProxy(mockExtensionContext)
			await proxy.initialize()
			await proxy.setProviderSettings({ apiProvider: providerIdentifiers.openai }, "prior")
			const entered = createDeferred<void>()
			const release = createDeferred<void>()
			const realImport = manager.import.bind(manager)
			vi.spyOn(manager, "import").mockImplementation(async (profiles) => {
				entered.resolve()
				await release.promise
				await realImport(profiles)
			})
			const imported = importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: manager,
				contextProxy: proxy,
				customModesManager: mockCustomModesManager,
			})
			let competing: Promise<void> | undefined
			let namedWriteStarted = false
			try {
				await Promise.race([
					entered.promise,
					imported.then(() => {
						throw new Error("Import finished before the saved write")
					}),
				])
				const other = new ContextProxy(mockExtensionContext)
				await other.initialize()
				competing = other.withProviderSettingsMutation(async (commit) => {
					namedWriteStarted = true
					await manager.saveConfig("concurrent", {
						apiProvider: providerIdentifiers.openai,
						openAiApiKey: "concurrent-key",
						id: "concurrent-id",
					})
					await commit(
						{ apiProvider: providerIdentifiers.openai, openAiApiKey: "concurrent-key" },
						"concurrent",
					)
				})
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect(namedWriteStarted).toBe(false)
			} finally {
				release.resolve()
				await Promise.allSettled([imported, ...(competing ? [competing] : [])])
			}
			expect((await imported).success).toBe(true)
			await competing
			expect((await manager.export()).apiConfigs.concurrent.openAiApiKey).toBe("concurrent-key")
		})

		it("waits for each provider-state write before reporting success", async () => {
			const providerSettingsWrite = createDeferred<void>()
			const profileMetadataWrite = createDeferred<void>()
			mockContextProxy.setValue.mockImplementation((key) => {
				if (key === "listApiConfigMeta") return profileMetadataWrite.promise
				return Promise.resolve()
			})
			mockContextProxy.setProviderSettings.mockReturnValue(providerSettingsWrite.promise)

			const resultPromise = importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})
			let settled = false
			void resultPromise.then(() => {
				settled = true
			})

			await vi.waitFor(() =>
				expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(expect.any(Object), "test"),
			)
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("currentApiConfigName", expect.anything())
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("listApiConfigMeta", expect.anything())
			expect(settled).toBe(false)
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()

			providerSettingsWrite.resolve()
			await vi.waitFor(() =>
				expect(mockContextProxy.setValue).toHaveBeenCalledWith("listApiConfigMeta", profileMetadata),
			)
			expect(settled).toBe(false)

			profileMetadataWrite.resolve()
			await expect(resultPromise).resolves.toMatchObject({ success: true })
		})

		it("reports failure without continuing after a provider-state write rejects", async () => {
			mockContextProxy.setProviderSettings.mockRejectedValueOnce(new Error("current profile write failed"))

			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toEqual({ success: false, error: "current profile write failed" })
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("currentApiConfigName", expect.anything())
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("listApiConfigMeta", expect.anything())
		})

		it.each(["active conflict", "global write"])(
			"keeps same-named saved credentials after %s rejects",
			async (failure) => {
				const manager = new ProviderSettingsManager(mockExtensionContext)
				vi.mocked(fs.readFile).mockResolvedValue(
					JSON.stringify({
						providerProfiles: {
							currentApiConfigName: "test",
							apiConfigs: {
								test: {
									apiProvider: providerIdentifiers.openai,
									openAiApiKey: "new-key",
									id: "test-id",
								},
							},
						},
					}),
				)
				await manager.saveConfig("test", {
					apiProvider: providerIdentifiers.openai,
					openAiApiKey: "prior-key",
					id: "test-id",
				})
				if (failure === "active conflict")
					mockContextProxy.setProviderSettings.mockImplementationOnce(async () => {
						await manager.saveConfig("unrelated", {
							apiProvider: providerIdentifiers.openai,
							openAiApiKey: "concurrent-key",
							id: "concurrent-id",
						})
						throw new ProviderSettingsConflictError()
					})
				else mockContextProxy.setValues.mockRejectedValueOnce(new Error("global write failed"))
				const result = await importSettingsFromPath("/mock/path/settings.json", {
					providerSettingsManager: manager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})
				expect(result.success).toBe(false)
				const saved = await manager.export()
				expect(saved.apiConfigs.test.openAiApiKey).toBe("prior-key")
				if (failure === "active conflict")
					expect(saved.apiConfigs.unrelated.openAiApiKey).toBe("concurrent-key")
			},
		)

		it("reports a final saved-profile write failure without rolling back shared profiles", async () => {
			mockProviderSettingsManager.import.mockRejectedValueOnce(new Error("profile store failed"))
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result).toMatchObject({ success: false, error: expect.stringContaining("profile store failed") })
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(expect.any(Object), "test")
			expect(mockProviderSettingsManager.import).toHaveBeenCalledTimes(1)
			expect(mockProviderSettingsManager.listConfig).not.toHaveBeenCalled()
		})

		it("reports which active profile changed if the final saved-profile write fails", async () => {
			const manager = new ProviderSettingsManager(mockExtensionContext)
			await manager.saveConfig("test", {
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "prior-saved-key",
				id: "test-id",
			})
			const proxy = new ContextProxy(mockExtensionContext)
			await proxy.initialize()
			await proxy.setProviderSettings(
				{
					apiProvider: providerIdentifiers.openai,
					openAiBaseUrl: "https://old.example.invalid/v1",
					openAiApiKey: "prior-active-key",
				},
				"prior-active",
			)
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "test",
						apiConfigs: {
							test: {
								apiProvider: providerIdentifiers.openai,
								openAiBaseUrl: "https://imported.example.invalid/v1",
								openAiApiKey: "imported-key",
								id: "test-id",
							},
						},
					},
				}),
			)
			vi.spyOn(manager, "import").mockRejectedValueOnce(new Error("profile store failed"))
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: manager,
				contextProxy: proxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining(
					'Active provider profile "test" changed, but the saved-profile write failed.',
				),
			})
			const fresh = new ContextProxy(mockExtensionContext)
			await fresh.initialize()
			expect(fresh.getProviderSettings()).toMatchObject({
				openAiBaseUrl: "https://imported.example.invalid/v1",
				openAiApiKey: "imported-key",
			})
			expect(fresh.getGlobalState("currentApiConfigName")).toBe("test")
			expect((await manager.export()).apiConfigs.test.openAiApiKey).toBe("prior-saved-key")
		})

		it.each(["read", "publish"])(
			"reports a completed import with a warning if metadata %s fails",
			async (failure) => {
				if (failure === "read")
					mockProviderSettingsManager.listConfig.mockRejectedValueOnce(new Error("metadata unavailable"))
				else mockContextProxy.setValue.mockRejectedValueOnce(new Error("metadata unavailable"))
				const result = await importSettingsFromPath("/mock/path/settings.json", {
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})
				expect(result.success).toBe(true)
				expect(result).toMatchObject({
					warnings: expect.arrayContaining([
						"Settings were imported, but the profile list could not be refreshed. Reload this window.",
					]),
				})
			},
		)

		it("retains the complete active profile when the imported snapshot store fails", async () => {
			const proxy = new ContextProxy(mockExtensionContext)
			await proxy.initialize()
			const previous = {
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://previous.example.invalid/v1",
				openAiApiKey: "previous-key",
			}
			await proxy.setProviderSettings(previous, "previous")
			const store = vi.mocked(mockExtensionContext.secrets.store)
			const originalStore = store.getMockImplementation()
			store.mockImplementation(async (key, value) => {
				if (
					key === ACTIVE_PROVIDER_SECRET_KEY &&
					z.object({ values: providerSettingsSchema }).parse(JSON.parse(value)).values.openAiBaseUrl ===
						"https://next.example.invalid/v1"
				) {
					throw new Error("active record failed")
				}
				await originalStore?.(key, value)
			})
			;(fs.readFile as Mock).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "next",
						apiConfigs: {
							next: {
								apiProvider: providerIdentifiers.openai,
								openAiBaseUrl: "https://next.example.invalid/v1",
								openAiApiKey: "next-key",
							},
						},
					},
					globalSettings: { currentApiConfigName: "next" },
				}),
			)
			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: proxy,
				customModesManager: mockCustomModesManager,
			})
			expect(result).toMatchObject({ success: false, error: expect.stringContaining("active record failed") })
			const reopened = new ContextProxy(mockExtensionContext)
			await reopened.initialize()
			expect(proxy.getGlobalState("currentApiConfigName")).toBe("previous")
			expect(proxy.getProviderSettings()).toMatchObject(previous)
			expect(reopened.getProviderSettings().apiProvider).toBeUndefined()
		})

		it("restores the prior command lists when a failure follows the state write", async () => {
			;(fs.readFile as Mock).mockResolvedValue(
				JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "test",
						apiConfigs: {
							test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
						},
					},
					globalSettings: { mode: "code", allowedCommands: ["imported"], deniedCommands: ["imported-deny"] },
				}),
			)

			// A double of the two keys the import writes. The failure below lands
			// after the state write, so only a restore puts these values back.
			const state: { allowedCommands?: string[]; deniedCommands?: string[] } = {
				allowedCommands: ["prior"],
				deniedCommands: ["prior-deny"],
			}
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands"
					? state.allowedCommands
					: key === "deniedCommands"
						? state.deniedCommands
						: undefined,
			)
			mockContextProxy.setValues.mockImplementation(async (values) => {
				if (values.allowedCommands) state.allowedCommands = values.allowedCommands
				if (values.deniedCommands) state.deniedCommands = values.deniedCommands
			})
			mockContextProxy.setValue.mockImplementation(async (key, value) => {
				if (key === "allowedCommands") state.allowedCommands = value as string[]
				if (key === "deniedCommands") state.deniedCommands = value as string[]
			})
			mockProviderSettingsManager.import.mockRejectedValueOnce(new Error("config store is locked"))
			// The pair's first half writes the configuration, so this case installs
			// its own double rather than inheriting one from an earlier case. It
			// records the layer each write leaves behind, so the assertions below read
			// the layer the undo restored, not the call that attempted it.
			const { update, layers } = mockLayeredCommandListConfig({
				allowedCommands: ["prior"],
				deniedCommands: ["prior-deny"],
			})

			const result = await importSettingsFromPath("/mock/path/settings.json", {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toMatchObject({ success: false, error: expect.stringContaining("config store is locked") })
			// The imported lists did reach extension state, so the values asserted
			// next were written over and had to be put back.
			expect(mockContextProxy.setValues).toHaveBeenCalledWith(
				expect.objectContaining({ allowedCommands: ["imported"], deniedCommands: ["imported-deny"] }),
			)
			// The pair wrote the configuration first, so the failure has both halves to
			// undo: the configuration layer by delta, the state copy from its snapshot.
			expect(layers.allowedCommands).toEqual(["prior"])
			expect(layers.deniedCommands).toEqual(["prior-deny"])
			// Secondary pin: the write sequence that produced the layers above.
			expect(update).toHaveBeenCalledWith("allowedCommands", ["imported"], vscode.ConfigurationTarget.Global)
			expect(update).toHaveBeenCalledWith("allowedCommands", ["prior"], vscode.ConfigurationTarget.Global)
			// Both stores hold the lists they held before the import.
			expect(state.allowedCommands).toEqual(["prior"])
			expect(state.deniedCommands).toEqual(["prior-deny"])
		})
	})

	describe("importSettings", () => {
		it("should return success: false when user cancels file selection", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue(undefined)

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toEqual({ success: false, error: "User cancelled file selection" })

			expect(vscode.window.showOpenDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				canSelectMany: false,
				defaultUri: expect.anything(), // Defaults to Downloads or last export path
			})

			expect(fs.readFile).not.toHaveBeenCalled()
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("should import settings successfully from a valid file", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "test",
					apiConfigs: {
						test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
					},
				},
				globalSettings: { mode: "code", autoApprovalEnabled: true },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)

			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test", id: "test-id", apiProvider: providerIdentifiers.openai },
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
			])

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.export).toHaveBeenCalled()

			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "test",
				apiConfigs: {
					default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" },
					test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
				},
				modeApiConfigs: {},
			})

			expect(mockContextProxy.setValues).toHaveBeenCalledWith({ mode: "code", autoApprovalEnabled: true })
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(expect.any(Object), "test")

			expect(mockContextProxy.setValue).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test", id: "test-id", apiProvider: providerIdentifiers.openai },
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
			])
		})

		it("should return success: false when file content is invalid", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			// Invalid content (missing required fields).
			const mockInvalidContent = JSON.stringify({
				providerProfiles: { apiConfigs: {} },
				globalSettings: {},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockInvalidContent)

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toEqual({
				success: false,
				error: "[providerProfiles.currentApiConfigName]: Invalid input: expected string, received undefined",
			})
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("round-trips a prompt cache TTL through export and import", async () => {
			// The knob rides the provider profile, so the export/import schema is the
			// only thing that can lose it. Both classes are exercised because a
			// schema that only accepted "1h" would still pass a one-sided test.
			const profiles = {
				currentApiConfigName: "cache",
				apiConfigs: {
					cache: {
						apiProvider: providerIdentifiers.anthropic,
						apiModelId: "claude-sonnet-4-5",
						apiKey: "test-key",
						id: "cache-id",
						promptCacheTtl: "1h" as const,
					},
					explicit: {
						apiProvider: providerIdentifiers.anthropic,
						apiModelId: "claude-sonnet-4-5",
						apiKey: "test-key",
						id: "explicit-id",
						promptCacheTtl: "5m" as const,
					},
				},
			}

			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({ fsPath: "/mock/path/export.json" })
			mockProviderSettingsManager.export.mockResolvedValue(profiles)
			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			const exported = (safeWriteJson as Mock).mock.calls.at(-1)?.[1]
			expect(exported.providerProfiles.apiConfigs.cache.promptCacheTtl).toBe("1h")
			expect(exported.providerProfiles.apiConfigs.explicit.promptCacheTtl).toBe("5m")

			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/export.json" }])
			;(fs.readFile as Mock).mockResolvedValue(JSON.stringify(exported))
			mockProviderSettingsManager.export.mockResolvedValue({ currentApiConfigName: "default", apiConfigs: {} })
			mockProviderSettingsManager.listConfig.mockResolvedValue([])

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith(
				expect.objectContaining({
					apiConfigs: expect.objectContaining({
						cache: expect.objectContaining({ promptCacheTtl: "1h" }),
						explicit: expect.objectContaining({ promptCacheTtl: "5m" }),
					}),
				}),
			)
		})

		it("should import settings successfully when globalSettings key is missing", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "test",
					apiConfigs: {
						test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
					},
				},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)

			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test", id: "test-id", apiProvider: providerIdentifiers.openai },
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
			])

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.export).toHaveBeenCalled()
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "test",
				apiConfigs: {
					default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" },
					test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
				},
				modeApiConfigs: {},
			})

			// Should call setValues with an empty object since globalSettings is missing.
			expect(mockContextProxy.setValues).toHaveBeenCalledWith({})
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(expect.any(Object), "test")
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test", id: "test-id", apiProvider: providerIdentifiers.openai },
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
			])
		})

		it("should return success: false when file content is not valid JSON", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			const mockInvalidJson = "{ this is not valid JSON }"
			;(fs.readFile as Mock).mockResolvedValue(mockInvalidJson)

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			expect(result.error).toMatch(/^Expected property name or '}' in JSON at position 2/)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("should return success: false when reading file fails", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			;(fs.readFile as Mock).mockRejectedValue(new Error("File read error"))

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result).toEqual({ success: false, error: "File read error" })
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			expect(mockContextProxy.setValues).not.toHaveBeenCalled()
		})

		it("should not clobber existing api configs", async () => {
			const providerSettingsManager = new ProviderSettingsManager(mockExtensionContext)
			await providerSettingsManager.saveConfig("openai", {
				apiProvider: providerIdentifiers.openai,
				id: "openai",
			})

			const configs = await providerSettingsManager.listConfig()
			expect(configs[0].name).toBe("default")
			expect(configs[1].name).toBe("openai")
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				globalSettings: { mode: "code" },
				providerProfiles: {
					currentApiConfigName: "anthropic",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "anthropic" } },
				},
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			if (result.success && "providerProfiles" in result) {
				expect(result.providerProfiles?.apiConfigs["openai"]).toBeDefined()
				expect(result.providerProfiles?.apiConfigs["default"]).toBeDefined()
				expect(result.providerProfiles?.apiConfigs["default"].apiProvider).toBe("anthropic")
			}
		})

		it("should call updateCustomMode for each custom mode in config", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const customModes = [
				{ slug: "mode1", name: "Mode One", roleDefinition: "Custom role one", groups: [] },
				{ slug: "mode2", name: "Mode Two", roleDefinition: "Custom role two", groups: [] },
			]

			const mockFileContent = JSON.stringify({
				providerProfiles: { currentApiConfigName: "test", apiConfigs: {} },
				globalSettings: { mode: "code", customModes },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "test",
				apiConfigs: {},
			})

			mockProviderSettingsManager.listConfig.mockResolvedValue([])

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(mockCustomModesManager.updateCustomMode).toHaveBeenCalledTimes(customModes.length)

			customModes.forEach((mode) => {
				expect(mockCustomModesManager.updateCustomMode).toHaveBeenCalledWith(mode.slug, mode)
			})
		})

		it("should import settings from provided file path without showing dialog", async () => {
			const filePath = "/mock/path/settings.json"
			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "test",
					apiConfigs: {
						test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
					},
				},
				globalSettings: { mode: "code", autoApprovalEnabled: true },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
			;(fs.access as Mock).mockResolvedValue(undefined) // File exists and is readable

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test", id: "test-id", apiProvider: providerIdentifiers.openai },
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
			])
			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettingsFromFile(
				{
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				},
				vscode.Uri.file(filePath),
			)

			expect(vscode.window.showOpenDialog).not.toHaveBeenCalled()
			expect(fs.readFile).toHaveBeenCalledWith(filePath, "utf-8")
			expect(result.success).toBe(true)
			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "test",
				apiConfigs: {
					default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" },
					test: { apiProvider: providerIdentifiers.openai, apiKey: "test-key", id: "test-id" },
				},
				modeApiConfigs: {},
			})
			expect(mockContextProxy.setValues).toHaveBeenCalledWith({ mode: "code", autoApprovalEnabled: true })
		})

		it("should return error when provided file path does not exist", async () => {
			const filePath = "/nonexistent/path/settings.json"
			const accessError = new Error("ENOENT: no such file or directory")

			;(fs.access as Mock).mockRejectedValue(accessError)

			// Create a mock provider for the test
			const mockProvider = {
				settingsImportedAt: 0,
				postStateToWebview: vi.fn().mockResolvedValue(undefined),
				postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
			}

			// Mock the showErrorMessage to capture the error
			const showErrorMessageSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

			await importSettingsWithFeedback(
				{
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
					provider: mockProvider,
				},
				filePath,
			)

			expect(vscode.window.showOpenDialog).not.toHaveBeenCalled()
			expect(fs.access).toHaveBeenCalledWith(filePath, fs.constants.F_OK | fs.constants.R_OK)
			expect(fs.readFile).not.toHaveBeenCalled()
			expect(showErrorMessageSpy).toHaveBeenCalledWith(expect.stringContaining("errors.settings_import_failed"))

			showErrorMessageSpy.mockRestore()
		})

		// A save treats a displayed entry as removed from outside unless a
		// configuration layer holds it. An import that carries command lists must
		// therefore write them into the global layer. An import that never runs, or
		// carries no list, must write nothing.
		function mockCommandListConfig() {
			// The shared structurally complete double keeps the configuration type
			// correct. `update()` records the pair's writes, and the restore cases
			// read the double itself to assert the undo.
			const config = makeWorkspaceConfiguration()
			const update = vi.mocked(config.update)
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
			return { update, config }
		}

		function stubValidProviderProfiles() {
			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			})
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
			])
		}

		const validProfileFile = (globalSettings: Record<string, unknown>) =>
			JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "valid-profile",
					apiConfigs: {
						"valid-profile": {
							apiProvider: providerIdentifiers.openai,
							apiKey: "test-key",
							id: "valid-id",
						},
					},
				},
				globalSettings,
			})

		const feedbackProvider = () => ({
			settingsImportedAt: 0,
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		})

		const runFeedback = async (filePath?: string) =>
			importSettingsWithFeedback(
				{
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
					provider: feedbackProvider(),
				},
				filePath,
			)

		it("writes the command lists a successful import carried into the global configuration", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(
				validProfileFile({ allowedCommands: ["git", "imported"], deniedCommands: ["rm -rf"] }),
			)
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()
			// The pair writes the configuration first and the state copy second, so after
			// setValues both stores hold the same lists. This pins that the success path
			// writes both keys.
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands" ? ["git", "imported"] : key === "deniedCommands" ? ["rm -rf"] : undefined,
			)
			const { update } = mockCommandListConfig()

			await runFeedback(filePath)

			// `writeImportedCommandLists` reads the scoped configuration, so the
			// lookup names the first workspace folder when one exists.
			expect(vscode.workspace.getConfiguration).toHaveBeenCalledWith(
				Package.name,
				vscode.workspace.workspaceFolders?.[0]?.uri,
			)
			expect(update).toHaveBeenCalledWith(
				"allowedCommands",
				["git", "imported"],
				vscode.ConfigurationTarget.Global,
			)
			expect(update).toHaveBeenCalledWith("deniedCommands", ["rm -rf"], vscode.ConfigurationTarget.Global)
		})

		it("writes no command-list configuration when the file dialog is cancelled", async () => {
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()
			// The state copy holds lists from an earlier session. A mirror on the cancel
			// path would write that stale state over the user's settings file, for an
			// import that never happened.
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands" ? ["git", "stale"] : key === "deniedCommands" ? ["rm -rf"] : undefined,
			)
			const { update } = mockCommandListConfig()
			const showErrorMessageSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

			await runFeedback()

			expect(update).not.toHaveBeenCalled()
			expect(showErrorMessageSpy).toHaveBeenCalledWith(expect.stringContaining("errors.settings_import_failed"))
			showErrorMessageSpy.mockRestore()
		})

		it("writes no command-list configuration when the import fails", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.access as Mock).mockRejectedValue(new Error("ENOENT: no such file or directory"))
			// Same stale-state script as the cancel test: a failed import must
			// not mirror the state copy either.
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands" ? ["git", "stale"] : key === "deniedCommands" ? ["rm -rf"] : undefined,
			)
			const { update } = mockCommandListConfig()
			const showErrorMessageSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

			await runFeedback(filePath)

			expect(update).not.toHaveBeenCalled()
			expect(showErrorMessageSpy).toHaveBeenCalledWith(expect.stringContaining("errors.settings_import_failed"))
			showErrorMessageSpy.mockRestore()
		})

		it("writes only the keys the import file carried, never the state copy's lists", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(validProfileFile({ mode: "code" }))
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()
			// The state copy holds command lists that the file never carried. A pair that
			// read the state copy would write them over the user's settings file.
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands" ? ["git", "stale"] : undefined,
			)
			const { update } = mockCommandListConfig()

			await runFeedback(filePath)

			expect(update).not.toHaveBeenCalled()
		})

		it("skips an imported workspace command-list gate value and names where the gate lives", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(
				validProfileFile({ mode: "code", allowedCommands: ["git"], workspaceCommandListsEnabled: true }),
			)
			stubValidProviderProfiles()
			mockContextProxy.setValues.mockResolvedValue(undefined)
			mockContextProxy.setValue.mockResolvedValue(undefined)
			mockContextProxy.setProviderSettings.mockResolvedValue(undefined)

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			if (!result.success) {
				throw new Error(`import failed: ${result.error}`)
			}

			// The gate value is refused, so the runtime state never carries a value the
			// enforcement path would not read. The settings beside it still land.
			const stored = vi.mocked(mockContextProxy.setValues).mock.calls[0][0] as Record<string, unknown>
			expect(stored).not.toHaveProperty("workspaceCommandListsEnabled")
			expect(stored.mode).toBe("code")
			expect(stored.allowedCommands).toEqual(["git"])

			expect(
				result.warnings?.some(
					(warning) => warning.includes("workspaceCommandListsEnabled") && warning.includes("user settings"),
				),
			).toBe(true)
		})

		it("rolls the configuration half back when the state half fails", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(validProfileFile({ allowedCommands: ["git", "imported"] }))
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()

			// The configuration holds a pre-import list, so the rollback has a delta to undo.
			const { update, layers } = mockLayeredCommandListConfig({ allowedCommands: ["git"] })

			// The state half rejects, after the configuration half has landed.
			mockContextProxy.setValues.mockRejectedValue(new Error("state write failed"))

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			// The layer the undo left behind. A rollback that is attempted and whose
			// write is lost passes the call assertions below and fails this one.
			expect(layers.allowedCommands).toEqual(["git"])
			// The pair writes the configuration first, then undoes exactly that delta.
			expect(update).toHaveBeenCalledWith(
				"allowedCommands",
				["git", "imported"],
				vscode.ConfigurationTarget.Global,
			)
			expect(update).toHaveBeenCalledWith("allowedCommands", ["git"], vscode.ConfigurationTarget.Global)
		})

		it("restores no command-list key when a provider-only import fails after the snapshot", async () => {
			// The import file carries provider profiles and no command lists, so the state
			// write touches neither list. Restoring both keys from the snapshot would
			// rewrite lists this import never touched, and a rejected restore would report
			// a failure for a setting the import did not change.
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(validProfileFile({}))
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()
			mockLayeredCommandListConfig({ allowedCommands: ["git"], deniedCommands: ["prior-deny"] })

			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands" ? ["git"] : key === "deniedCommands" ? ["prior-deny"] : undefined,
			)
			mockContextProxy.setValues.mockRejectedValue(new Error("state write failed"))
			// A restore that never runs cannot fail, so an unrestored key here would mean
			// the restore named a list the import did not write.
			mockContextProxy.setValue.mockRejectedValue(new Error("restore rejected"))

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("allowedCommands", expect.anything())
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("deniedCommands", expect.anything())
			// No restore error names a command list.
			expect(result.error).not.toContain("could not be restored in extension state")
		})

		it("keeps both layers pre-import when the second key's write rejects", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(
				validProfileFile({ allowedCommands: ["git", "imported"], deniedCommands: ["x"] }),
			)
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()

			// Both keys have a prior layer, so the key that lands has a delta to undo.
			// `deniedCommands` is the pair's second key by the loop's order, not by a
			// fixture choice. Its write rejects after `allowedCommands` landed.
			const { layers } = mockLayeredCommandListConfig(
				{ allowedCommands: ["git"], deniedCommands: ["prior-deny"] },
				"deniedCommands",
			)

			// The failure path restores the state copy from the values it read before the
			// write, so the assertion below reads the snapshot, not the imported lists.
			const state: { allowedCommands?: string[]; deniedCommands?: string[] } = {
				allowedCommands: ["git"],
				deniedCommands: ["prior-deny"],
			}
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands"
					? state.allowedCommands
					: key === "deniedCommands"
						? state.deniedCommands
						: undefined,
			)
			mockContextProxy.setValue.mockImplementation(async (key, value) => {
				if (key === "allowedCommands") state.allowedCommands = value as string[]
				if (key === "deniedCommands") state.deniedCommands = value as string[]
			})

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			expect(result.error).toContain("deniedCommands write failed")
			// The first key landed and was undone; the second never landed. A rollback
			// that cannot see the landed prefix leaves ["git", "imported"] here, and
			// the next save resurrects it from the configuration.
			expect(layers.allowedCommands).toEqual(["git"])
			expect(layers.deniedCommands).toEqual(["prior-deny"])
			// The state half never ran, so nothing is restored: a restore here would
			// rewrite lists this import never wrote, overwriting a concurrent writer's
			// value with the snapshot taken before the configuration half began.
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("allowedCommands", expect.anything())
			expect(mockContextProxy.setValue).not.toHaveBeenCalledWith("deniedCommands", expect.anything())
			expect(state.allowedCommands).toEqual(["git"])
			expect(state.deniedCommands).toEqual(["prior-deny"])
		})

		it("restores exactly the keys the configuration half wrote when the state write rejects", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(
				validProfileFile({ allowedCommands: ["git", "imported"], deniedCommands: ["rm -rf"] }),
			)
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()

			// Both keys land in the configuration, so the state write runs and rejects
			// with both keys already written.
			mockLayeredCommandListConfig({ allowedCommands: ["git"], deniedCommands: ["prior-deny"] })

			const state: { allowedCommands?: string[]; deniedCommands?: string[] } = {
				allowedCommands: ["git"],
				deniedCommands: ["prior-deny"],
			}
			// The state write lands one list before it fails, as a partial write can:
			// `setValues` settles each key on its own. The restore below then has a
			// landed key to undo, so a restore that does nothing leaves the imported
			// list in the state copy and fails this case.
			mockContextProxy.setValues.mockImplementation(async (values) => {
				if (Array.isArray(values.allowedCommands)) {
					state.allowedCommands = values.allowedCommands
				}
				throw new Error("state write failed")
			})
			vi.mocked(mockContextProxy.getValue).mockImplementation((key: string) =>
				key === "allowedCommands"
					? state.allowedCommands
					: key === "deniedCommands"
						? state.deniedCommands
						: undefined,
			)
			mockContextProxy.setValue.mockImplementation(async (key, value) => {
				if (key === "allowedCommands") state.allowedCommands = value as string[]
				if (key === "deniedCommands") state.deniedCommands = value as string[]
			})

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			// The restore set is the configuration half's observed keys, so both are
			// put back. A derivation that came back empty would leave the imported
			// lists in the state copy after a reported failure.
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("allowedCommands", ["git"])
			expect(mockContextProxy.setValue).toHaveBeenCalledWith("deniedCommands", ["prior-deny"])
			expect(state.allowedCommands).toEqual(["git"])
			expect(state.deniedCommands).toEqual(["prior-deny"])
		})

		it("lands a normalized list in both stores and in the returned settings", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(
				validProfileFile({ allowedCommands: ["echo", " "], deniedCommands: ["rm -rf", "  "] }),
			)
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()

			const { layers } = mockLayeredCommandListConfig({})
			const state: { allowedCommands?: string[]; deniedCommands?: string[] } = {}
			mockContextProxy.setValues.mockImplementation(async (values) => {
				if (Array.isArray(values.allowedCommands)) state.allowedCommands = values.allowedCommands
				if (Array.isArray(values.deniedCommands)) state.deniedCommands = values.deniedCommands
			})

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			if (!result.success) {
				throw new Error(`import failed: ${result.error}`)
			}

			// The blank entry is dropped by `sanitizeCommandList`, and both stores
			// receive that one normalized list. A second sanitize pass would leave the
			// state copy holding the verbatim `["echo", " "]`.
			expect(layers.allowedCommands).toEqual(["echo"])
			expect(state.allowedCommands).toEqual(["echo"])
			expect(result.globalSettings?.allowedCommands).toEqual(["echo"])
			expect(layers.deniedCommands).toEqual(["rm -rf"])
			expect(state.deniedCommands).toEqual(["rm -rf"])
		})

		it("keeps the imported list when the prior global layer could not be read", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(validProfileFile({ allowedCommands: ["git", "imported"] }))
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()

			// The layer holds a list the import never saw. The import's baseline
			// read throws once; every later read sees the layer as it stands, so
			// the rollback's own re-read succeeds and the unreadable baseline is
			// the only failure left to handle.
			const layers: Record<string, string[] | undefined> = { allowedCommands: ["prior-allow"] }
			const config = makeWorkspaceConfiguration()
			vi.mocked(config.update).mockImplementation(async (key: string, value: string[] | undefined) => {
				layers[key] = value
			})
			let threwBaselineRead = false
			vi.mocked(config.inspect).mockImplementation((key: string) => {
				if (key === "allowedCommands" && !threwBaselineRead) {
					threwBaselineRead = true
					throw new Error("configuration unavailable")
				}
				return { key, globalValue: layers[key] }
			})
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			// The state half rejects after the configuration half landed.
			mockContextProxy.setValues.mockRejectedValue(new Error("state write failed"))

			const result = await importSettingsFromPath(filePath, {
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(false)
			// The baseline read failed, so the rollback has no delta to undo against.
			// Clearing the key would read the failed read as an absent layer and
			// destroy a list this import never saw; the imported list stays and the
			// error names the key.
			expect(layers.allowedCommands).toEqual(["git", "imported"])
			expect(result.error).toContain("allowedCommands")
			expect(result.error).toContain("could not be restored")
		})

		it("lets a save dispatched during an import run only after the import released the lock", async () => {
			const filePath = "/mock/path/settings.json"
			;(fs.readFile as Mock).mockResolvedValue(validProfileFile({ allowedCommands: ["git", "imported"] }))
			;(fs.access as Mock).mockResolvedValue(undefined)
			stubValidProviderProfiles()

			// The configuration write is the import's first half and it parks here, so
			// the import is inside the lock when the save arrives.
			const importWrite = createDeferred<void>()
			let fileHolds: string[] | undefined
			const config = makeWorkspaceConfiguration()
			vi.mocked(config.update).mockImplementation(async (key, value) => {
				await importWrite.promise
				if (key === "allowedCommands") {
					fileHolds = value as string[]
				}
			})
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			const imported = runFeedback(filePath)
			await vi.waitFor(() => expect(config.update).toHaveBeenCalled())

			// The save takes the same lock, so it cannot read the configuration until the
			// import's pair has landed both halves.
			let saveObserved: string[] | undefined | "not-yet" = "not-yet"
			const save = withCommandListLock(async () => {
				saveObserved = fileHolds
			})

			try {
				await flushMacrotasks()
				expect(saveObserved).toBe("not-yet")
			} finally {
				// The release is unconditional. A failed assertion above must not leave the
				// import parked inside the command-list lock, because that lock is shared by
				// every later writer in this file and they would all queue behind it.
				importWrite.resolve()
			}

			await imported
			await save

			expect(saveObserved).toEqual(["git", "imported"])
		})

		it("completes a save dispatched while the file dialog is open, before the dialog is answered", async () => {
			stubValidProviderProfiles()
			// The dialog never resolves until the test answers it, so a lock held across
			// it would stall the save for an unbounded time.
			const dialog = createDeferred<vscode.Uri[] | undefined>()
			;(vscode.window.showOpenDialog as Mock).mockReturnValue(dialog.promise)

			const imported = importSettingsWithFeedback({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
				provider: feedbackProvider(),
			})

			await flushMacrotasks()

			// The save runs to completion while the dialog is still unanswered.
			let saveCompleted = false
			try {
				await withCommandListLock(async () => {
					saveCompleted = true
				})
				expect(saveCompleted).toBe(true)
			} finally {
				// The release is unconditional. An unanswered dialog would otherwise leave
				// the import pending with nothing left to settle it.
				dialog.resolve(undefined)
			}

			// Answering the dialog lets the import take the lock and proceed.
			await imported
		})

		it("keeps the lock off the file dialog, so a rejected dialog leaves it free", async () => {
			// The dialog rejects before `importSettingsFromPath` is reached, and that
			// function is the only one that takes the lock. So no writer can be
			// waiting on a human's answer to the dialog: the next writer must find
			// the lock free even though the import failed.
			stubValidProviderProfiles()
			;(vscode.window.showOpenDialog as Mock).mockRejectedValueOnce(new Error("dialog unavailable"))

			await expect(
				importSettingsWithFeedback({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
					provider: feedbackProvider(),
				}),
			).rejects.toThrow("dialog unavailable")

			let nextRan = false
			await withCommandListLock(async () => {
				nextRan = true
			})
			expect(nextRan).toBe(true)
		})

		it("releases the lock when the callback rejects, so the queued writer still runs", async () => {
			// The holder parks inside the lock, so everything created below it is
			// queued behind a lock that is genuinely held.
			const gate = createDeferred<void>()
			let holderInside = false
			const holder = withCommandListLock(async () => {
				holderInside = true
				await gate.promise
			})

			let rejectingRan = false
			const rejecting = withCommandListLock(async () => {
				rejectingRan = true
				throw new Error("write failed")
			})

			// The rejection is observed from the start, so a lock that fails to queue
			// reports a failed assertion here rather than an unhandled rejection.
			let rejectionMessage: string | undefined
			const rejectionObserved = rejecting.then(
				() => undefined,
				(error: unknown) => {
					rejectionMessage = error instanceof Error ? error.message : String(error)
				},
			)

			let thirdRan = false
			const third = withCommandListLock(async () => {
				thirdRan = true
			})

			try {
				await flushMacrotasks()
				expect(holderInside).toBe(true)
				// The lock is still held, so nothing behind it has run. This is the
				// assertion that fails if the lock stops serialising; without it the
				// assertions after the release would pass on a lock that held nothing.
				expect(thirdRan).toBe(false)
				// The rejecting callback is behind the holder too, so it will run inside
				// the lock. That is the fact a case which never takes the lock cannot show.
				expect(rejectingRan).toBe(false)
			} finally {
				// The release is unconditional. A failed assertion above must not leave
				// the holder parked on the gate, because the lock it holds is shared by
				// every later writer in this file and they would all queue behind it.
				gate.resolve()
			}

			await holder
			// The queue is first-in-first-out, so the rejecting callback can only run
			// once the holder releases. Its error reaches this caller unswallowed.
			await rejectionObserved
			expect(rejectionMessage).toBe("write failed")

			await third
			expect(thirdRan).toBe(true)
		})

		it("frees the lock for a later writer when an assertion fails while the holder is parked", async () => {
			// The holder parks inside the lock, and a second writer is queued before the
			// release, so the lock's held state is observed from the queue.
			const gate = createDeferred<void>()
			let holderInside = false
			const holder = withCommandListLock(async () => {
				holderInside = true
				await gate.promise
			})

			let laterWriterRan = false
			let laterWriterSawHolderInside: boolean | undefined
			const laterWriter = withCommandListLock(async () => {
				laterWriterSawHolderInside = holderInside
				laterWriterRan = true
			})

			let assertionFailure: Error | undefined
			// An assertion inside the guarded region, forced to fail. The release below
			// must run anyway, and this is the failure the case reports.
			const deliberateFailureMessage = "the queued writer ran while the holder was parked"
			try {
				await flushMacrotasks()
				expect(holderInside).toBe(true)
				// The probe states the observed fact: the queued writer has not run, so
				// the lock is held. Asserting the opposite is the deliberate failure this
				// case is built around.
				expect(laterWriterRan, deliberateFailureMessage).toBe(true)
			} catch (error) {
				assertionFailure = error instanceof Error ? error : undefined
			} finally {
				// The release is unconditional. A failed assertion above must not leave
				// the holder parked, because the lock is shared by every later writer in
				// this file and they would all queue behind a gate nothing resolves.
				gate.resolve()
			}
			// The deliberate failure is reported by its own token, so a different error
			// raised inside the held window cannot satisfy this case.
			expect(assertionFailure).toBeInstanceOf(Error)
			expect(assertionFailure?.message).toContain(deliberateFailureMessage)

			await holder
			// Bounded, so a stranded lock reports a named failure instead of hanging
			// the case. A released lock lets the queued writer run.
			const ranAfterRelease = await Promise.race([
				laterWriter.then(() => true),
				(async () => {
					await flushMacrotasks()
					return false
				})(),
			])
			expect(ranAfterRelease).toBe(true)
			// The later writer saw the holder inside, so it was serialised behind this
			// holder instead of running on a fresh lock beside it.
			expect(laterWriterSawHolderInside).toBe(true)
		})

		it("holds a second import back until the first released the lock", async () => {
			const first = createDeferred<void>()
			let secondRan = false

			const firstImport = withCommandListLock(async () => {
				await first.promise
			})
			const secondImport = withCommandListLock(async () => {
				secondRan = true
			})

			await flushMacrotasks()
			try {
				expect(secondRan).toBe(false)
			} finally {
				// The release is unconditional. A failed assertion above must not leave the
				// first import parked inside the command-list lock, because that lock is
				// shared by every later writer in this file and they would all queue behind it.
				first.resolve()
			}

			await Promise.all([firstImport, secondImport])
			expect(secondRan).toBe(true)
		})

		it("should handle import when reasoning budget fields are missing from config", async () => {
			// This test verifies that import works correctly when reasoning budget fields are not present

			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

			const mockFileContent = JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "openai-provider",
					apiConfigs: {
						"openai-provider": {
							apiProvider: providerIdentifiers.openai,
							apiModelId: "gpt-4",
							id: "openai-id",
							apiKey: "test-key",
							// No modelMaxTokens or modelMaxThinkingTokens fields
						},
					},
				},
				globalSettings: { mode: "code", autoApprovalEnabled: true },
			})

			;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

			const previousProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			}

			mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "openai-provider", id: "openai-id", apiProvider: providerIdentifiers.openai },
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
			])

			mockContextProxy.export.mockResolvedValue({ mode: "code" })

			const result = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(result.success).toBe(true)
			expect(fs.readFile).toHaveBeenCalledWith("/mock/path/settings.json", "utf-8")
			expect(mockProviderSettingsManager.export).toHaveBeenCalled()

			expect(mockProviderSettingsManager.import).toHaveBeenCalledWith({
				currentApiConfigName: "openai-provider",
				apiConfigs: {
					default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" },
					"openai-provider": {
						apiProvider: providerIdentifiers.openai,
						apiModelId: "gpt-4",
						apiKey: "test-key",
						id: "openai-id",
					},
				},
				modeApiConfigs: {},
			})

			expect(mockContextProxy.setValues).toHaveBeenCalledWith({ mode: "code", autoApprovalEnabled: true })
			expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(expect.any(Object), "openai-provider")
		})

		describe("lenient import with invalid providers", () => {
			it("should sanitize profiles with invalid apiProvider and return warnings", async () => {
				// Test importing a profile with a removed/invalid provider like "claude-code"
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
							"invalid-profile": {
								apiProvider: "claude-code", // Invalid/removed provider
								apiKey: "some-key",
								id: "invalid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
					{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed
				expect(result.success).toBe(true)

				// Should have warnings about the sanitized profile
				expect(result).toHaveProperty("warnings")
				expect((result as { warnings?: string[] }).warnings).toBeDefined()
				expect((result as { warnings?: string[] }).warnings!.length).toBeGreaterThan(0)
				expect((result as { warnings?: string[] }).warnings![0]).toContain("invalid-profile")
				expect((result as { warnings?: string[] }).warnings![0]).toContain("claude-code")

				// The valid profile should be imported
				expect(mockProviderSettingsManager.import).toHaveBeenCalled()
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.apiConfigs["valid-profile"]).toBeDefined()
				expect(importedProfiles.apiConfigs["valid-profile"].apiProvider).toBe("openai")

				// The invalid profile should still be imported but without apiProvider
				expect(importedProfiles.apiConfigs["invalid-profile"]).toBeDefined()
				expect(importedProfiles.apiConfigs["invalid-profile"].apiProvider).toBeUndefined()
			})

			it("should skip completely invalid profiles and return warnings", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
							"type-invalid": {
								// Invalid type - modelTemperature should be a number, not a string
								modelTemperature: "not-a-number",
								id: "type-invalid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed (valid profile was imported)
				expect(result.success).toBe(true)

				// Should have warnings about the skipped profile
				expect((result as { warnings?: string[] }).warnings).toBeDefined()
				expect((result as { warnings?: string[] }).warnings!.some((w) => w.includes("type-invalid"))).toBe(true)
				expect((result as { warnings?: string[] }).warnings!.some((w) => w.includes("skipped"))).toBe(true)

				// The valid profile should be imported
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.apiConfigs["valid-profile"]).toBeDefined()

				// The type-invalid profile should NOT be imported
				expect(importedProfiles.apiConfigs["type-invalid"]).toBeUndefined()
			})

			it("should fail when NO valid profiles can be imported", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "invalid-profile",
						apiConfigs: {
							"invalid-profile-1": {
								// Invalid type - rateLimitSeconds should be number
								rateLimitSeconds: "not-a-number",
								id: "invalid-1",
							},
							"invalid-profile-2": {
								// Invalid type - modelTemperature should be number
								modelTemperature: { invalid: "object" },
								id: "invalid-2",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should fail since all profiles have schema validation errors
				expect(result.success).toBe(false)
				expect(result.error).toContain("No valid profiles could be imported")

				// Should NOT have called import since there were no valid profiles
				expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
			})

			it("should show warning notification when importing with warnings via importSettingsWithFeedback", async () => {
				const filePath = "/mock/path/settings.json"
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
							"problematic-profile": {
								apiProvider: "removed-provider", // Invalid provider
								apiKey: "some-key",
								id: "problematic-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				;(fs.access as Mock).mockResolvedValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const seenImportedAt: Array<number | undefined> = []
				const mockProvider = {
					settingsImportedAt: undefined as number | undefined,
					postStateToWebview: vi.fn().mockImplementation(async () => {
						seenImportedAt.push(mockProvider.settingsImportedAt)
					}),
				}

				const showWarningMessageSpy = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined)
				const showInfoMessageSpy = vi
					.spyOn(vscode.window, "showInformationMessage")
					.mockResolvedValue(undefined)
				const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

				await importSettingsWithFeedback(
					{
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
						provider: mockProvider,
					},
					filePath,
				)

				// Should show warning message with short summary (not full details)
				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("1 item had issues during import."),
				)
				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("See Developer Tools console for details."),
				)
				// Should log full details to console
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					"Settings import completed with warnings:",
					expect.arrayContaining([expect.stringContaining("problematic-profile")]),
				)
				expect(showInfoMessageSpy).not.toHaveBeenCalled()

				// Provider state should be delivered once, then cleared.
				expect(seenImportedAt).toHaveLength(1)
				expect(seenImportedAt[0]).toBeGreaterThan(0)
				expect(mockProvider.settingsImportedAt).toBeUndefined()
				expect(mockProvider.postStateToWebview).toHaveBeenCalled()

				showWarningMessageSpy.mockRestore()
				showInfoMessageSpy.mockRestore()
				consoleWarnSpy.mockRestore()
			})

			it("clears settingsImportedAt after posting the imported state so later launches do not replay it", async () => {
				const filePath = "/mock/path/settings.json"
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				;(fs.access as Mock).mockResolvedValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const seenImportedAt: Array<number | undefined> = []
				const mockProvider = {
					settingsImportedAt: undefined as number | undefined,
					postStateToWebview: vi.fn().mockImplementation(async () => {
						seenImportedAt.push(mockProvider.settingsImportedAt)
					}),
				}

				await importSettingsWithFeedback(
					{
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
						provider: mockProvider,
					},
					filePath,
				)

				expect(seenImportedAt).toHaveLength(1)
				expect(seenImportedAt[0]).toBeGreaterThan(0)
				expect(mockProvider.settingsImportedAt).toBeUndefined()
			})

			it("should handle multiple profiles with mixed valid and invalid providers", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "anthropic-profile",
						apiConfigs: {
							"anthropic-profile": {
								apiProvider: providerIdentifiers.anthropic,
								anthropicApiKey: "key-1",
								id: "anthropic-id",
							},
							"openai-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "key-2",
								id: "openai-id",
							},
							"old-claude-profile": {
								apiProvider: "claude-code", // Removed provider
								apiKey: "key-3",
								id: "claude-id",
							},
							"another-invalid": {
								apiProvider: "some-old-provider", // Another removed provider
								apiKey: "key-4",
								id: "another-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "anthropic-profile", id: "anthropic-id", apiProvider: providerIdentifiers.anthropic },
					{ name: "openai-profile", id: "openai-id", apiProvider: providerIdentifiers.openai },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed
				expect(result.success).toBe(true)

				// Should have multiple warnings
				const warnings = (result as { warnings?: string[] }).warnings!
				expect(warnings.length).toBe(2) // Two profiles had invalid providers
				expect(warnings.some((w) => w.includes("old-claude-profile"))).toBe(true)
				expect(warnings.some((w) => w.includes("another-invalid"))).toBe(true)

				// Valid profiles should be imported correctly
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.apiConfigs["anthropic-profile"].apiProvider).toBe("anthropic")
				expect(importedProfiles.apiConfigs["openai-profile"].apiProvider).toBe("openai")

				// Invalid provider profiles should have apiProvider removed
				expect(importedProfiles.apiConfigs["old-claude-profile"].apiProvider).toBeUndefined()
				expect(importedProfiles.apiConfigs["another-invalid"].apiProvider).toBeUndefined()
			})

			it("should downgrade imported Roo profiles without failing the import", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "router-profile",
						apiConfigs: {
							"router-profile": {
								apiProvider: retiredProviderIdentifiers.roo,
								apiModelId: "roo/code-supernova",
								rooApiKey: "router-key",
								id: "router-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)
				expect((result as { warnings?: string[] }).warnings?.[0]).toContain("Roo Code Router was removed")

				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.currentApiConfigName).toBe("router-profile")
				expect(importedProfiles.apiConfigs["router-profile"]).toEqual({ id: "router-id" })
			})

			it("should fallback currentApiConfigName when the imported current profile was skipped", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				// Import file where currentApiConfigName points to an invalid profile that gets skipped
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "invalid-current-profile", // This profile is completely invalid
						apiConfigs: {
							"invalid-current-profile": {
								// Invalid type - rateLimitSeconds should be number
								rateLimitSeconds: "not-a-number",
								id: "invalid-current-id",
							},
							"valid-fallback-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "fallback-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-fallback-profile", id: "fallback-id", apiProvider: providerIdentifiers.openai },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should succeed
				expect(result.success).toBe(true)

				// Should have warnings about the skipped profile AND the fallback
				const warnings = (result as { warnings?: string[] }).warnings!
				expect(warnings).toBeDefined()
				expect(warnings.some((w) => w.includes("invalid-current-profile") && w.includes("skipped"))).toBe(true)
				expect(
					warnings.some(
						(w) =>
							w.includes("invalid-current-profile") &&
							w.includes("not available") &&
							w.includes("valid-fallback-profile"),
					),
				).toBe(true)

				// The currentApiConfigName should be set to the valid fallback profile, not the invalid one
				const importedProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				expect(importedProfiles.currentApiConfigName).toBe("valid-fallback-profile")

				// contextProxy should also be set with the fallback profile name
				expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(
					expect.any(Object),
					"valid-fallback-profile",
				)

				// The invalid profile should NOT be imported
				expect(importedProfiles.apiConfigs["invalid-current-profile"]).toBeUndefined()
				// The valid fallback profile should be imported
				expect(importedProfiles.apiConfigs["valid-fallback-profile"]).toBeDefined()
			})

			it("should keep previous currentApiConfigName when all imported profiles are invalid", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				// All profiles in the import are invalid, but we have existing profiles
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "invalid-profile",
						apiConfigs: {
							"invalid-profile": {
								rateLimitSeconds: "not-a-number",
								id: "invalid-id",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "existing-profile",
					apiConfigs: {
						"existing-profile": { apiProvider: providerIdentifiers.anthropic, id: "existing-id" },
					},
				})

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				// Import should fail because no valid profiles could be imported
				expect(result.success).toBe(false)
				expect(result.error).toContain("No valid profiles could be imported")
			})

			it("should show plural summary for multiple profile warnings via importSettingsWithFeedback", async () => {
				const filePath = "/mock/path/settings.json"
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
							"problematic-profile-1": {
								apiProvider: "removed-provider-1",
								apiKey: "key-1",
								id: "problematic-id-1",
							},
							"problematic-profile-2": {
								apiProvider: "removed-provider-2",
								apiKey: "key-2",
								id: "problematic-id-2",
							},
						},
					},
					globalSettings: { mode: "code" },
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				;(fs.access as Mock).mockResolvedValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const mockProvider = {
					settingsImportedAt: 0,
					postStateToWebview: vi.fn().mockResolvedValue(undefined),
				}

				const showWarningMessageSpy = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined)
				const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

				await importSettingsWithFeedback(
					{
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
						provider: mockProvider,
					},
					filePath,
				)

				// Should show warning message with plural summary for multiple warnings
				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("2 items had issues during import."),
				)
				// Should log full details to console
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					"Settings import completed with warnings:",
					expect.arrayContaining([
						expect.stringContaining("problematic-profile-1"),
						expect.stringContaining("problematic-profile-2"),
					]),
				)

				showWarningMessageSpy.mockRestore()
				consoleWarnSpy.mockRestore()
			})

			it.each([
				{ imageGenerationProvider: providerIdentifiers.openrouter, expectedWarnings: undefined },
				{
					imageGenerationProvider: retiredProviderIdentifiers.roo,
					expectedWarnings: [
						'Setting "globalSettings.imageGenerationProvider" used unsupported value "roo" and was cleared during import.',
					],
				},
			])(
				"only clears the retired image provider: $imageGenerationProvider",
				async ({ imageGenerationProvider, expectedWarnings }) => {
					;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
					;(fs.readFile as Mock).mockResolvedValue(
						JSON.stringify({
							providerProfiles: {
								currentApiConfigName: "valid-profile",
								apiConfigs: {
									"valid-profile": { apiProvider: providerIdentifiers.openai, id: "valid-id" },
								},
							},
							globalSettings: {
								imageGenerationProvider,
								customInstructions: "roo",
							},
						}),
					)
					mockProviderSettingsManager.export.mockResolvedValue({
						currentApiConfigName: "default",
						apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
					})
					mockProviderSettingsManager.listConfig.mockResolvedValue([
						{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
					])

					const result = await importSettings({
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
					})

					expect(result.success).toBe(true)
					expect(result.warnings).toEqual(expectedWarnings)
					expect(mockContextProxy.setValues).toHaveBeenCalledTimes(1)
					expect(mockContextProxy.setValues).toHaveBeenCalledWith(
						expect.objectContaining({
							imageGenerationProvider: expectedWarnings ? undefined : providerIdentifiers.openrouter,
							customInstructions: "roo",
						}),
					)
				},
			)

			it("should normalize imageGenerationProvider roo while preserving other global settings", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
						},
					},
					globalSettings: {
						imageGenerationProvider: retiredProviderIdentifiers.roo,
						openRouterImageGenerationSelectedModel: "openrouter/model-1",
						customInstructions: "Keep this setting",
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)
				expect((result as { warnings?: string[] }).warnings).toEqual(
					expect.arrayContaining([
						expect.stringContaining("globalSettings.imageGenerationProvider"),
						expect.stringContaining('unsupported value "roo"'),
					]),
				)

				const importedGlobalSettings = mockContextProxy.setValues.mock.calls[0][0]
				expect(importedGlobalSettings).toHaveProperty("imageGenerationProvider", undefined)
				expect(importedGlobalSettings.openRouterImageGenerationSelectedModel).toBe("openrouter/model-1")
				expect(importedGlobalSettings.customInstructions).toBe("Keep this setting")
			})

			it("should partially import valid global settings when invalid top-level keys are present", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
						},
					},
					globalSettings: {
						customInstructions: "Keep this setting",
						autoApprovalEnabled: true,
						requestDelaySeconds: "slow",
						telemetrySetting: "maybe",
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)
				expect((result as { warnings?: string[] }).warnings).toEqual(
					expect.arrayContaining([
						expect.stringContaining("globalSettings.requestDelaySeconds"),
						expect.stringContaining("globalSettings.telemetrySetting"),
					]),
				)

				const importedGlobalSettings = mockContextProxy.setValues.mock.calls[0][0]
				expect(importedGlobalSettings).toEqual({
					customInstructions: "Keep this setting",
					autoApprovalEnabled: true,
				})
			})

			it("should skip invalid customModes without aborting unrelated settings import", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
						},
					},
					globalSettings: {
						customInstructions: "Keep this setting",
						customModes: [
							{
								slug: "broken-mode",
								name: "",
								roleDefinition: "",
								groups: ["invalid-group"],
							},
						],
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)
				expect((result as { warnings?: string[] }).warnings).toEqual(
					expect.arrayContaining([expect.stringContaining("globalSettings.customModes")]),
				)
				expect(mockCustomModesManager.updateCustomMode).not.toHaveBeenCalled()
				expect(mockContextProxy.setValues).toHaveBeenCalledWith({
					customInstructions: "Keep this setting",
				})
			})

			it("should use generic warning wording when only global settings have issues", async () => {
				const filePath = "/mock/path/settings.json"
				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "valid-profile",
						apiConfigs: {
							"valid-profile": {
								apiProvider: providerIdentifiers.openai,
								apiKey: "test-key",
								id: "valid-id",
							},
						},
					},
					globalSettings: {
						requestDelaySeconds: "slow",
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)
				;(fs.access as Mock).mockResolvedValue(undefined)
				mockProviderSettingsManager.export.mockResolvedValue({
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				})
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "valid-profile", id: "valid-id", apiProvider: providerIdentifiers.openai },
				])

				const mockProvider = {
					settingsImportedAt: 0,
					postStateToWebview: vi.fn().mockResolvedValue(undefined),
				}

				const showWarningMessageSpy = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined)
				const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

				await importSettingsWithFeedback(
					{
						providerSettingsManager: mockProviderSettingsManager,
						contextProxy: mockContextProxy,
						customModesManager: mockCustomModesManager,
						provider: mockProvider,
					},
					filePath,
				)

				expect(showWarningMessageSpy).toHaveBeenCalledWith(
					expect.stringContaining("1 item had issues during import."),
				)
				expect(showWarningMessageSpy).not.toHaveBeenCalledWith(expect.stringContaining("profile had issues"))
				expect(consoleWarnSpy).toHaveBeenCalledWith(
					"Settings import completed with warnings:",
					expect.arrayContaining([expect.stringContaining("globalSettings.requestDelaySeconds")]),
				)

				showWarningMessageSpy.mockRestore()
				consoleWarnSpy.mockRestore()
			})
		})
	})

	describe("exportSettings", () => {
		it("should not export settings when user cancels file selection", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue(undefined)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				defaultUri: expect.anything(),
			})

			expect(mockProviderSettingsManager.export).not.toHaveBeenCalled()
			expect(mockContextProxy.export).not.toHaveBeenCalled()
			expect(fs.writeFile).not.toHaveBeenCalled()
		})

		it("should export settings to the selected file location", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/zoo-code-settings.json",
			})

			const mockProviderProfiles = {
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: providerIdentifiers.openai, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			}

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
			const mockGlobalSettings = { mode: "code", autoApprovalEnabled: true }
			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				defaultUri: expect.anything(),
			})

			expect(mockProviderSettingsManager.export).toHaveBeenCalled()
			expect(mockContextProxy.export).toHaveBeenCalled()
			expect(fs.mkdir).toHaveBeenCalledWith("/mock/path", { recursive: true })

			expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/zoo-code-settings.json", {
				providerProfiles: mockProviderProfiles,
				globalSettings: mockGlobalSettings,
			})
		})

		it("should include globalSettings when allowedMaxRequests is null", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/zoo-code-settings.json",
			})

			const mockProviderProfiles = {
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: providerIdentifiers.openai, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			}

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)

			const mockGlobalSettings = {
				mode: "code",
				autoApprovalEnabled: true,
				allowedMaxRequests: null,
			}

			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/zoo-code-settings.json", {
				providerProfiles: mockProviderProfiles,
				globalSettings: mockGlobalSettings,
			})
		})

		it("should handle errors during the export process", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/zoo-code-settings.json",
			})

			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: providerIdentifiers.openai, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			})

			mockContextProxy.export.mockResolvedValue({ mode: "code" })
			// Simulate an error during the safeWriteJson operation
			;(safeWriteJson as Mock).mockRejectedValueOnce(new Error("Safe write error"))

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalled()
			expect(mockProviderSettingsManager.export).toHaveBeenCalled()
			expect(mockContextProxy.export).toHaveBeenCalled()
			expect(fs.mkdir).toHaveBeenCalledWith("/mock/path", { recursive: true })
			expect(safeWriteJson).toHaveBeenCalled() // safeWriteJson is called, but it will throw
			// The error is caught and the function exits silently.
			// Optionally, ensure no error message was shown if that's part of "silent"
			// expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
		})

		it("should handle errors during directory creation", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/zoo-code-settings.json",
			})

			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "test",
				apiConfigs: { test: { apiProvider: providerIdentifiers.openai, id: "test-id" } },
				migrations: { rateLimitSecondsMigrated: false },
			})

			mockContextProxy.export.mockResolvedValue({ mode: "code" })
			;(fs.mkdir as Mock).mockRejectedValue(new Error("Directory creation error"))

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalled()
			expect(mockProviderSettingsManager.export).toHaveBeenCalled()
			expect(mockContextProxy.export).toHaveBeenCalled()
			expect(fs.mkdir).toHaveBeenCalled()
			expect(safeWriteJson).not.toHaveBeenCalled() // Should not be called since mkdir failed.
		})

		it("should use the correct default save location", async () => {
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue(undefined)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			expect(vscode.window.showSaveDialog).toHaveBeenCalledWith({
				filters: { JSON: ["json"] },
				defaultUri: expect.anything(),
			})

			expect(vscode.Uri.file).toHaveBeenCalledWith(path.join("/mock/home", "Downloads", "zoo-code-settings.json"))
		})

		describe("codebase indexing export", () => {
			it("should export correct base URL for OpenAI Compatible provider", async () => {
				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				const mockProviderProfiles = {
					currentApiConfigName: "openai-compatible-provider",
					apiConfigs: {
						"openai-compatible-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "openai-compatible-id",
							// Remove OpenAI Compatible settings from provider profile
						},
						"ollama-provider": {
							apiProvider: providerIdentifiers.ollama,
							id: "ollama-id",
							codebaseIndexOllamaBaseUrl: "http://localhost:11434",
						},
					},
					modeApiConfigs: {},
				}

				const mockGlobalSettings = {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "http://localhost:11434", // Wrong URL from Ollama
						// OpenAI Compatible settings are now stored directly in codebaseIndexConfig
						codebaseIndexOpenAiCompatibleBaseUrl: "https://custom-openai-api.example.com/v1",
						codebaseIndexEmbedderModelDimension: 1536,
					},
				}

				mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/zoo-code-settings.json", {
					providerProfiles: mockProviderProfiles,
					globalSettings: mockGlobalSettings,
				})
			})

			it("should export model dimension for OpenAI Compatible provider", async () => {
				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				const mockProviderProfiles = {
					currentApiConfigName: "test-provider",
					apiConfigs: {
						"test-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "test-id",
							// Remove OpenAI Compatible settings from provider profile
						},
					},
					modeApiConfigs: {},
				}

				const mockGlobalSettings = {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "custom-embedding-model",
						codebaseIndexEmbedderBaseUrl: "",
						// OpenAI Compatible settings are now stored directly in codebaseIndexConfig
						codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
						codebaseIndexEmbedderModelDimension: 768,
					},
				}

				mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				const exportedData = (safeWriteJson as Mock).mock.calls[0][1]
				// Settings are now exported as-is from codebaseIndexConfig
				expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexEmbedderModelDimension).toBe(768)
				expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexOpenAiCompatibleBaseUrl).toBe(
					"https://api.example.com/v1",
				)
			})

			it("should not mix settings between different providers", async () => {
				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				const mockProviderProfiles = {
					currentApiConfigName: "openai-compatible-provider",
					apiConfigs: {
						"openai-compatible-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "openai-compatible-id",
							// Remove OpenAI Compatible settings from provider profile
						},
						"ollama-provider": {
							apiProvider: providerIdentifiers.ollama,
							id: "ollama-id",
							codebaseIndexOllamaBaseUrl: "http://localhost:11434",
						},
						"anthropic-provider": {
							apiProvider: providerIdentifiers.anthropic,
							id: "anthropic-id",
						},
					},
					modeApiConfigs: {},
				}

				const mockGlobalSettings = {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "http://localhost:11434", // Wrong URL from Ollama
						// OpenAI Compatible settings are now stored directly in codebaseIndexConfig
						codebaseIndexOpenAiCompatibleBaseUrl: "https://openai-compatible.example.com/v1",
						codebaseIndexEmbedderModelDimension: 1536,
					},
				}

				mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				const exportedData = (safeWriteJson as Mock).mock.calls[0][1]
				// Settings are now exported as-is from codebaseIndexConfig
				expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexOpenAiCompatibleBaseUrl).toBe(
					"https://openai-compatible.example.com/v1",
				)
				expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexEmbedderModelDimension).toBe(1536)
				// The generic embedder base URL is still there
				expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexEmbedderBaseUrl).toBe(
					"http://localhost:11434",
				)
			})

			it("should handle missing provider-specific settings gracefully", async () => {
				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				const mockProviderProfiles = {
					currentApiConfigName: "incomplete-provider",
					apiConfigs: {
						"incomplete-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "incomplete-id",
							// Missing codebaseIndexOpenAiCompatibleBaseUrl and dimension
						},
					},
					modeApiConfigs: {},
				}

				const mockGlobalSettings = {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "https://fallback.example.com/v1",
					},
				}

				// Mock getGlobalState to return undefined (no settings)
				mockContextProxy.getGlobalState = vi.fn().mockReturnValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				// Should not throw an error and should preserve original settings
				expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/zoo-code-settings.json", {
					providerProfiles: mockProviderProfiles,
					globalSettings: mockGlobalSettings, // Should remain unchanged
				})
			})

			it("should maintain backward compatibility with existing exports", async () => {
				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				const mockProviderProfiles = {
					currentApiConfigName: "openai-provider",
					apiConfigs: {
						"openai-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "openai-id",
							// Regular OpenAI provider without OpenAI Compatible settings
						},
					},
					modeApiConfigs: {},
				}

				const mockGlobalSettings = {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: providerIdentifiers.openai, // Not openai-compatible
						codebaseIndexEmbedderModelId: "text-embedding-ada-002",
						codebaseIndexEmbedderBaseUrl: "https://api.openai.com/v1",
					},
				}

				mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				// Should not modify settings for non-openai-compatible providers
				expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/zoo-code-settings.json", {
					providerProfiles: mockProviderProfiles,
					globalSettings: mockGlobalSettings, // Should remain unchanged
				})
			})

			it("should handle missing current provider gracefully", async () => {
				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				const mockProviderProfiles = {
					currentApiConfigName: "nonexistent-provider",
					apiConfigs: {
						"other-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "other-id",
						},
					},
					modeApiConfigs: {},
				}

				const mockGlobalSettings = {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "https://fallback.example.com/v1",
					},
				}

				// Mock getGlobalState to return undefined (no settings)
				mockContextProxy.getGlobalState = vi.fn().mockReturnValue(undefined)

				mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				// Should not throw an error and should preserve original settings
				expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/zoo-code-settings.json", {
					providerProfiles: mockProviderProfiles,
					globalSettings: mockGlobalSettings, // Should remain unchanged
				})
			})
		})

		describe("import with OpenAI Compatible codebase indexing settings", () => {
			it("should properly import OpenAI Compatible settings in codebaseIndexConfig", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "openai-compatible-provider",
						apiConfigs: {
							"openai-compatible-provider": {
								apiProvider: providerIdentifiers.openai,
								id: "openai-compatible-id",
								// Provider-specific settings remain in provider profile
								codebaseIndexOpenAiCompatibleBaseUrl: "https://old-url.example.com/v1",
								codebaseIndexOpenAiCompatibleModelDimension: 512,
							},
						},
						modeApiConfigs: {},
					},
					globalSettings: {
						mode: "code",
						codebaseIndexConfig: {
							codebaseIndexEnabled: true,
							codebaseIndexEmbedderProvider: "openai-compatible" as const,
							codebaseIndexEmbedderModelId: "text-embedding-3-small",
							codebaseIndexEmbedderBaseUrl: "https://imported-url.example.com/v1",
							codebaseIndexEmbedderModelDimension: 1536,
							// OpenAI Compatible settings are now stored directly here
							codebaseIndexOpenAiCompatibleBaseUrl: "https://imported-url.example.com/v1",
						},
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				const previousProviderProfiles = {
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				}

				mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{
						name: "openai-compatible-provider",
						id: "openai-compatible-id",
						apiProvider: providerIdentifiers.openai,
					},
					{ name: "default", id: "default-id", apiProvider: providerIdentifiers.anthropic },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)

				// Verify that the global settings were imported correctly
				expect(mockContextProxy.setValues).toHaveBeenCalledWith(
					expect.objectContaining({
						codebaseIndexConfig: expect.objectContaining({
							codebaseIndexOpenAiCompatibleBaseUrl: "https://imported-url.example.com/v1",
							codebaseIndexEmbedderModelDimension: 1536,
						}),
					}),
				)

				// Provider profiles are imported as-is
				const importedProviderProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				const importedProvider = importedProviderProfiles.apiConfigs["openai-compatible-provider"]

				// Provider still has its own settings (not modified by import)
				expect(importedProvider.codebaseIndexOpenAiCompatibleBaseUrl).toBe("https://old-url.example.com/v1")
				expect(importedProvider.codebaseIndexOpenAiCompatibleModelDimension).toBe(512)
			})

			it("should handle missing OpenAI Compatible settings gracefully during import", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "openai-compatible-provider",
						apiConfigs: {
							"openai-compatible-provider": {
								apiProvider: providerIdentifiers.openai,
								id: "openai-compatible-id",
							},
						},
						modeApiConfigs: {},
					},
					globalSettings: {
						mode: "code",
						codebaseIndexConfig: {
							codebaseIndexEnabled: true,
							codebaseIndexEmbedderProvider: "openai-compatible" as const,
							codebaseIndexEmbedderModelId: "text-embedding-3-small",
							// Missing base URL and model dimension
						},
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				const previousProviderProfiles = {
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				}

				mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{
						name: "openai-compatible-provider",
						id: "openai-compatible-id",
						apiProvider: providerIdentifiers.openai,
					},
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)
				// Should not throw an error when settings are missing
			})

			it("should not modify provider settings for non-openai-compatible providers during import", async () => {
				;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])

				const mockFileContent = JSON.stringify({
					providerProfiles: {
						currentApiConfigName: "anthropic-provider",
						apiConfigs: {
							"anthropic-provider": {
								apiProvider: providerIdentifiers.anthropic,
								id: "anthropic-id",
							},
						},
						modeApiConfigs: {},
					},
					globalSettings: {
						mode: "code",
						codebaseIndexConfig: {
							codebaseIndexEnabled: true,
							codebaseIndexEmbedderProvider: providerIdentifiers.openai, // Not openai-compatible
							codebaseIndexEmbedderModelId: "text-embedding-ada-002",
							codebaseIndexEmbedderBaseUrl: "https://api.openai.com/v1",
							codebaseIndexEmbedderModelDimension: 1536,
						},
					},
				})

				;(fs.readFile as Mock).mockResolvedValue(mockFileContent)

				const previousProviderProfiles = {
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
				}

				mockProviderSettingsManager.export.mockResolvedValue(previousProviderProfiles)
				mockProviderSettingsManager.listConfig.mockResolvedValue([
					{ name: "anthropic-provider", id: "anthropic-id", apiProvider: providerIdentifiers.anthropic },
				])

				const result = await importSettings({
					providerSettingsManager: mockProviderSettingsManager,
					contextProxy: mockContextProxy,
					customModesManager: mockCustomModesManager,
				})

				expect(result.success).toBe(true)

				// Verify that the provider settings were not modified with OpenAI Compatible fields
				const importedProviderProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
				const importedProvider = importedProviderProfiles.apiConfigs["anthropic-provider"]

				expect(importedProvider.codebaseIndexOpenAiCompatibleBaseUrl).toBeUndefined()
				expect(importedProvider.codebaseIndexOpenAiCompatibleModelDimension).toBeUndefined()
			})
		})

		it("should preserve model dimension exactly in export/import roundtrip", async () => {
			// This test specifically isolates the model dimension export/import roundtrip
			// to catch the exact issue the user is experiencing

			const testModelDimension = 768

			// Step 1: Set up a provider without OpenAI Compatible settings in profile
			const mockProviderProfiles = {
				currentApiConfigName: "test-openai-compatible",
				apiConfigs: {
					"test-openai-compatible": {
						apiProvider: providerIdentifiers.openai,
						id: "test-id",
						// Remove OpenAI Compatible settings from provider profile
					},
				},
				modeApiConfigs: {},
			}

			const mockGlobalSettings = {
				mode: "code",
				codebaseIndexConfig: {
					codebaseIndexEnabled: true,
					codebaseIndexEmbedderProvider: "openai-compatible" as const,
					codebaseIndexEmbedderModelId: "custom-embedding-model",
					codebaseIndexEmbedderBaseUrl: "https://api.example.com/v1",
					codebaseIndexEmbedderModelDimension: testModelDimension,
					// OpenAI Compatible settings are now stored directly in codebaseIndexConfig
					codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
				},
			}

			// Step 2: Mock export operation
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/test-settings.json",
			})

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
			;(fs.mkdir as Mock).mockResolvedValue(undefined)

			// Step 3: Export settings
			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			// Step 4: Verify the exported data includes the model dimension
			expect(safeWriteJson).toHaveBeenCalledWith("/mock/path/test-settings.json", {
				providerProfiles: mockProviderProfiles,
				globalSettings: mockGlobalSettings,
			})

			// Step 5: Get the exported data for import test
			const exportedData = (safeWriteJson as Mock).mock.calls[0][1]
			const exportedFileContent = JSON.stringify(exportedData)

			// Step 6: Mock import operation
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/test-settings.json" }])
			;(fs.readFile as Mock).mockResolvedValue(exportedFileContent)

			// Reset mocks for import
			clearAllMocks()
			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			})
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test-openai-compatible", id: "test-id", apiProvider: providerIdentifiers.openai },
			])

			// Step 7: Import the settings back
			const importResult = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			// Step 8: Verify import was successful
			expect(importResult.success).toBe(true)

			// Step 9: Verify that the model dimension was preserved exactly in global settings
			const importedGlobalSettings = mockContextProxy.setValues.mock.calls[0][0]
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexEmbedderModelDimension).toBe(
				testModelDimension,
			)
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl).toBe(
				"https://api.example.com/v1",
			)

			// Step 10: Verify that the embedder settings were imported correctly
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexEmbedderModelDimension).toBe(
				testModelDimension,
			)
		})

		it("should handle edge case model dimension values (0, null) correctly", async () => {
			// Test with model dimension = 0 (which is falsy but valid)
			const testModelDimension = 0

			const mockProviderProfiles = {
				currentApiConfigName: "test-openai-compatible",
				apiConfigs: {
					"test-openai-compatible": {
						apiProvider: providerIdentifiers.openai,
						id: "test-id",
						// Remove OpenAI Compatible settings from provider profile
					},
				},
				modeApiConfigs: {},
			}

			const mockGlobalSettings = {
				mode: "code",
				codebaseIndexConfig: {
					codebaseIndexEnabled: true,
					codebaseIndexEmbedderProvider: "openai-compatible" as const,
					codebaseIndexEmbedderModelId: "custom-embedding-model",
					codebaseIndexEmbedderBaseUrl: "https://api.example.com/v1",
					// OpenAI Compatible settings are now stored directly in codebaseIndexConfig
					codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
					codebaseIndexEmbedderModelDimension: testModelDimension, // 0 is a valid value
				},
			}

			// Mock export operation
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/test-settings.json",
			})

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
			;(fs.mkdir as Mock).mockResolvedValue(undefined)

			// Export settings
			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			// Verify the exported data includes the model dimension even when it's 0
			const exportedData = (safeWriteJson as Mock).mock.calls[0][1]
			expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexEmbedderModelDimension).toBe(0)

			// Test import roundtrip
			const exportedFileContent = JSON.stringify(exportedData)
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/test-settings.json" }])
			;(fs.readFile as Mock).mockResolvedValue(exportedFileContent)

			// Reset mocks for import
			clearAllMocks()
			mockProviderSettingsManager.export.mockResolvedValue({
				currentApiConfigName: "default",
				apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, id: "default-id" } },
			})
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "test-openai-compatible", id: "test-id", apiProvider: providerIdentifiers.openai },
			])

			// Import the settings back
			const importResult = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(importResult.success).toBe(true)

			// Verify that model dimension 0 was preserved in global settings
			const setValuesCall = mockContextProxy.setValues.mock.calls[0][0]
			expect(setValuesCall.codebaseIndexConfig?.codebaseIndexEmbedderModelDimension).toBe(0)
		})

		it("should handle missing model dimension gracefully", async () => {
			// Test when model dimension is undefined in global state
			const mockProviderProfiles = {
				currentApiConfigName: "test-openai-compatible",
				apiConfigs: {
					"test-openai-compatible": {
						apiProvider: providerIdentifiers.openai,
						id: "test-id",
						// Remove OpenAI Compatible settings from provider profile
					},
				},
				modeApiConfigs: {},
			}

			const mockGlobalSettings = {
				mode: "code",
				codebaseIndexConfig: {
					codebaseIndexEnabled: true,
					codebaseIndexEmbedderProvider: "openai-compatible" as const,
					codebaseIndexEmbedderModelId: "custom-embedding-model",
					codebaseIndexEmbedderBaseUrl: "https://api.example.com/v1",
				},
			}

			// Mock getGlobalState to return undefined for model dimension
			mockContextProxy.getGlobalState = vi.fn().mockImplementation((key: string) => {
				if (key === "codebaseIndexOpenAiCompatibleBaseUrl") {
					return "https://api.example.com/v1"
				}
				if (key === "codebaseIndexOpenAiCompatibleModelDimension") {
					return undefined
				}
				return undefined
			})

			// Mock export operation
			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/test-settings.json",
			})

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
			;(fs.mkdir as Mock).mockResolvedValue(undefined)

			// Export settings
			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			// Verify the exported data does NOT include model dimension when it's undefined
			const exportedData = (safeWriteJson as Mock).mock.calls[0][1]
			expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexEmbedderModelDimension).toBeUndefined()
		})

		it("should handle provider mismatch during import - BUG REPRODUCTION", async () => {
			// This test reproduces the bug where model dimension is lost when importing
			// settings where the current provider is different from the exported provider

			// Step 1: Create exported settings from "provider-a" with model dimension
			const exportedSettings = {
				providerProfiles: {
					currentApiConfigName: "provider-a",
					apiConfigs: {
						"provider-a": {
							apiProvider: providerIdentifiers.openai,
							id: "provider-a-id",
							codebaseIndexOpenAiCompatibleBaseUrl: "https://api-a.example.com/v1",
							codebaseIndexOpenAiCompatibleModelDimension: 1536,
						},
						"provider-b": {
							apiProvider: providerIdentifiers.anthropic,
							id: "provider-b-id",
						},
					},
					modeApiConfigs: {},
				},
				globalSettings: {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "https://api-a.example.com/v1",
						codebaseIndexEmbedderModelDimension: 1536,
					},
				},
			}

			// Step 2: Set up import environment where current provider is "provider-b" (different!)
			const currentProviderProfiles = {
				currentApiConfigName: "provider-b", // Different from exported settings!
				apiConfigs: {
					"provider-b": {
						apiProvider: providerIdentifiers.anthropic,
						id: "provider-b-id",
					},
				},
			}

			// Step 3: Mock import operation
			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			;(fs.readFile as Mock).mockResolvedValue(JSON.stringify(exportedSettings))

			mockProviderSettingsManager.export.mockResolvedValue(currentProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "provider-a", id: "provider-a-id", apiProvider: providerIdentifiers.openai },
				{ name: "provider-b", id: "provider-b-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Step 4: Import the settings
			const importResult = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(importResult.success).toBe(true)

			// Step 5: Check what was imported
			const importedProviderProfiles = mockProviderSettingsManager.import.mock.calls[0][0]

			// The bug: provider-a should have its model dimension preserved, but it might be lost
			// because the import logic only updates the CURRENT provider (provider-b)
			const providerA = importedProviderProfiles.apiConfigs["provider-a"]
			const providerB = importedProviderProfiles.apiConfigs["provider-b"]

			// This should pass but might fail due to the bug
			expect(providerA.codebaseIndexOpenAiCompatibleModelDimension).toBe(1536)
			expect(providerA.codebaseIndexOpenAiCompatibleBaseUrl).toBe("https://api-a.example.com/v1")

			// Provider B should not have OpenAI Compatible settings
			expect(providerB.codebaseIndexOpenAiCompatibleModelDimension).toBeUndefined()
			expect(providerB.codebaseIndexOpenAiCompatibleBaseUrl).toBeUndefined()
		})

		it("should NOT copy OpenAI Compatible settings to provider profiles - FIXED BEHAVIOR", async () => {
			// This test verifies the FIXED behavior: OpenAI Compatible settings stay in global settings only

			const exportedSettings = {
				providerProfiles: {
					currentApiConfigName: "openai-compatible-provider",
					apiConfigs: {
						"openai-compatible-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "openai-compatible-id",
							// NO OpenAI Compatible settings here in the fixed version
						},
						"anthropic-provider": {
							apiProvider: providerIdentifiers.anthropic,
							id: "anthropic-id",
						},
					},
					modeApiConfigs: {},
				},
				globalSettings: {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "https://new-url.example.com/v1",
						codebaseIndexEmbedderModelDimension: 1536,
						// OpenAI Compatible settings are stored here
						codebaseIndexOpenAiCompatibleBaseUrl: "https://new-url.example.com/v1",
						codebaseIndexOpenAiCompatibleModelDimension: 1536,
					},
				},
			}

			const currentProviderProfiles = {
				currentApiConfigName: "anthropic-provider",
				apiConfigs: {
					"anthropic-provider": {
						apiProvider: providerIdentifiers.anthropic,
						id: "anthropic-id",
					},
				},
			}

			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			;(fs.readFile as Mock).mockResolvedValue(JSON.stringify(exportedSettings))

			mockProviderSettingsManager.export.mockResolvedValue(currentProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{
					name: "openai-compatible-provider",
					id: "openai-compatible-id",
					apiProvider: providerIdentifiers.openai,
				},
				{ name: "anthropic-provider", id: "anthropic-id", apiProvider: providerIdentifiers.anthropic },
			])

			const importResult = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(importResult.success).toBe(true)

			// Verify OpenAI Compatible settings are imported to global settings
			const importedGlobalSettings = mockContextProxy.setValues.mock.calls[0][0]
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl).toBe(
				"https://new-url.example.com/v1",
			)
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleModelDimension).toBe(1536)

			// Verify provider profiles do NOT have OpenAI Compatible settings
			const importedProviderProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
			const openaiCompatibleProvider = importedProviderProfiles.apiConfigs["openai-compatible-provider"]
			const anthropicProvider = importedProviderProfiles.apiConfigs["anthropic-provider"]

			// Neither provider should have OpenAI Compatible settings
			expect(openaiCompatibleProvider.codebaseIndexOpenAiCompatibleBaseUrl).toBeUndefined()
			expect(openaiCompatibleProvider.codebaseIndexOpenAiCompatibleModelDimension).toBeUndefined()
			expect(anthropicProvider.codebaseIndexOpenAiCompatibleBaseUrl).toBeUndefined()
			expect(anthropicProvider.codebaseIndexOpenAiCompatibleModelDimension).toBeUndefined()
		})

		it("should keep OpenAI Compatible settings in global state only - FIXED BEHAVIOR", async () => {
			// This test verifies that OpenAI Compatible settings remain in global state
			// and are NOT copied to provider profiles

			const exportedSettings = {
				providerProfiles: {
					currentApiConfigName: "anthropic-provider",
					apiConfigs: {
						"anthropic-provider": {
							apiProvider: providerIdentifiers.anthropic,
							id: "anthropic-id",
						},
						"openai-compatible-provider": {
							apiProvider: providerIdentifiers.openai,
							id: "openai-compatible-id",
							// NO OpenAI Compatible settings in provider profiles
						},
					},
					modeApiConfigs: {},
				},
				globalSettings: {
					mode: "code",
					codebaseIndexConfig: {
						codebaseIndexEnabled: true,
						codebaseIndexEmbedderProvider: "openai-compatible" as const,
						codebaseIndexEmbedderModelId: "text-embedding-3-small",
						codebaseIndexEmbedderBaseUrl: "https://updated.example.com/v1",
						codebaseIndexEmbedderModelDimension: 1536,
						// OpenAI Compatible settings are stored here
						codebaseIndexOpenAiCompatibleBaseUrl: "https://updated.example.com/v1",
						codebaseIndexOpenAiCompatibleModelDimension: 1536,
					},
				},
			}

			const currentProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: {
						apiProvider: providerIdentifiers.openai,
						id: "default-id",
					},
				},
			}

			;(vscode.window.showOpenDialog as Mock).mockResolvedValue([{ fsPath: "/mock/path/settings.json" }])
			;(fs.readFile as Mock).mockResolvedValue(JSON.stringify(exportedSettings))

			mockProviderSettingsManager.export.mockResolvedValue(currentProviderProfiles)
			mockProviderSettingsManager.listConfig.mockResolvedValue([
				{ name: "anthropic-provider", id: "anthropic-id", apiProvider: providerIdentifiers.anthropic },
				{
					name: "openai-compatible-provider",
					id: "openai-compatible-id",
					apiProvider: providerIdentifiers.openai,
				},
				{ name: "default", id: "default-id", apiProvider: providerIdentifiers.openai },
			])

			const importResult = await importSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
				customModesManager: mockCustomModesManager,
			})

			expect(importResult.success).toBe(true)

			// Verify OpenAI Compatible settings are imported to global settings
			const importedGlobalSettings = mockContextProxy.setValues.mock.calls[0][0]
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl).toBe(
				"https://updated.example.com/v1",
			)
			expect(importedGlobalSettings.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleModelDimension).toBe(1536)

			// Verify NO provider profiles have OpenAI Compatible settings
			const importedProviderProfiles = mockProviderSettingsManager.import.mock.calls[0][0]
			const anthropicProvider = importedProviderProfiles.apiConfigs["anthropic-provider"]
			const openaiCompatibleProvider = importedProviderProfiles.apiConfigs["openai-compatible-provider"]

			// Neither provider should have OpenAI Compatible settings
			expect(anthropicProvider.codebaseIndexOpenAiCompatibleBaseUrl).toBeUndefined()
			expect(anthropicProvider.codebaseIndexOpenAiCompatibleModelDimension).toBeUndefined()
			expect(openaiCompatibleProvider.codebaseIndexOpenAiCompatibleBaseUrl).toBeUndefined()
			expect(openaiCompatibleProvider.codebaseIndexOpenAiCompatibleModelDimension).toBeUndefined()
		})

		it("should export OpenAI Compatible settings from global state when provider is openai-compatible", async () => {
			// This test reproduces the bug where codebaseIndexEmbedderModelDimension is missing from exported JSON
			// when the OpenAI Compatible settings are stored in global state via contextProxy

			;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
				fsPath: "/mock/path/zoo-code-settings.json",
			})

			// Set up provider profiles - note that the OpenAI Compatible provider does NOT have
			// the codebaseIndexOpenAiCompatibleBaseUrl and codebaseIndexOpenAiCompatibleModelDimension
			// fields in the provider profile itself
			const mockProviderProfiles = {
				currentApiConfigName: "openrouter-provider", // Current provider is OpenRouter
				apiConfigs: {
					"openrouter-provider": {
						apiProvider: providerIdentifiers.openrouter,
						id: "openrouter-id",
						// OpenRouter doesn't have OpenAI Compatible fields
					},
				},
				modeApiConfigs: {},
			}

			// The global settings now include OpenAI Compatible settings directly in codebaseIndexConfig
			const mockGlobalSettings = {
				mode: "code",
				codebaseIndexConfig: {
					codebaseIndexEnabled: true,
					codebaseIndexEmbedderProvider: "openai-compatible" as const,
					codebaseIndexEmbedderModelId: "text-embedding-3-small",
					codebaseIndexEmbedderBaseUrl: "https://custom-api.example.com/v1",
					codebaseIndexEmbedderModelDimension: 1536,
					// OpenAI Compatible settings are now included directly
					codebaseIndexOpenAiCompatibleBaseUrl: "https://custom-api.example.com/v1",
					codebaseIndexOpenAiCompatibleModelDimension: 1536,
				},
			}

			mockProviderSettingsManager.export.mockResolvedValue(mockProviderProfiles)
			mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
			;(fs.mkdir as Mock).mockResolvedValue(undefined)

			await exportSettings({
				providerSettingsManager: mockProviderSettingsManager,
				contextProxy: mockContextProxy,
			})

			// Verify that the exported JSON contains the OpenAI Compatible settings
			const exportedData = (safeWriteJson as Mock).mock.calls[0][1]

			// With the fix, these values are now properly exported
			expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexOpenAiCompatibleModelDimension).toBe(
				1536,
			)
			expect(exportedData.globalSettings.codebaseIndexConfig.codebaseIndexOpenAiCompatibleBaseUrl).toBe(
				"https://custom-api.example.com/v1",
			)
		})

		it.each([
			{
				testCase: "supportsReasoningBudget is false",
				providerName: "deepseek-provider",
				modelId: "deepseek-v4-flash",
				providerId: "deepseek-id",
			},
			{
				testCase: "requiredReasoningBudget is false",
				providerName: "deepseek-provider-2",
				modelId: "deepseek-v4-pro",
				providerId: "deepseek-id-2",
			},
		])(
			"should exclude modelMaxTokens and modelMaxThinkingTokens when $testCase",
			async ({ providerName, modelId, providerId }) => {
				// This test verifies that token fields are excluded when model doesn't support reasoning budget
				// Using deepseek provider which uses apiModelId and has supportsReasoningBudget: false

				;(vscode.window.showSaveDialog as Mock).mockResolvedValue({
					fsPath: "/mock/path/zoo-code-settings.json",
				})

				// Use a real ProviderSettingsManager instance to test the actual filtering logic
				const realProviderSettingsManager = new ProviderSettingsManager(mockExtensionContext)

				// Wait for initialization to complete
				await realProviderSettingsManager.initialize()

				// Save a deepseek provider config with token fields
				await realProviderSettingsManager.saveConfig(providerName, {
					apiProvider: providerIdentifiers.deepseek,
					apiModelId: modelId,
					id: providerId,
					deepSeekApiKey: "test-key",
					modelMaxTokens: 4096, // This should be removed during export
					modelMaxThinkingTokens: 2048, // This should be removed during export
				})

				// Set this as the current provider
				await realProviderSettingsManager.activateProfile({ name: providerName })

				const mockGlobalSettings = {
					mode: "code",
					autoApprovalEnabled: true,
				}

				mockContextProxy.export.mockResolvedValue(mockGlobalSettings)
				;(fs.mkdir as Mock).mockResolvedValue(undefined)

				await exportSettings({
					providerSettingsManager: realProviderSettingsManager,
					contextProxy: mockContextProxy,
				})

				// Get the exported data
				const exportedData = (safeWriteJson as Mock).mock.calls[0][1]

				// Verify that token fields were excluded because reasoning budget is not supported/required
				const provider = exportedData.providerProfiles.apiConfigs[providerName]
				expect(provider).toBeDefined()
				expect(provider.apiModelId).toBe(modelId)
				expect("modelMaxTokens" in provider).toBe(false) // Should be excluded
				expect("modelMaxThinkingTokens" in provider).toBe(false) // Should be excluded
			},
		)
	})
})
