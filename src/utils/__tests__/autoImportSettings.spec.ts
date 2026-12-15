// Mock dependencies
vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
	},
}))

vi.mock("fs/promises", () => ({
	__esModule: true,
	default: {
		readFile: vi.fn(),
	},
	readFile: vi.fn(),
}))

vi.mock("path", async (importOriginal) => {
	const actual = await importOriginal<typeof import("path")>()
	return {
		...actual,
		default: {
			...actual,
			join: vi.fn((...args: string[]) => args.join("/")),
			isAbsolute: vi.fn((p: string) => p.startsWith("/")),
			basename: vi.fn((p: string) => p.split("/").pop() || ""),
		},
		join: vi.fn((...args: string[]) => args.join("/")),
		isAbsolute: vi.fn((p: string) => p.startsWith("/")),
		basename: vi.fn((p: string) => p.split("/").pop() || ""),
	}
})

vi.mock("os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("os")>()
	return {
		...actual,
		default: {
			...actual,
			homedir: vi.fn(() => "/home/user"),
		},
		homedir: vi.fn(() => "/home/user"),
	}
})

vi.mock("../fs", () => ({
	fileExistsAtPath: vi.fn(),
}))

vi.mock("../../core/config/ProviderSettingsManager", async (importOriginal) => {
	const originalModule = await importOriginal<typeof import("../../core/config/ProviderSettingsManager")>()
	return {
		__esModule: true,
		// We need to mock the class constructor and its methods,
		// but keep other exports (like schemas) as their original values.
		...(originalModule || {}), // Spread original exports
		ProviderSettingsManager: vi.fn().mockImplementation(function () {
			return {
				// Mock the class
				export: vi.fn().mockResolvedValue({
					apiConfigs: {},
					modeApiConfigs: {},
					currentApiConfigName: "default",
				}),
				import: vi.fn().mockResolvedValue({ success: true }),
				listConfig: vi.fn().mockResolvedValue([]),
			}
		}),
	}
})
vi.mock("../../core/config/ContextProxy")
vi.mock("../../core/config/CustomModesManager")

import { autoImportSettings } from "../autoImportSettings"
import * as vscode from "vscode"
import fsPromises from "fs/promises"
import type { Mock } from "vitest"
import { fileExistsAtPath } from "../fs"
import { providerIdentifiers, retiredProviderIdentifiers } from "@roo-code/types/provider-identifiers"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"
import { ContextProxy } from "../../core/config/ContextProxy"
import { CustomModesManager } from "../../core/config/CustomModesManager"
import { makeWorkspaceConfiguration } from "../../test-utils/vscode"

function autoImportConfiguration(globalValue?: string, workspaceValue?: string): vscode.WorkspaceConfiguration {
	const config = makeWorkspaceConfiguration({ autoImportSettingsPath: workspaceValue ?? globalValue })
	vi.mocked(config.inspect).mockReturnValue({ key: "autoImportSettingsPath", globalValue, workspaceValue })
	return config
}

type MockedManager<T> = ReturnType<typeof vi.mocked<T>>

describe("autoImportSettings", () => {
	let mockProviderSettingsManager: MockedManager<ProviderSettingsManager>
	let mockContextProxy: MockedManager<ContextProxy>
	let mockCustomModesManager: MockedManager<CustomModesManager>
	let mockOutputChannel: vscode.OutputChannel

	beforeEach(() => {
		// Reset all mocks
		vi.clearAllMocks()

		// Double provides only appendLine, the sole OutputChannel member the SUT calls.
		mockOutputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel

		// Double provides export/import/listConfig, the members importSettingsFromPath calls.
		mockProviderSettingsManager = {
			export: vi.fn().mockResolvedValue({
				apiConfigs: {},
				modeApiConfigs: {},
				currentApiConfigName: "default",
			}),
			import: vi.fn().mockResolvedValue({ success: true }),
			listConfig: vi.fn().mockResolvedValue([]),
		} as unknown as MockedManager<ProviderSettingsManager>

		// Double provides the ContextProxy members importSettingsFromPath calls: the
		// state and provider settings writes, plus the command-list reads it snapshots
		// before writing. No prior list exists here, so those reads report undefined.
		mockContextProxy = {
			setValues: vi.fn().mockResolvedValue(undefined),
			setValue: vi.fn().mockResolvedValue(undefined),
			setProviderSettings: vi.fn().mockResolvedValue(undefined),
			getValue: vi.fn(() => undefined),
		} as unknown as MockedManager<ContextProxy>

		// Double provides only updateCustomMode, the CustomModesManager member auto-import calls.
		mockCustomModesManager = {
			updateCustomMode: vi.fn().mockResolvedValue(undefined),
		} as unknown as MockedManager<CustomModesManager>

		// Reset fs mock
		vi.mocked(fsPromises.readFile).mockReset()
		vi.mocked(fileExistsAtPath).mockReset()
		vi.mocked(vscode.workspace.getConfiguration).mockReset()
		vi.mocked(vscode.window.showInformationMessage).mockReset()
		vi.mocked(vscode.window.showWarningMessage).mockReset()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("should skip auto-import when no settings path is specified", async () => {
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(""))

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] No auto-import settings path specified, skipping auto-import",
		)
		expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
	})

	it("ignores an import path supplied only by the workspace", async () => {
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(
			autoImportConfiguration(undefined, "/workspace/settings.json"),
		)

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(fileExistsAtPath).not.toHaveBeenCalled()
		expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
	})

	it.each([
		["requestyBaseUrl", "requestyApiKey", "Requesty"],
		["ollamaBaseUrl", "ollamaApiKey", "Ollama"],
	] as const)("blocks a new %s origin when its API key is retained", async (endpoint, key, name) => {
		const settingsPath = "/home/user/import.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(
			autoImportConfiguration(settingsPath, "/workspace/settings.json"),
		)
		vi.mocked(fileExistsAtPath).mockResolvedValue(true)
		mockContextProxy.getValue.mockImplementation((setting) => (setting === key ? "stored-test-key" : undefined))

		const importedFile = (baseUrl: string) =>
			JSON.stringify({
				providerProfiles: {
					currentApiConfigName: "default",
					apiConfigs: { default: { apiProvider: providerIdentifiers.anthropic, [endpoint]: baseUrl } },
				},
			})
		vi.mocked(fsPromises.readFile).mockResolvedValueOnce(importedFile("https://other.example"))
		const options = {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		}
		await autoImportSettings(mockOutputChannel, options)

		expect(fsPromises.readFile).toHaveBeenCalledWith(settingsPath, "utf-8")
		expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
		expect(mockContextProxy.setProviderSettings).not.toHaveBeenCalled()
		expect(vscode.window.showWarningMessage).toHaveBeenCalled()
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			expect.stringContaining(`Change the ${name} endpoint and API key`),
		)

		const sameOriginUrl =
			name === "Requesty" ? "https://router.requesty.ai/custom" : "http://localhost:11434/custom"
		vi.mocked(fsPromises.readFile).mockResolvedValueOnce(importedFile(sameOriginUrl))
		await autoImportSettings(mockOutputChannel, options)

		expect(mockContextProxy.setProviderSettings).toHaveBeenCalledWith(
			expect.objectContaining({ [endpoint]: sameOriginUrl }),
		)
	})

	it("should skip auto-import when settings file does not exist", async () => {
		const settingsPath = "~/Documents/roo-config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		// Mock fileExistsAtPath to return false
		vi.mocked(fileExistsAtPath).mockResolvedValue(false)

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Checking for settings file at: /home/user/Documents/roo-config.json",
		)
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Settings file not found at /home/user/Documents/roo-config.json, skipping auto-import",
		)
		expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
	})

	it("should successfully import settings when file exists and is valid", async () => {
		const settingsPath = "/absolute/path/to/config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		// Mock fileExistsAtPath to return true
		vi.mocked(fileExistsAtPath).mockResolvedValue(true)

		// Mock fs.readFile to return valid config
		const mockSettings = {
			providerProfiles: {
				currentApiConfigName: "test-config",
				apiConfigs: {
					"test-config": {
						apiProvider: providerIdentifiers.anthropic,
						anthropicApiKey: "test-key",
					},
				},
			},
			globalSettings: {
				customInstructions: "Test instructions",
			},
		}

		;(fsPromises.readFile as Mock).mockResolvedValue(JSON.stringify(mockSettings))

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Checking for settings file at: /absolute/path/to/config.json",
		)
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Successfully imported settings from /absolute/path/to/config.json",
		)
		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("info.auto_import_success")
		expect(mockProviderSettingsManager.import).toHaveBeenCalled()
		expect(mockContextProxy.setValues).toHaveBeenCalled()
	})

	it("should log import warnings while still succeeding", async () => {
		const settingsPath = "/absolute/path/to/config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		vi.mocked(fileExistsAtPath).mockResolvedValue(true)

		const mockSettings = {
			providerProfiles: {
				currentApiConfigName: "test-config",
				apiConfigs: {
					"test-config": {
						apiProvider: providerIdentifiers.anthropic,
						anthropicApiKey: "test-key",
					},
				},
			},
			globalSettings: {
				imageGenerationProvider: retiredProviderIdentifiers.roo,
				customInstructions: "Test instructions",
			},
		}

		;(fsPromises.readFile as Mock).mockResolvedValue(JSON.stringify(mockSettings))

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Successfully imported settings from /absolute/path/to/config.json",
		)
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith("[AutoImport] Import completed with 1 warning.")
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			expect.stringContaining(
				'[AutoImport] Warning: Setting "globalSettings.imageGenerationProvider" used unsupported value "roo"',
			),
		)
		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("info.auto_import_success")
		expect(mockContextProxy.setValues).toHaveBeenCalledWith({
			imageGenerationProvider: undefined,
			customInstructions: "Test instructions",
		})
	})

	it("should handle invalid JSON gracefully", async () => {
		const settingsPath = "~/config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		// Mock fileExistsAtPath to return true
		vi.mocked(fileExistsAtPath).mockResolvedValue(true)

		// Mock fs.readFile to return invalid JSON
		;(fsPromises.readFile as Mock).mockResolvedValue("invalid json")

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			expect.stringContaining("[AutoImport] Failed to import settings:"),
		)
		expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
			expect.stringContaining("warnings.auto_import_failed"),
		)
		expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
	})

	it("should resolve home directory paths correctly", async () => {
		const settingsPath = "~/Documents/config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		// Mock fileExistsAtPath to return false (so we can check the resolved path)
		vi.mocked(fileExistsAtPath).mockResolvedValue(false)

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Checking for settings file at: /home/user/Documents/config.json",
		)
	})

	it("should handle relative paths by resolving them to home directory", async () => {
		const settingsPath = "Documents/config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		// Mock fileExistsAtPath to return false (so we can check the resolved path)
		vi.mocked(fileExistsAtPath).mockResolvedValue(false)

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[AutoImport] Checking for settings file at: /home/user/Documents/config.json",
		)
	})

	it("should handle file system errors gracefully", async () => {
		const settingsPath = "~/config.json"
		vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(autoImportConfiguration(settingsPath))

		// Mock fileExistsAtPath to throw an error
		vi.mocked(fileExistsAtPath).mockRejectedValue(new Error("File system error"))

		await autoImportSettings(mockOutputChannel, {
			providerSettingsManager: mockProviderSettingsManager,
			contextProxy: mockContextProxy,
			customModesManager: mockCustomModesManager,
		})

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			expect.stringContaining("[AutoImport] Unexpected error during auto-import:"),
		)
		expect(mockProviderSettingsManager.import).not.toHaveBeenCalled()
	})
})
