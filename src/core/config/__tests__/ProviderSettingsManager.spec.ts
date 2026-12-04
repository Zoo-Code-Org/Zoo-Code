// npx vitest src/core/config/__tests__/ProviderSettingsManager.spec.ts

import {
	OPEN_AI_CODEX_SERVICE_TIER_KEY,
	OpenAiCodexServiceTier,
	providerIdentifiers,
	openAiModelInfoSaneDefaults,
	retiredProviderIdentifiers,
	type ProviderSettings,
} from "@roo-code/types"

import { clearAllMocks } from "../../../test-utils/reset"
import { makeExtensionContext } from "../../../test-utils/vscode"

import { ProviderSettingsManager, ProviderSettingsNotFoundError, ProviderProfiles } from "../ProviderSettingsManager"

// `export()` builds an API handler per profile to read model capabilities. Mock
// buildApiHandler with the real @roo-code/types model definitions so the token-field
// filtering is driven by real capability flags, and so this suite stays isolated from
// sibling specs that also mock "../../../api" (avoids a cross-file mock leak under
// Vitest's singleFork pool).
// Every handler export() builds, so tests can check each temporary one is released. A test can
// set `failGetModel` to make reading model info throw.
const builtHandlers = vi.hoisted(() =>
	Object.assign([] as Array<{ apiProvider?: string; dispose: ReturnType<typeof vi.fn> }>, { failGetModel: false }),
)

vi.mock("../../../api", async () => {
	const types = await vi.importActual<typeof import("@roo-code/types")>("@roo-code/types")
	const zaiModels = { ...types.internationalZAiModels, ...types.mainlandZAiModels } as Record<string, unknown>
	const anthropicModels = types.anthropicModels as Record<string, unknown>
	const modelInfoFor = (config: { apiProvider?: string; apiModelId?: string }) => {
		const id = config?.apiModelId ?? ""
		switch (config?.apiProvider) {
			case types.providerIdentifiers.zai:
				return zaiModels[id] ?? {}
			case types.providerIdentifiers.anthropic:
				return anthropicModels[id] ?? {}
			default:
				return {}
		}
	}
	return {
		buildApiHandler: (config: { apiProvider?: string; apiModelId?: string }) => {
			const handler = {
				apiProvider: config?.apiProvider,
				getModel: () => {
					if (builtHandlers.failGetModel) throw new Error("no model info")
					return { id: config?.apiModelId ?? "", info: modelInfoFor(config) }
				},
				// Handlers such as GitHub Copilot hold a host listener export() must release.
				dispose: vi.fn(),
			}
			builtHandlers.push(handler)
			return handler
		},
	}
})

const mockSecrets = {
	get: vi.fn(),
	store: vi.fn(),
	delete: vi.fn(),
}

const mockGlobalState = {
	get: vi.fn(),
	update: vi.fn(),
}

const baseContext = makeExtensionContext()
const mockContext = makeExtensionContext({
	secrets: { ...baseContext.secrets, ...mockSecrets },
	globalState: { ...baseContext.globalState, ...mockGlobalState },
})

describe("ProviderSettingsManager", () => {
	let providerSettingsManager: ProviderSettingsManager

	beforeEach(() => {
		clearAllMocks()
		// Reset all mock implementations to default successful behavior
		mockSecrets.get.mockResolvedValue(null)
		mockSecrets.store.mockResolvedValue(undefined)
		mockSecrets.delete.mockResolvedValue(undefined)
		mockGlobalState.get.mockReturnValue(undefined)
		mockGlobalState.update.mockResolvedValue(undefined)

		providerSettingsManager = new ProviderSettingsManager(mockContext)
	})

	describe("initialize", () => {
		it("serializes critical sections across managers bound to the same secrets key", async () => {
			const first = new ProviderSettingsManager(mockContext)
			const second = new ProviderSettingsManager(mockContext)
			const events: string[] = []
			let releaseFirst: () => void = () => {}
			const firstGate = new Promise<void>((resolve) => {
				releaseFirst = resolve
			})

			const firstRun = first.runExclusiveAcrossInstances(async () => {
				events.push("first:enter")
				await firstGate
				events.push("first:exit")
			})
			// Let the first critical section start before the second one is queued.
			await new Promise((resolve) => setTimeout(resolve, 0))
			const secondRun = second.runExclusiveAcrossInstances(async () => {
				events.push("second:enter")
			})
			await new Promise((resolve) => setTimeout(resolve, 0))

			// The sidebar and each editor tab own a manager over the same
			// context.secrets: without a lock shared by those instances the second
			// critical section starts while the first is still inside it.
			expect(events).toEqual(["first:enter"])

			releaseFirst()
			await Promise.all([firstRun, secondRun])
			expect(events).toEqual(["first:enter", "first:exit", "second:enter"])
		})

		it("keeps the shared critical section usable after a rejection", async () => {
			const first = new ProviderSettingsManager(mockContext)
			const second = new ProviderSettingsManager(mockContext)

			await expect(
				first.runExclusiveAcrossInstances(async () => {
					throw new Error("boom")
				}),
			).rejects.toThrow("boom")

			await expect(second.runExclusiveAcrossInstances(async () => "ok")).resolves.toBe("ok")
		})

		it("should not write to storage when secrets.get returns null", async () => {
			// Mock readConfig to return null
			mockSecrets.get.mockResolvedValueOnce(null)

			await providerSettingsManager.initialize()

			// Should not write to storage because readConfig returns defaultConfig
			expect(mockSecrets.store).not.toHaveBeenCalled()
		})

		it("should not initialize config if it exists and migrations are complete", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
							id: "default",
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
				}),
			)

			await providerSettingsManager.initialize()

			expect(mockSecrets.store).not.toHaveBeenCalled()
		})

		it("should generate IDs for configs that lack them", async () => {
			// Mock a config with missing IDs
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
						},
						test: {
							apiProvider: providerIdentifiers.anthropic,
						},
					},
					migrations: {
						rateLimitSecondsMigrated: true,
					},
				}),
			)

			await providerSettingsManager.initialize()

			// Should have written the config with new IDs
			expect(mockSecrets.store).toHaveBeenCalled()
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1]) // Get the latest call
			expect(storedConfig.apiConfigs.default.id).toBeTruthy()
			expect(storedConfig.apiConfigs.test.id).toBeTruthy()
		})

		it("should call migrateRateLimitSeconds if it has not done so already", async () => {
			mockGlobalState.get.mockResolvedValue(42)

			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
							id: "default",
							rateLimitSeconds: undefined,
						},
						test: {
							apiProvider: providerIdentifiers.anthropic,
							rateLimitSeconds: undefined,
						},
						existing: {
							apiProvider: providerIdentifiers.anthropic,
							// this should not really be possible, unless someone has loaded a hand edited config,
							// but we don't overwrite so we'll check that
							rateLimitSeconds: 43,
						},
					},
					migrations: {
						rateLimitSecondsMigrated: false,
					},
				}),
			)

			await providerSettingsManager.initialize()

			// Get the last call to store, which should contain the migrated config
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])
			expect(storedConfig.apiConfigs.default.rateLimitSeconds).toEqual(42)
			expect(storedConfig.apiConfigs.test.rateLimitSeconds).toEqual(42)
			expect(storedConfig.apiConfigs.existing.rateLimitSeconds).toEqual(43)
		})

		it("should call migrateConsecutiveMistakeLimit if it has not done so already", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
							id: "default",
							consecutiveMistakeLimit: undefined,
						},
						test: {
							apiProvider: providerIdentifiers.anthropic,
							consecutiveMistakeLimit: undefined,
						},
						existing: {
							apiProvider: providerIdentifiers.anthropic,
							// this should not really be possible, unless someone has loaded a hand edited config,
							// but we don't overwrite so we'll check that
							consecutiveMistakeLimit: 5,
						},
					},
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: false,
					},
				}),
			)

			await providerSettingsManager.initialize()

			// Get the last call to store, which should contain the migrated config
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])
			expect(storedConfig.apiConfigs.default.consecutiveMistakeLimit).toEqual(3)
			expect(storedConfig.apiConfigs.test.consecutiveMistakeLimit).toEqual(3)
			expect(storedConfig.apiConfigs.existing.consecutiveMistakeLimit).toEqual(5)
			expect(storedConfig.migrations.consecutiveMistakeLimitMigrated).toEqual(true)
		})

		it("should call migrateToolRepetitionLimits if it has not done so already", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
							id: "default",
						},
						existing: {
							apiProvider: providerIdentifiers.anthropic,
							consecutiveMistakeLimit: 7,
						},
						preset: {
							apiProvider: providerIdentifiers.anthropic,
							// Pre-existing repetition limits should not be overwritten
							toolRepetitionSoftLimit: 1,
						},
						unlimited: {
							apiProvider: providerIdentifiers.anthropic,
							// Hard stop disabled: the soft tier must be disabled too
							consecutiveMistakeLimit: 0,
						},
						unlimitedPreset: {
							apiProvider: providerIdentifiers.anthropic,
							consecutiveMistakeLimit: 0,
							// An explicit soft limit is preserved even when the hard stop is disabled
							toolRepetitionSoftLimit: 4,
						},
					},
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: true,
						toolRepetitionLimitsMigrated: false,
					},
				}),
			)

			await providerSettingsManager.initialize()

			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])

			// Default soft limit applied everywhere it was missing
			expect(storedConfig.apiConfigs.default.toolRepetitionSoftLimit).toEqual(2)
			expect(storedConfig.apiConfigs.existing.toolRepetitionSoftLimit).toEqual(2)

			// Pre-existing soft limit is not overwritten
			expect(storedConfig.apiConfigs.preset.toolRepetitionSoftLimit).toEqual(1)

			// Profiles with the hard stop disabled keep the soft tier disabled
			expect(storedConfig.apiConfigs.unlimited.toolRepetitionSoftLimit).toEqual(0)
			expect(storedConfig.apiConfigs.unlimited.consecutiveMistakeLimit).toEqual(0)
			expect(storedConfig.apiConfigs.unlimitedPreset.toolRepetitionSoftLimit).toEqual(4)

			expect(storedConfig.migrations.toolRepetitionLimitsMigrated).toEqual(true)
		})

		it("should preserve profiles with persisted null repetition limits and let migrations default them", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.anthropic,
							id: "default",
							// A previously persisted null value must not cause the profile to be dropped
							// during load() before migrateToolRepetitionLimits can default it.
							consecutiveMistakeLimit: null,
							toolRepetitionSoftLimit: null,
						},
					},
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: false,
						toolRepetitionLimitsMigrated: false,
					},
				}),
			)

			await providerSettingsManager.initialize()

			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])

			// The profile must survive load() rather than being silently deleted.
			expect(storedConfig.apiConfigs.default).toBeDefined()
			// null values are normalized to defaults by the migrations.
			expect(storedConfig.apiConfigs.default.consecutiveMistakeLimit).toEqual(3)
			expect(storedConfig.apiConfigs.default.toolRepetitionSoftLimit).toEqual(2)
		})

		it("should not mark toolRepetitionLimitsMigrated complete when the migration fails", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.anthropic,
							id: "default",
						},
					},
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: true,
						toolRepetitionLimitsMigrated: false,
						todoListEnabledMigrated: true,
						claudeCodeLegacySettingsMigrated: true,
						routerProviderMigrated: true,
					},
				}),
			)

			// Typed view of the private method so it can be spied on without `as any`.
			const migrationSpy = vi
				.spyOn(
					providerSettingsManager as unknown as {
						migrateToolRepetitionLimits: (profiles: ProviderProfiles) => Promise<boolean>
					},
					"migrateToolRepetitionLimits",
				)
				.mockResolvedValue(false)

			await providerSettingsManager.initialize()

			expect(migrationSpy).toHaveBeenCalledTimes(1)
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])
			// The flag must remain false so the migration is retried on next initialization.
			expect(storedConfig.migrations.toolRepetitionLimitsMigrated).toBe(false)
		})

		it("should retry the tool repetition migration on the next initialize after a failure", async () => {
			const persisted = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: {
						apiProvider: providerIdentifiers.anthropic,
						id: "default",
					},
				},
				migrations: {
					rateLimitSecondsMigrated: true,
					openAiHeadersMigrated: true,
					consecutiveMistakeLimitMigrated: true,
					toolRepetitionLimitsMigrated: false,
					todoListEnabledMigrated: true,
					claudeCodeLegacySettingsMigrated: true,
					routerProviderMigrated: true,
				},
			}
			let stored = JSON.stringify(persisted)
			mockSecrets.get.mockImplementation(async () => stored)
			mockSecrets.store.mockImplementation(async (_key: string, value: string) => {
				stored = value
			})

			const migrationSpy = vi
				.spyOn(
					providerSettingsManager as unknown as {
						migrateToolRepetitionLimits: (profiles: ProviderProfiles) => Promise<boolean>
					},
					"migrateToolRepetitionLimits",
				)
				.mockResolvedValueOnce(false)

			await providerSettingsManager.initialize()
			expect(JSON.parse(stored).migrations.toolRepetitionLimitsMigrated).toBe(false)

			// Second run uses the real implementation and succeeds.
			await providerSettingsManager.initialize()
			expect(migrationSpy).toHaveBeenCalledTimes(2)
			const finalConfig = JSON.parse(stored)
			expect(finalConfig.migrations.toolRepetitionLimitsMigrated).toBe(true)
			expect(finalConfig.apiConfigs.default.toolRepetitionSoftLimit).toEqual(2)
		})

		it("should not throw and report failure if migrateToolRepetitionLimits encounters an error", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// A frozen apiConfig causes the property assignment inside the migration
			// to throw in strict mode, exercising the catch/error branch.
			const frozenConfig = Object.freeze({ apiProvider: providerIdentifiers.anthropic })
			const providerProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					frozen: frozenConfig,
				},
			} as unknown as ProviderProfiles

			// The migration must swallow the error and report failure so the caller
			// does not mark the migration as complete.
			await expect(
				(
					providerSettingsManager as unknown as {
						migrateToolRepetitionLimits: (profiles: ProviderProfiles) => Promise<boolean>
					}
				).migrateToolRepetitionLimits(providerProfiles),
			).resolves.toBe(false)

			expect(consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to migrate tool repetition limits"),
				expect.anything(),
			)

			consoleErrorSpy.mockRestore()
		})

		it("should call migrateTodoListEnabled if it has not done so already", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
							id: "default",
							todoListEnabled: undefined,
						},
						test: {
							apiProvider: providerIdentifiers.anthropic,
							todoListEnabled: undefined,
						},
						existing: {
							apiProvider: providerIdentifiers.anthropic,
							// this should not really be possible, unless someone has loaded a hand edited config,
							// but we don't overwrite so we'll check that
							todoListEnabled: false,
						},
					},
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: true,
						todoListEnabledMigrated: false,
					},
				}),
			)

			await providerSettingsManager.initialize()

			// Get the last call to store, which should contain the migrated config
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])
			expect(storedConfig.apiConfigs.default.todoListEnabled).toEqual(true)
			expect(storedConfig.apiConfigs.test.todoListEnabled).toEqual(true)
			expect(storedConfig.apiConfigs.existing.todoListEnabled).toEqual(false)
			expect(storedConfig.migrations.todoListEnabledMigrated).toEqual(true)
		})

		it("should migrate legacy Roo provider profiles into a setup-needed fallback", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							config: {},
							id: "default",
							apiProvider: retiredProviderIdentifiers.roo,
							apiModelId: "roo/code-supernova", // Old model ID
						},
						test: {
							apiProvider: retiredProviderIdentifiers.roo,
							apiModelId: "roo/code-supernova", // Old model ID
						},
						existing: {
							apiProvider: retiredProviderIdentifiers.roo,
							apiModelId: "roo/code-supernova-1-million", // Already migrated
						},
						otherProvider: {
							apiProvider: providerIdentifiers.anthropic,
							apiModelId: "roo/code-supernova", // Should not be migrated (different provider)
						},
						noProvider: {
							id: "no-provider",
							apiModelId: "roo/code-supernova", // Should not be migrated (no provider)
						},
					},
					migrations: {
						routerProviderMigrated: false,
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: true,
						todoListEnabledMigrated: true,
					},
				}),
			)

			await providerSettingsManager.initialize()

			// Get the last call to store, which should contain the migrated config
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])

			// Roo provider configs should be downgraded into an unconfigured fallback state
			expect(storedConfig.apiConfigs.default.apiProvider).toBeUndefined()
			expect(storedConfig.apiConfigs.default.apiModelId).toBeUndefined()
			expect(storedConfig.apiConfigs.test.apiProvider).toBeUndefined()
			expect(storedConfig.apiConfigs.test.apiModelId).toBeUndefined()
			expect(storedConfig.apiConfigs.existing.apiProvider).toBeUndefined()
			expect(storedConfig.apiConfigs.existing.apiModelId).toBeUndefined()
			expect(storedConfig.migrations.routerProviderMigrated).toEqual(true)

			// Non-roo provider configs should not be migrated
			expect(storedConfig.apiConfigs.otherProvider.apiModelId).toEqual("roo/code-supernova")
			expect(storedConfig.apiConfigs.noProvider.apiModelId).toEqual("roo/code-supernova")
		})

		it("should downgrade Roo provider when saving a profile", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: { id: "default" },
					},
					migrations: {},
				}),
			)

			await providerSettingsManager.saveConfig("router-profile", {
				id: "router-id",
				apiProvider: retiredProviderIdentifiers.roo,
				apiModelId: "roo/code-supernova",
				rooApiKey: "router-key",
			} as unknown as ProviderSettings)

			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])
			expect(storedConfig.apiConfigs["router-profile"]).toEqual({ id: "router-id" })
		})

		it("should throw error if secrets storage fails", async () => {
			mockSecrets.get.mockRejectedValue(new Error("Storage failed"))

			await expect(providerSettingsManager.initialize()).rejects.toThrow(
				"Failed to initialize config: Error: Failed to read provider profiles from secrets: Error: Storage failed",
			)
		})
	})

	describe("ListConfig", () => {
		it("should list all available configs", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: {
						id: "default",
					},
					test: {
						apiProvider: providerIdentifiers.anthropic,
						id: "test-id",
					},
				},
				modeApiConfigs: {
					code: "default",
					architect: "default",
					ask: "default",
				},
				migrations: {
					rateLimitSecondsMigrated: false,
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const configs = await providerSettingsManager.listConfig()
			expect(configs).toEqual([
				{ name: "default", id: "default", apiProvider: undefined },
				{ name: "test", id: "test-id", apiProvider: providerIdentifiers.anthropic },
			])
		})

		it("should handle empty config file", async () => {
			const emptyConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {},
				modeApiConfigs: {
					code: "default",
					architect: "default",
					ask: "default",
				},
				migrations: {
					rateLimitSecondsMigrated: false,
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(emptyConfig))

			const configs = await providerSettingsManager.listConfig()
			expect(configs).toEqual([])
		})

		it("should throw error if reading from secrets fails", async () => {
			mockSecrets.get.mockRejectedValue(new Error("Read failed"))

			await expect(providerSettingsManager.listConfig()).rejects.toThrow(
				"Failed to list configs: Error: Failed to read provider profiles from secrets: Error: Read failed",
			)
		})
	})

	describe("SaveConfig", () => {
		it("should save new config", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {},
					},
					modeApiConfigs: {
						code: "default",
						architect: "default",
						ask: "default",
					},
				}),
			)

			const newConfig: ProviderSettings = {
				apiProvider: providerIdentifiers.vertex,
				apiModelId: "gemini-2.5-flash-preview-05-20",
				vertexKeyFile: "test-key-file",
			}

			await providerSettingsManager.saveConfig("test", newConfig)

			// Get the actual stored config to check the generated ID
			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			const testConfigId = storedConfig.apiConfigs.test.id

			const expectedConfig = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: {},
					test: {
						...newConfig,
						id: testConfigId,
					},
				},
				modeApiConfigs: {
					code: "default",
					architect: "default",
					ask: "default",
				},
			}

			expect(mockSecrets.store.mock.calls[0][0]).toEqual("roo_cline_config_api_config")
			expect(storedConfig).toEqual(expectedConfig)
		})

		it.each([OpenAiCodexServiceTier.Default, OpenAiCodexServiceTier.Priority] as const)(
			"should persist the OpenAI Codex %s speed preference",
			async (openAiCodexServiceTier) => {
				mockSecrets.get.mockResolvedValue(
					JSON.stringify({
						currentApiConfigName: "default",
						apiConfigs: { default: {} },
						modeApiConfigs: {},
					}),
				)

				await providerSettingsManager.saveConfig("codex", {
					apiProvider: providerIdentifiers.openaiCodex,
					apiModelId: "gpt-5.6-sol",
					[OPEN_AI_CODEX_SERVICE_TIER_KEY]: openAiCodexServiceTier,
				})

				const storedProfiles = JSON.parse(mockSecrets.store.mock.calls.at(-1)?.[1])
				expect(storedProfiles.apiConfigs.codex).toMatchObject({
					apiProvider: providerIdentifiers.openaiCodex,
					apiModelId: "gpt-5.6-sol",
					[OPEN_AI_CODEX_SERVICE_TIER_KEY]: openAiCodexServiceTier,
				})
			},
		)

		it.each([undefined, "auto", "on", "off"] as const)(
			"round-trips LiteLLM reasoning preservation %s through profile storage",
			async (litellmPreserveReasoning) => {
				const configuration: ProviderSettings = {
					apiProvider: providerIdentifiers.litellm,
					litellmModelId: "custom-alias",
					litellmPreserveReasoning,
				}
				await providerSettingsManager.saveConfig("litellm", configuration)
				const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
				mockSecrets.get.mockResolvedValue(serializedProfiles)
				const reloaded = new ProviderSettingsManager(mockContext)
				const profile = await reloaded.getProfile({ name: "litellm" })
				expect(profile.litellmPreserveReasoning).toBe(litellmPreserveReasoning)
			},
		)

		it.each([true, false, undefined])(
			"round-trips OpenAI-compatible reasoning and Responses settings through profile storage when enabled is %s",
			async (enableReasoningEffort) => {
				const configuration: ProviderSettings = {
					apiProvider: providerIdentifiers.openai,
					openAiModelId: "custom-model",
					enableReasoningEffort,
					openAiUseResponsesApi: enableReasoningEffort,
					reasoningEffort: "low",
					openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, reasoningEffort: "max" },
				}
				await providerSettingsManager.saveConfig("compatible", configuration)

				const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
				mockSecrets.get.mockResolvedValue(serializedProfiles)
				const reloadedManager = new ProviderSettingsManager(mockContext)
				const profile = await reloadedManager.getProfile({ name: "compatible" })

				expect(profile.openAiUseResponsesApi).toBe(enableReasoningEffort)
				expect(profile.enableReasoningEffort).toBe(enableReasoningEffort)
				expect(profile.reasoningEffort).toBe("low")
				expect(profile.openAiCustomModelInfo).toEqual(configuration.openAiCustomModelInfo)
			},
		)

		it("persists OpenAI-compatible Extra Body only on OpenAI-compatible profiles", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { default: {} },
					modeApiConfigs: {},
				}),
			)
			const openAiExtraBody = JSON.stringify({ metadata: { completion_window: "balanced" } })

			await providerSettingsManager.saveConfig("sail", {
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "zai-org/GLM-5.2-FP8",
				openAiExtraBody,
			})

			let storedProfiles = JSON.parse(mockSecrets.store.mock.calls.at(-1)?.[1])
			expect(storedProfiles.apiConfigs.sail).toMatchObject({ openAiExtraBody })

			mockSecrets.get.mockResolvedValue(JSON.stringify(storedProfiles))
			await providerSettingsManager.saveConfig("anthropic", {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
				openAiExtraBody,
			})

			storedProfiles = JSON.parse(mockSecrets.store.mock.calls.at(-1)?.[1])
			expect(storedProfiles.apiConfigs.anthropic).not.toHaveProperty("openAiExtraBody")
		})

		it("should only save provider relevant settings", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {},
					},
					modeApiConfigs: {
						code: "default",
						architect: "default",
						ask: "default",
					},
				}),
			)

			const newConfig: ProviderSettings = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
			}
			const newConfigWithExtra: ProviderSettings = {
				...newConfig,
				openRouterApiKey: "another-key",
			}

			await providerSettingsManager.saveConfig("test", newConfigWithExtra)

			// Get the actual stored config to check the generated ID
			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[mockSecrets.store.mock.calls.length - 1][1])
			const testConfigId = storedConfig.apiConfigs.test.id

			const expectedConfig = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: {},
					test: {
						...newConfig,
						id: testConfigId,
					},
				},
				modeApiConfigs: {
					code: "default",
					architect: "default",
					ask: "default",
				},
			}

			expect(mockSecrets.store.mock.calls[0][0]).toEqual("roo_cline_config_api_config")
			expect(storedConfig).toEqual(expectedConfig)
		})

		it("should update existing config", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					test: {
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "old-key",
						id: "test-id",
					},
				},
				migrations: {
					rateLimitSecondsMigrated: false,
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const updatedConfig: ProviderSettings = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "new-key",
			}

			await providerSettingsManager.saveConfig("test", updatedConfig)

			const expectedConfig = {
				currentApiConfigName: "default",
				apiConfigs: {
					test: {
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "new-key",
						id: "test-id",
					},
				},
				migrations: {
					rateLimitSecondsMigrated: false,
				},
			}

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[mockSecrets.store.mock.calls.length - 1][1])
			expect(mockSecrets.store.mock.calls[mockSecrets.store.mock.calls.length - 1][0]).toEqual(
				"roo_cline_config_api_config",
			)
			expect(storedConfig).toEqual(expectedConfig)
		})

		it("should throw error if secrets storage fails", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { default: {} },
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
					},
				}),
			)
			mockSecrets.store.mockRejectedValue(new Error("Storage failed"))

			await expect(providerSettingsManager.saveConfig("test", {})).rejects.toThrow(
				"Failed to save config: Error: Failed to write provider profiles to secrets: Error: Storage failed",
			)
		})

		it("keeps nested defaults pristine when the initial save fails", async () => {
			mockSecrets.store.mockRejectedValueOnce(new Error("Storage failed"))

			await expect(
				providerSettingsManager.saveConfig("default", {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "test-key",
				}),
			).rejects.toThrow("Storage failed")

			await expect(providerSettingsManager.listConfig()).resolves.toEqual([
				{ name: "default", id: expect.any(String), apiProvider: undefined },
			])
		})

		it("should preserve full fields including legacy provider-specific keys when saving retired provider profiles", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {},
					},
					modeApiConfigs: {
						code: "default",
						architect: "default",
						ask: "default",
					},
				}),
			)

			// Include a legacy provider-specific field (groqApiKey) that is no
			// longer in the schema — passthrough() must keep it.
			const retiredConfig = {
				apiProvider: retiredProviderIdentifiers.groq,
				apiKey: "legacy-key",
				apiModelId: "legacy-model",
				openAiBaseUrl: "https://legacy.example/v1",
				openAiApiKey: "legacy-openai-key",
				modelMaxTokens: 4096,
				groqApiKey: "legacy-groq-specific-key",
			} as ProviderSettings

			await providerSettingsManager.saveConfig("retired", retiredConfig)

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[mockSecrets.store.mock.calls.length - 1][1])
			expect(storedConfig.apiConfigs.retired.apiProvider).toBe("groq")
			expect(storedConfig.apiConfigs.retired.apiKey).toBe("legacy-key")
			expect(storedConfig.apiConfigs.retired.apiModelId).toBe("legacy-model")
			expect(storedConfig.apiConfigs.retired.openAiBaseUrl).toBe("https://legacy.example/v1")
			expect(storedConfig.apiConfigs.retired.openAiApiKey).toBe("legacy-openai-key")
			expect(storedConfig.apiConfigs.retired.modelMaxTokens).toBe(4096)
			// Verify legacy provider-specific field is preserved via passthrough
			expect(storedConfig.apiConfigs.retired.groqApiKey).toBe("legacy-groq-specific-key")
			expect(storedConfig.apiConfigs.retired.id).toBeTruthy()
		})

		it("keeps a stored profile secret when a later save never mentions it", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "stored-key",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterBaseUrl: "https://openrouter.ai/api/v1",
				openRouterModelId: "openai/gpt-4.1",
			})

			// Read the store the save actually wrote: the get mock is fixed, so re-seed it with what was
			// stored before asking the manager for the profile back.
			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			// A caller that never names the secret key - a read-modify-write round trip that filters secrets
			// out of the settings before sending them back - must not delete the credential the record already
			// holds. Presence, not truthiness, is the test for a mention: the two rows below cover a key that
			// is present with "" or with undefined, which are explicit clears.
			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBe("stored-key")

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				openRouterApiKey: "stored-key",
			})
		})

		it("keeps a stored profile secret when the payload names no provider at all", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "stored-key",
							openRouterBaseUrl: "https://openrouter.ai/api/v1",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			// The flow that regressed end to end: API.setConfiguration (src/extension/api.ts:674) hands the
			// whole settings payload straight to saveConfig, so a payload carrying only modeApiConfigs
			// names neither a provider nor the credential. The provider the stored record already carries
			// is the only thing that says which provider family the preserved credential belongs to.
			await providerSettingsManager.saveConfig("default", {
				modeApiConfigs: { plan: "default" },
			} as unknown as ProviderSettings)

			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBe("stored-key")

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				openRouterApiKey: "stored-key",
			})
		})

		it("keeps a retired provider record whole when the save names no provider", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: retiredProviderIdentifiers.groq,
							id: "default-id",
							apiKey: "legacy-retired-key",
							apiModelId: "legacy-model",
							groqApiKey: "legacy-groq-specific-key",
						},
					},
					modeApiConfigs: {},
				}),
			)

			// The effective provider is also what picks the parse. The stored record is retired, so a save
			// that names no provider now reaches the passthrough branch instead of falling to a
			// discriminated variant it cannot recognise and stripping the record down to its id.
			await providerSettingsManager.saveConfig("default", {
				modeApiConfigs: { plan: "default" },
			} as unknown as ProviderSettings)

			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			const storedProfiles = JSON.parse(serializedProfiles)
			// The payload names a field the profile schema does not know either (modeApiConfigs), which is
			// the observable difference between passthrough and a discriminated variant: the parse keeps
			// it only because the judgement landed on the stored record retired provider.
			expect(storedProfiles.apiConfigs.default.apiProvider).toBe("groq")
			expect(storedProfiles.apiConfigs.default.apiKey).toBe("legacy-retired-key")
			expect(storedProfiles.apiConfigs.default.modeApiConfigs).toEqual({ plan: "default" })

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				apiKey: "legacy-retired-key",
			})
		})

		it("keeps an explicitly empty secret as empty so the user can clear it", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "stored-key",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterBaseUrl: "https://openrouter.ai/api/v1",
				openRouterModelId: "openai/gpt-4.1",
				openRouterApiKey: "",
			})

			// Read the store the save actually wrote: the get mock is fixed, so re-seed it with what was
			// stored before asking the manager for the profile back.
			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			// Clearing the field in SettingsView sends an empty string - inputEventTransform hands the input
			// value through unchanged - so an empty string must clear rather than be refilled.
			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBe("")

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				openRouterApiKey: "",
			})
		})

		it("treats an explicitly undefined secret as a clear", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "stored-key",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterBaseUrl: "https://openrouter.ai/api/v1",
				openRouterModelId: "openai/gpt-4.1",
				openRouterApiKey: undefined,
			})

			// Read the store the save actually wrote: the get mock is fixed, so re-seed it with what was
			// stored before asking the manager for the profile back.
			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			// A key present with an explicit undefined is a mention too, so it clears; only a key the caller
			// never named is left as stored.
			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBeUndefined()

			const profile = await providerSettingsManager.getProfile({ name: "default" })
			expect(profile.openRouterApiKey).toBeUndefined()
		})

		it("re-attaches only the secrets a save never named, not other stored fields", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "stored-key",
							openRouterBaseUrl: "https://stored.example/v1",
							openRouterModelId: "openai/gpt-4.1",
							openRouterSpecificProvider: providerIdentifiers.anthropic,
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterBaseUrl: "https://openrouter.ai/api/v1",
				openRouterModelId: "openai/gpt-4.1",
			})

			// Read the store the save actually wrote: the get mock is fixed, so re-seed it with what was
			// stored before asking the manager for the profile back.
			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			// The rescue is scoped twice: only secret keys, and only ones the incoming record does not name.
			// A stored non-secret field that the save never mentions is still dropped, and a field the save
			// does mention keeps the incoming value instead of the stored one.
			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBe("stored-key")
			expect(storedProfiles.apiConfigs.default.openRouterBaseUrl).toBe("https://openrouter.ai/api/v1")
			expect(storedProfiles.apiConfigs.default.openRouterSpecificProvider).toBeUndefined()

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				openRouterApiKey: "stored-key",
				openRouterBaseUrl: "https://openrouter.ai/api/v1",
			})
		})

		it("drops a stored secret from the provider the record switched away from", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "stored-key",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "new-anthropic-key",
				apiModelId: "claude-sonnet-4",
			})

			// Read the store the save actually wrote: the get mock is fixed, so re-seed it with what was
			// stored before asking the manager for the profile back.
			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			// The rescued key belongs to the provider the record had before this save, so the provider filter
			// has to run after the rescue rather than before it. Keeping it means the switched profile
			// carries a credential the new provider never reads, and SettingsView renders a key for a provider
			// the record is no longer on.
			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBeUndefined()
			expect(storedProfiles.apiConfigs.default.apiKey).toBe("new-anthropic-key")

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "new-anthropic-key",
			})
		})

		it("drops a stored secret when a save asks for the exact record it was given", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "added-by-the-failed-save",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			// The record a compensation hands back is the one the mutation captured before it started.
			// Writing it as the whole record is what makes the rollback undo a secret the failed save
			// re-attached, instead of preserving that credential on the way back.
			await providerSettingsManager.saveConfig(
				"default",
				{
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4.1",
				},
				{ replaceSecrets: true },
			)

			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)

			const storedProfiles = JSON.parse(serializedProfiles)
			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBeUndefined()
			expect(storedProfiles.apiConfigs.default.openRouterModelId).toBe("openai/gpt-4.1")

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				openRouterModelId: "openai/gpt-4.1",
			})
		})

		// The partial provider-settings write API.setConfiguration makes for a payload that names
		// provider settings and no profile (row 4795553796): the caller changes what it names and
		// leaves the rest of the record alone, so the save keeps the fields it never named.
		it("keeps the fields a partial save never named when the caller says the payload is partial", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.anthropic,
							id: "default-id",
							apiModelId: "claude-sonnet-4",
							apiKey: "stored-key",
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig("default", { apiKey: "new-key" }, { preserveOmittedFields: true })

			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)
			const storedProfiles = JSON.parse(serializedProfiles)

			// The field the payload named is the payload value, the fields it never named are the
			// record's, and the id stays the stored record's.
			expect(storedProfiles.apiConfigs.default.apiKey).toBe("new-key")
			expect(storedProfiles.apiConfigs.default.apiModelId).toBe("claude-sonnet-4")
			expect(storedProfiles.apiConfigs.default.apiProvider).toBe(providerIdentifiers.anthropic)
			expect(storedProfiles.apiConfigs.default.id).toBe("default-id")

			await expect(providerSettingsManager.getProfile({ name: "default" })).resolves.toMatchObject({
				apiKey: "new-key",
				apiModelId: "claude-sonnet-4",
			})
		})

		// A partial save is partial about what it changes, not about what it overrides: a field the
		// payload names takes the payload value, and the kept fields sit underneath it.
		it("takes the payload value for a field a partial save names and keeps the rest", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.anthropic,
							id: "default-id",
							apiModelId: "claude-sonnet-4",
							apiKey: "stored-key",
							modelMaxTokens: 4096,
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig(
				"default",
				{ apiProvider: providerIdentifiers.anthropic, apiModelId: "claude-opus-4-1", modelMaxTokens: 8192 },
				{ preserveOmittedFields: true },
			)

			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)
			const storedProfiles = JSON.parse(serializedProfiles)

			expect(storedProfiles.apiConfigs.default.apiModelId).toBe("claude-opus-4-1")
			expect(storedProfiles.apiConfigs.default.modelMaxTokens).toBe(8192)
			expect(storedProfiles.apiConfigs.default.apiKey).toBe("stored-key")
			expect(storedProfiles.apiConfigs.default.id).toBe("default-id")
		})

		// A compensation path hands back the exact record it captured, so it keeps nothing: asking
		// for both at once must not let the partial-write contract resurrect a field the rollback
		// is meant to drop.
		it("keeps no field when a save asks for the exact record it was given", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							apiProvider: providerIdentifiers.openrouter,
							id: "default-id",
							openRouterApiKey: "added-by-the-failed-save",
							openRouterBaseUrl: "https://stored.example/v1",
							openRouterModelId: "openai/gpt-4.1",
						},
					},
					modeApiConfigs: {},
				}),
			)

			await providerSettingsManager.saveConfig(
				"default",
				{
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4.1",
				},
				{ replaceSecrets: true, preserveOmittedFields: true },
			)

			const serializedProfiles: string = mockSecrets.store.mock.calls.at(-1)![1]
			mockSecrets.get.mockResolvedValue(serializedProfiles)
			const storedProfiles = JSON.parse(serializedProfiles)

			expect(storedProfiles.apiConfigs.default.openRouterApiKey).toBeUndefined()
			expect(storedProfiles.apiConfigs.default.openRouterBaseUrl).toBeUndefined()
			expect(storedProfiles.apiConfigs.default.openRouterModelId).toBe("openai/gpt-4.1")
		})
	})

	describe("DeleteConfig", () => {
		it("should delete existing config", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: {
						id: "default",
					},
					test: {
						apiProvider: providerIdentifiers.anthropic,
						id: "test-id",
					},
				},
				migrations: {
					rateLimitSecondsMigrated: false,
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			await providerSettingsManager.deleteConfig("test")

			// Get the stored config to check the ID
			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.currentApiConfigName).toBe("default")
			expect(Object.keys(storedConfig.apiConfigs)).toEqual(["default"])
			expect(storedConfig.apiConfigs.default.id).toBeTruthy()
		})

		it("should throw error when trying to delete non-existent config", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { default: {} },
				}),
			)

			// The typed not-found signal is the contract callers branch on: a profile
			// name containing "not found" must not be matchable via message text.
			await expect(providerSettingsManager.deleteConfig("nonexistent")).rejects.toBeInstanceOf(
				ProviderSettingsNotFoundError,
			)
			await expect(providerSettingsManager.deleteConfig("nonexistent")).rejects.toThrow(
				"Config 'nonexistent' not found",
			)
		})

		it("should throw error when trying to delete last remaining config", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: {
						default: {
							id: "default",
						},
					},
				}),
			)

			await expect(providerSettingsManager.deleteConfig("default")).rejects.toThrow(
				"Failed to delete config: Error: Cannot delete the last remaining configuration",
			)
		})
	})

	describe("LoadConfig", () => {
		it("should load config and update current config name", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					test: {
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "test-key",
						id: "test-id",
					},
				},
				migrations: {
					rateLimitSecondsMigrated: false,
				},
			}

			mockGlobalState.get.mockResolvedValue(42)
			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const { name, ...providerSettings } = await providerSettingsManager.activateProfile({ name: "test" })

			expect(name).toBe("test")
			expect(providerSettings).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
				id: "test-id",
			})

			// Get the stored config to check the structure.
			const calls = mockSecrets.store.mock.calls
			const storedConfig = JSON.parse(calls[calls.length - 1][1])
			expect(storedConfig.currentApiConfigName).toBe("test")

			expect(storedConfig.apiConfigs.test).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
				id: "test-id",
			})
		})

		it("should throw error when config does not exist", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { default: { config: {}, id: "default" } },
				}),
			)

			await expect(providerSettingsManager.activateProfile({ name: "nonexistent" })).rejects.toThrow(
				"Config with name 'nonexistent' not found",
			)
		})

		it("should throw error if secrets storage fails", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { test: { apiProvider: providerIdentifiers.anthropic, id: "test-id" } },
					migrations: {
						rateLimitSecondsMigrated: true,
						openAiHeadersMigrated: true,
					},
				}),
			)
			mockSecrets.store.mockRejectedValue(new Error("Storage failed"))

			await expect(providerSettingsManager.activateProfile({ name: "test" })).rejects.toThrow(
				"Failed to activate profile: Failed to write provider profiles to secrets: Error: Storage failed",
			)
		})

		it("should sanitize unknown providers by resetting apiProvider to undefined", async () => {
			// This tests the fix for the infinite loop issue when a provider is removed
			const configWithUnknownProvider = {
				currentApiConfigName: "valid",
				apiConfigs: {
					valid: {
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "valid-key",
						apiModelId: "claude-3-opus-20240229",
						id: "valid-id",
					},
					unknownProvider: {
						// Provider value that is neither active nor retired.
						id: "removed-id",
						apiProvider: "invalid-removed-provider",
						apiKey: "some-key",
						apiModelId: "some-model",
					},
				},
				migrations: {
					rateLimitSecondsMigrated: true,
					openAiHeadersMigrated: true,
					consecutiveMistakeLimitMigrated: true,
					todoListEnabledMigrated: true,
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(configWithUnknownProvider))

			await providerSettingsManager.initialize()

			const storeCalls = mockSecrets.store.mock.calls
			expect(storeCalls.length).toBeGreaterThan(0)
			const finalStoredConfigJson = storeCalls[storeCalls.length - 1][1]

			const storedConfig = JSON.parse(finalStoredConfigJson)
			// The valid provider should be untouched
			expect(storedConfig.apiConfigs.valid).toBeDefined()
			expect(storedConfig.apiConfigs.valid.apiProvider).toBe("anthropic")

			// The config with the unknown provider should have its apiProvider reset to undefined
			// but still be present (not filtered out entirely)
			expect(storedConfig.apiConfigs.unknownProvider).toBeDefined()
			expect(storedConfig.apiConfigs.unknownProvider.apiProvider).toBeUndefined()
			expect(storedConfig.apiConfigs.unknownProvider.id).toBe("removed-id")
		})

		it.each([retiredProviderIdentifiers.groq, retiredProviderIdentifiers.geminiCli])(
			"preserves retired provider %s and its legacy fields during initialize",
			async (apiProvider) => {
				const configWithRetiredProvider = {
					currentApiConfigName: "retiredProvider",
					apiConfigs: {
						retiredProvider: {
							id: "retired-id",
							apiProvider,
							apiKey: "legacy-key",
							apiModelId: "legacy-model",
							openAiBaseUrl: "https://legacy.example/v1",
							modelMaxTokens: 1024,
							// Legacy provider-specific field no longer in schema
							groqApiKey: "legacy-groq-key",
							geminiCliOAuthPath: "/legacy/oauth_creds.json",
							geminiCliProjectId: "legacy-project",
						},
					},
					migrations: {
						rateLimitSecondsMigrated: false,
						openAiHeadersMigrated: true,
						consecutiveMistakeLimitMigrated: true,
						todoListEnabledMigrated: true,
						claudeCodeLegacySettingsMigrated: true,
					},
				}

				mockGlobalState.get.mockResolvedValue(0)
				mockSecrets.get.mockResolvedValue(JSON.stringify(configWithRetiredProvider))

				await providerSettingsManager.initialize()

				const storeCalls = mockSecrets.store.mock.calls
				expect(storeCalls.length).toBeGreaterThan(0)
				const finalStoredConfigJson = storeCalls[storeCalls.length - 1][1]
				const storedConfig = JSON.parse(finalStoredConfigJson)

				expect(storedConfig.apiConfigs.retiredProvider).toBeDefined()
				expect(storedConfig.apiConfigs.retiredProvider.apiProvider).toBe(apiProvider)
				expect(storedConfig.apiConfigs.retiredProvider.apiKey).toBe("legacy-key")
				expect(storedConfig.apiConfigs.retiredProvider.apiModelId).toBe("legacy-model")
				expect(storedConfig.apiConfigs.retiredProvider.openAiBaseUrl).toBe("https://legacy.example/v1")
				expect(storedConfig.apiConfigs.retiredProvider.modelMaxTokens).toBe(1024)
				// Verify legacy provider-specific field is preserved via passthrough
				expect(storedConfig.apiConfigs.retiredProvider.groqApiKey).toBe("legacy-groq-key")
				expect(storedConfig.apiConfigs.retiredProvider.geminiCliOAuthPath).toBe("/legacy/oauth_creds.json")
				expect(storedConfig.apiConfigs.retiredProvider.geminiCliProjectId).toBe("legacy-project")
			},
		)

		it("should sanitize invalid providers and remove non-object profiles during load", async () => {
			const invalidConfig = {
				currentApiConfigName: "valid",
				apiConfigs: {
					valid: {
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "valid-key",
						apiModelId: "claude-3-opus-20240229",
						rateLimitSeconds: 0,
					},
					invalidProvider: {
						// Invalid API provider - should be sanitized (kept but apiProvider reset to undefined)
						id: "x.ai",
						apiProvider: "x.ai",
					},
					// Incorrect type - should be completely removed
					anotherInvalid: "not an object",
				},
				migrations: {
					rateLimitSecondsMigrated: true,
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(invalidConfig))

			await providerSettingsManager.initialize()

			const storeCalls = mockSecrets.store.mock.calls
			expect(storeCalls.length).toBeGreaterThan(0) // Ensure store was called at least once.
			const finalStoredConfigJson = storeCalls[storeCalls.length - 1][1]

			const storedConfig = JSON.parse(finalStoredConfigJson)
			// Valid config should be untouched
			expect(storedConfig.apiConfigs.valid).toBeDefined()
			expect(storedConfig.apiConfigs.valid.apiProvider).toBe("anthropic")

			// Invalid provider config should be sanitized - kept but apiProvider reset to undefined
			expect(storedConfig.apiConfigs.invalidProvider).toBeDefined()
			expect(storedConfig.apiConfigs.invalidProvider.apiProvider).toBeUndefined()
			expect(storedConfig.apiConfigs.invalidProvider.id).toBe("x.ai")

			// Non-object config should be completely removed
			expect(storedConfig.apiConfigs.anotherInvalid).toBeUndefined()

			expect(Object.keys(storedConfig.apiConfigs)).toEqual(["valid", "invalidProvider"])
			expect(storedConfig.currentApiConfigName).toBe("valid")
		})
	})

	describe("Export", () => {
		it("releases every temporary API handler it builds to read model info", async () => {
			builtHandlers.length = 0
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "copilot",
					apiConfigs: {
						copilot: { id: "copilot-id", apiProvider: providerIdentifiers.githubCopilot },
						glm: { id: "glm-id", apiProvider: providerIdentifiers.zai, apiModelId: "glm-5.1" },
					},
				} satisfies ProviderProfiles),
			)

			await providerSettingsManager.export()

			expect(builtHandlers.map((handler) => handler.apiProvider).sort()).toEqual(
				[providerIdentifiers.githubCopilot, providerIdentifiers.zai].sort(),
			)
			for (const handler of builtHandlers) {
				expect(handler.dispose).toHaveBeenCalledOnce()
			}
		})

		it("still exports, and still releases the handler, when reading model info fails", async () => {
			builtHandlers.length = 0
			builtHandlers.failGetModel = true
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
			try {
				mockSecrets.get.mockResolvedValue(
					JSON.stringify({
						currentApiConfigName: "copilot",
						apiConfigs: {
							copilot: {
								id: "copilot-id",
								apiProvider: providerIdentifiers.githubCopilot,
								modelMaxTokens: 1,
							},
						},
					} satisfies ProviderProfiles),
				)

				const exported = await providerSettingsManager.export()

				// Filtering is skipped rather than guessing, and the handler is still released.
				expect(exported.apiConfigs.copilot.modelMaxTokens).toBe(1)
				expect(builtHandlers).toHaveLength(1)
				expect(builtHandlers[0].dispose).toHaveBeenCalledOnce()
			} finally {
				builtHandlers.failGetModel = false
				warnSpy.mockRestore()
			}
		})

		it("should preserve retired provider profiles with full fields", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "retired",
				apiConfigs: {
					retired: {
						id: "retired-id",
						apiProvider: retiredProviderIdentifiers.groq,
						apiKey: "legacy-key",
						apiModelId: "legacy-model",
						openAiBaseUrl: "https://legacy.example/v1",
						modelMaxTokens: 4096,
						modelMaxThinkingTokens: 2048,
					},
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const exported = await providerSettingsManager.export()

			expect(exported.apiConfigs.retired.apiProvider).toBe("groq")
			expect(exported.apiConfigs.retired.apiKey).toBe("legacy-key")
			expect(exported.apiConfigs.retired.apiModelId).toBe("legacy-model")
			expect(exported.apiConfigs.retired.openAiBaseUrl).toBe("https://legacy.example/v1")
			expect(exported.apiConfigs.retired.modelMaxTokens).toBe(4096)
			expect(exported.apiConfigs.retired.modelMaxThinkingTokens).toBe(2048)
		})

		it("should preserve modelMaxTokens for models that support a configurable max output (e.g. GLM)", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "glm",
				apiConfigs: {
					glm: {
						id: "glm-id",
						apiProvider: providerIdentifiers.zai,
						apiModelId: "glm-5.1",
						modelMaxTokens: 8192,
						modelMaxThinkingTokens: 2048,
					},
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const exported = await providerSettingsManager.export()

			// GLM exposes a configurable max output (supportsMaxTokens) but no reasoning budget,
			// so modelMaxTokens must survive the export while modelMaxThinkingTokens is dropped.
			expect(exported.apiConfigs.glm.modelMaxTokens).toBe(8192)
			expect(exported.apiConfigs.glm.modelMaxThinkingTokens).toBeUndefined()
		})

		it("should strip both token fields for models that support neither reasoning budgets nor a configurable max", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "anthropic",
				apiConfigs: {
					anthropic: {
						id: "anthropic-id",
						apiProvider: providerIdentifiers.anthropic,
						apiModelId: "claude-3-5-haiku-20241022",
						modelMaxTokens: 8192,
						modelMaxThinkingTokens: 2048,
					},
				},
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const exported = await providerSettingsManager.export()

			expect(exported.apiConfigs.anthropic.modelMaxTokens).toBeUndefined()
			expect(exported.apiConfigs.anthropic.modelMaxThinkingTokens).toBeUndefined()
		})
	})

	describe("ResetAllConfigs", () => {
		it("should delete all stored configs", async () => {
			// Setup initial config
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "test",
					apiConfigs: { test: { apiProvider: providerIdentifiers.anthropic, id: "test-id" } },
				}),
			)

			await providerSettingsManager.resetAllConfigs()

			// Should have called delete with the correct config key
			expect(mockSecrets.delete).toHaveBeenCalledWith("roo_cline_config_api_config")
		})
	})

	describe("GetModeConfigIds", () => {
		const profilesWithModes = (modeApiConfigs?: Record<string, string>) =>
			JSON.stringify({
				currentApiConfigName: "default",
				apiConfigs: { default: { id: "default" } },
				modeApiConfigs,
				migrations: { rateLimitSecondsMigrated: true },
			})

		it("returns a copy of the stored mode map", async () => {
			mockSecrets.get.mockResolvedValue(profilesWithModes({ code: "code-id", architect: "architect-id" }))

			const ids = await providerSettingsManager.getModeConfigIds()
			ids.code = "changed"

			expect(ids).toEqual({ code: "changed", architect: "architect-id" })
			await expect(providerSettingsManager.getModeConfigIds()).resolves.toEqual({
				code: "code-id",
				architect: "architect-id",
			})
		})

		it("returns an empty map when none is stored", async () => {
			mockSecrets.get.mockResolvedValue(profilesWithModes(undefined))

			await expect(providerSettingsManager.getModeConfigIds()).resolves.toEqual({})
		})

		it("should throw error if secrets storage fails", async () => {
			mockSecrets.get.mockRejectedValue(new Error("Storage failed"))

			await expect(providerSettingsManager.getModeConfigIds()).rejects.toThrow("Failed to get mode configs")
		})
	})

	describe("HasConfig", () => {
		it("should return true for existing config", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default" },
					test: { apiProvider: providerIdentifiers.anthropic, id: "test-id" },
				},
				migrations: { rateLimitSecondsMigrated: false },
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const hasConfig = await providerSettingsManager.hasConfig("test")
			expect(hasConfig).toBe(true)
		})

		it("should return false for non-existent config", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({ currentApiConfigName: "default", apiConfigs: { default: {} } }),
			)

			const hasConfig = await providerSettingsManager.hasConfig("nonexistent")
			expect(hasConfig).toBe(false)
		})

		it("should throw error if secrets storage fails", async () => {
			mockSecrets.get.mockRejectedValue(new Error("Storage failed"))

			await expect(providerSettingsManager.hasConfig("test")).rejects.toThrow(
				"Failed to check config existence: Error: Failed to read provider profiles from secrets: Error: Storage failed",
			)
		})
	})

	describe("GetCurrentProfileName", () => {
		// The stored shape every row below reads back: one selectable profile plus the default, with
		// every migration flag set so initialize() writes nothing.
		const profilesSelecting = (currentApiConfigName: string): ProviderProfiles => ({
			currentApiConfigName,
			apiConfigs: {
				default: { id: "default" },
				chosen: { apiProvider: providerIdentifiers.anthropic, id: "chosen-id" },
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
		})

		// The text the method produces for a secrets failure: its own prefix over the load wrap over
		// the host error. Asserted as a whole so dropping the wrap - or replacing it with a rethrow -
		// is a failing assertion rather than a message change.
		const wrappedStorageFailure =
			"Failed to read the active profile: Failed to read provider profiles from secrets: Error: Storage failed"

		/**
		 * Drains the manager startup chain, parks this manager next secrets read, and queues a
		 * same-manager write behind it. The per-instance lock the method takes is what keeps that write
		 * out of storage while the selection read is inside its critical section: without the lock the
		 * queued write runs its own read and write while the selection read is still parked, so the
		 * counts below depend on the lock. They are returned rather than asserted here so each test
		 * names the assertion that goes red.
		 */
		async function startReadWithWriteQueuedBehindIt(storedProfiles: string | undefined) {
			await providerSettingsManager.initialize()
			const readsBefore = mockSecrets.get.mock.calls.length
			const storesBefore = mockSecrets.store.mock.calls.length
			let settleParkedRead: (settlement: { value?: string; error?: Error }) => void = () => {}
			const parkedRead = new Promise<string | undefined>((resolve, reject) => {
				settleParkedRead = (settlement) =>
					settlement.error ? reject(settlement.error) : resolve(settlement.value)
			})
			mockSecrets.get.mockImplementationOnce(() => parkedRead)
			const selection = providerSettingsManager.getCurrentProfileName()
			const queuedWrite = providerSettingsManager.saveConfig("chosen", {
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "written-after-the-selection-read",
				id: "chosen-id",
			})
			await new Promise((resolve) => setTimeout(resolve, 0))
			return {
				selection,
				queuedWrite,
				release: () => settleParkedRead({ value: storedProfiles }),
				fail: () => settleParkedRead({ error: new Error("Storage failed") }),
				readCallsWhileParked: mockSecrets.get.mock.calls.length - readsBefore,
				storeCallsWhileParked: mockSecrets.store.mock.calls.length - storesBefore,
			}
		}

		it("returns the selection the stored profiles carry, after the write queued behind its lock", async () => {
			const storedProfiles = JSON.stringify(profilesSelecting("chosen"))
			mockSecrets.get.mockResolvedValue(storedProfiles)

			await providerSettingsManager.initialize()
			await providerSettingsManager.activateProfile({ name: "chosen" })
			const persistedCalls = mockSecrets.store.mock.calls
			const activated = JSON.parse(persistedCalls[persistedCalls.length - 1][1] as string)
			expect(activated.currentApiConfigName).toBe("chosen")

			const read = await startReadWithWriteQueuedBehindIt(storedProfiles)
			// Lock: the queued write has not reached its own secrets read, let alone storage.
			expect(read.readCallsWhileParked).toBe(1)
			expect(read.storeCallsWhileParked).toBe(0)

			read.release()
			// Field read: the selection the stored profiles carry - not the record the queued write
			// stored after it, and not nothing.
			await expect(read.selection).resolves.toBe("chosen")
			await expect(read.queuedWrite).resolves.toBe("chosen-id")

			// Error wrap: the same read through the same lock, failed at the secrets boundary.
			mockSecrets.get.mockRejectedValueOnce(new Error("Storage failed"))
			await expect(providerSettingsManager.getCurrentProfileName()).rejects.toThrow(wrappedStorageFailure)
		})

		it("answers with its own default selection when nothing is stored", async () => {
			// Nothing stored: the fresh-install default selection is what a consumer reads back. There is
			// no stored shape in which this method answers with nothing - providerProfilesSchema requires
			// the selection field, so a blob that omits it is the wrapped parse failure asserted below -
			// so the unset case reports a default, not an undefined.
			const read = await startReadWithWriteQueuedBehindIt(undefined)
			expect(read.readCallsWhileParked).toBe(1)
			expect(read.storeCallsWhileParked).toBe(0)

			read.release()
			await expect(read.selection).resolves.toBe("default")
			await expect(read.queuedWrite).resolves.toBe("chosen-id")

			const { currentApiConfigName: _omitted, ...blobWithoutSelection } = profilesSelecting("chosen")
			mockSecrets.get.mockResolvedValue(JSON.stringify(blobWithoutSelection))
			await expect(providerSettingsManager.getCurrentProfileName()).rejects.toThrow(
				"Failed to read the active profile:",
			)
		})

		it("rejects with its own wrapped message when the secrets read fails, and stays usable", async () => {
			const storedProfiles = JSON.stringify(profilesSelecting("chosen"))
			mockSecrets.get.mockResolvedValue(storedProfiles)

			const read = await startReadWithWriteQueuedBehindIt(storedProfiles)
			expect(read.readCallsWhileParked).toBe(1)
			expect(read.storeCallsWhileParked).toBe(0)

			read.fail()
			await expect(read.selection).rejects.toThrow(wrappedStorageFailure)
			await expect(read.queuedWrite).resolves.toBe("chosen-id")

			// A rejected critical section does not strand the lock: the next read through it still
			// answers with the stored selection.
			await expect(providerSettingsManager.getCurrentProfileName()).resolves.toBe("chosen")
		})
	})
	describe("syncCloudProfiles", () => {
		it("should add new cloud profiles without secret keys", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
				},
				cloudProfileIds: [],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"cloud-profile": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "secret-key", // This should be removed
					apiModelId: "claude-3-opus-20240229",
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["cloud-profile"]).toEqual({
				id: "cloud-id-1",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-3-opus-20240229",
				// apiKey should be removed
			})
			expect(storedConfig.cloudProfileIds).toEqual(["cloud-id-1"])
		})

		it("should update existing cloud profiles by ID, preserving secret keys", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
					"existing-cloud": {
						id: "cloud-id-1",
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "existing-secret",
						apiModelId: "claude-3-haiku-20240307",
					},
				},
				cloudProfileIds: ["cloud-id-1"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"updated-name": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-secret", // Should be ignored
					apiModelId: "claude-3-opus-20240229",
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["updated-name"]).toEqual({
				id: "cloud-id-1",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "existing-secret", // Preserved
				apiModelId: "claude-3-opus-20240229", // Updated
			})
			expect(storedConfig.apiConfigs["existing-cloud"]).toBeUndefined()
			expect(storedConfig.cloudProfileIds).toEqual(["cloud-id-1"])
		})

		it("should delete cloud profiles not in the new cloud profiles", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
					"cloud-profile-1": { id: "cloud-id-1", apiProvider: providerIdentifiers.anthropic },
					"cloud-profile-2": { id: "cloud-id-2", apiProvider: providerIdentifiers.openai },
				},
				cloudProfileIds: ["cloud-id-1", "cloud-id-2"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"cloud-profile-1": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
				},
				// cloud-profile-2 is missing, should be deleted
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["cloud-profile-1"]).toBeDefined()
			expect(storedConfig.apiConfigs["cloud-profile-2"]).toBeUndefined()
			expect(storedConfig.cloudProfileIds).toEqual(["cloud-id-1"])
		})

		it("should rename existing non-cloud profile when cloud profile has same name", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
					"conflict-name": { id: "local-id", apiProvider: providerIdentifiers.openai },
				},
				cloudProfileIds: [],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"conflict-name": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["conflict-name"]).toEqual({
				id: "cloud-id-1",
				apiProvider: providerIdentifiers.anthropic,
			})
			expect(storedConfig.apiConfigs["conflict-name_local"]).toEqual({
				id: "local-id",
				apiProvider: providerIdentifiers.openai,
			})
			expect(storedConfig.cloudProfileIds).toEqual(["cloud-id-1"])
		})

		it("should handle multiple naming conflicts with incremental suffixes", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
					"conflict-name": { id: "local-id-1", apiProvider: providerIdentifiers.openai },
					"conflict-name_local": { id: "local-id-2", apiProvider: providerIdentifiers.vertex },
				},
				cloudProfileIds: [],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"conflict-name": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["conflict-name"]).toEqual({
				id: "cloud-id-1",
				apiProvider: providerIdentifiers.anthropic,
			})
			expect(storedConfig.apiConfigs["conflict-name_1"]).toEqual({
				id: "local-id-1",
				apiProvider: providerIdentifiers.openai,
			})
			expect(storedConfig.apiConfigs["conflict-name_local"]).toEqual({
				id: "local-id-2",
				apiProvider: providerIdentifiers.vertex,
			})
		})

		it("should handle empty cloud profiles by deleting all cloud-managed profiles", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
					"cloud-profile-1": { id: "cloud-id-1", apiProvider: providerIdentifiers.anthropic },
					"cloud-profile-2": { id: "cloud-id-2", apiProvider: providerIdentifiers.openai },
				},
				cloudProfileIds: ["cloud-id-1", "cloud-id-2"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["cloud-profile-1"]).toBeUndefined()
			expect(storedConfig.apiConfigs["cloud-profile-2"]).toBeUndefined()
			expect(storedConfig.apiConfigs["default"]).toBeDefined()
			expect(storedConfig.cloudProfileIds).toEqual([])
		})

		it("should skip cloud profiles without IDs", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
				},
				cloudProfileIds: [],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"valid-profile": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
				},
				"invalid-profile": {
					// Missing id
					apiProvider: providerIdentifiers.openai,
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["valid-profile"]).toBeDefined()
			expect(storedConfig.apiConfigs["invalid-profile"]).toBeUndefined()
			expect(storedConfig.cloudProfileIds).toEqual(["cloud-id-1"])
		})

		it("should handle complex sync scenario with multiple operations", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "default",
				apiConfigs: {
					default: { id: "default-id" },
					"keep-cloud": { id: "cloud-id-1", apiProvider: providerIdentifiers.anthropic, apiKey: "secret1" },
					"delete-cloud": { id: "cloud-id-2", apiProvider: providerIdentifiers.openai },
					"rename-me": { id: "local-id", apiProvider: providerIdentifiers.vertex },
				},
				cloudProfileIds: ["cloud-id-1", "cloud-id-2"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"updated-keep": {
					id: "cloud-id-1",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-secret", // Should be ignored
					apiModelId: "claude-3-opus-20240229",
				},
				"rename-me": {
					id: "cloud-id-3",
					apiProvider: providerIdentifiers.openai,
				},
				// delete-cloud is missing (should be deleted)
				// new profile
				"new-cloud": {
					id: "cloud-id-4",
					apiProvider: providerIdentifiers.vertex,
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles)

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("")

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])

			// Check deletions
			expect(storedConfig.apiConfigs["delete-cloud"]).toBeUndefined()
			expect(storedConfig.apiConfigs["keep-cloud"]).toBeUndefined()

			// Check updates
			expect(storedConfig.apiConfigs["updated-keep"]).toEqual({
				id: "cloud-id-1",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "secret1", // preserved
				apiModelId: "claude-3-opus-20240229",
			})

			// Check renames
			expect(storedConfig.apiConfigs["rename-me_local"]).toEqual({
				id: "local-id",
				apiProvider: providerIdentifiers.vertex,
			})
			expect(storedConfig.apiConfigs["rename-me"]).toEqual({
				id: "cloud-id-3",
				apiProvider: providerIdentifiers.openai,
			})

			// Check new additions
			expect(storedConfig.apiConfigs["new-cloud"]).toEqual({
				id: "cloud-id-4",
				apiProvider: providerIdentifiers.vertex,
			})

			expect(storedConfig.cloudProfileIds).toEqual(["cloud-id-1", "cloud-id-3", "cloud-id-4"])
		})

		it("should throw error if secrets storage fails", async () => {
			mockSecrets.get.mockResolvedValue(
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { default: { id: "default-id" } },
					cloudProfileIds: [],
				}),
			)
			mockSecrets.store.mockRejectedValue(new Error("Storage failed"))

			await expect(providerSettingsManager.syncCloudProfiles({})).rejects.toThrow(
				"Failed to sync cloud profiles: Error: Failed to write provider profiles to secrets: Error: Storage failed",
			)
		})

		it("should track active profile changes when active profile is updated", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "active-profile",
				apiConfigs: {
					"active-profile": {
						id: "active-id",
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "old-key",
					},
				},
				cloudProfileIds: ["active-id"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"active-profile": {
					id: "active-id",
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-3-opus-20240229", // Updated setting
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles, "active-profile")

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(true)
			expect(result.activeProfileId).toBe("active-id")
		})

		it("should track active profile changes when active profile is deleted", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "active-profile",
				apiConfigs: {
					"active-profile": { id: "active-id", apiProvider: providerIdentifiers.anthropic },
					"backup-profile": { id: "backup-id", apiProvider: providerIdentifiers.openai },
				},
				cloudProfileIds: ["active-id"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {} // Active profile deleted

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles, "active-profile")

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(true)
			expect(result.activeProfileId).toBe("backup-id") // Should switch to first available
		})

		it("should create default profile when all profiles are deleted", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "only-profile",
				apiConfigs: {
					"only-profile": { id: "only-id", apiProvider: providerIdentifiers.anthropic },
				},
				cloudProfileIds: ["only-id"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {} // All profiles deleted

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles, "only-profile")

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(true)
			expect(result.activeProfileId).toBeTruthy() // Should have new default profile ID

			const storedConfig = JSON.parse(mockSecrets.store.mock.calls[0][1])
			expect(storedConfig.apiConfigs["default"]).toBeDefined()
			expect(storedConfig.apiConfigs["default"].id).toBe(result.activeProfileId)
		})

		it("should not mark active profile as changed when it's not affected", async () => {
			const existingConfig: ProviderProfiles = {
				currentApiConfigName: "local-profile",
				apiConfigs: {
					"local-profile": { id: "local-id", apiProvider: providerIdentifiers.anthropic },
					"cloud-profile": { id: "cloud-id", apiProvider: providerIdentifiers.openai },
				},
				cloudProfileIds: ["cloud-id"],
			}

			mockSecrets.get.mockResolvedValue(JSON.stringify(existingConfig))

			const cloudProfiles = {
				"cloud-profile": {
					id: "cloud-id",
					apiProvider: providerIdentifiers.openai,
					apiModelId: "gpt-4", // Updated cloud profile
				},
			}

			const result = await providerSettingsManager.syncCloudProfiles(cloudProfiles, "local-profile")

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(false)
			expect(result.activeProfileId).toBe("local-id")
		})
	})
})
