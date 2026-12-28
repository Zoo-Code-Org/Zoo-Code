import type { ModeConfig } from "@roo-code/types"

import { makeExtensionContext } from "../../../test-utils/vscode"
import { CustomModesManager } from "../CustomModesManager"

vi.mock("vscode", () => ({ window: { showErrorMessage: vi.fn() } }))
vi.mock("fs/promises", () => ({ writeFile: vi.fn() }))

describe("CustomModesManager cache publication", () => {
	const watch = CustomModesManager.prototype["watchCustomModesFiles"]
	const mode: ModeConfig = { slug: "old-mode", name: "Old mode", roleDefinition: "Old role", groups: ["read"] }
	const expected = [{ ...mode, source: "global" }]

	beforeEach(() => {
		// Replace filesystem watcher registration, not the cache or publication logic.
		CustomModesManager.prototype["watchCustomModesFiles"] = vi.fn(async () => {})
	})
	afterEach(() => {
		CustomModesManager.prototype["watchCustomModesFiles"] = watch
		vi.restoreAllMocks()
	})

	it.each(["none", "read", "acknowledgement"] as const)("keeps reset modes after a pending %s", async (boundary) => {
		const context = makeExtensionContext()
		const stored = new Map<string, unknown>()
		vi.mocked(context.globalState.update).mockImplementation(async (key: string, value: unknown) => {
			stored.set(key, value)
		})
		const manager = new CustomModesManager(context, async () => {})
		vi.spyOn(manager, "getCustomModesFilePath").mockResolvedValue("/test/custom_modes.yaml")
		manager["getWorkspaceRoomodes"] = vi.fn(async () => undefined)
		let release = () => {}
		let entered = () => {}
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		const started = new Promise<void>((resolve) => {
			entered = resolve
		})
		const load = vi.fn<CustomModesManager["loadModesFromFile"]>().mockResolvedValue([])
		load.mockImplementationOnce(async () => {
			if (boundary === "read") {
				entered()
				await blocked
			}
			return [mode]
		})
		manager["loadModesFromFile"] = load
		if (boundary === "acknowledgement") {
			const update = context.globalState.update.bind(context.globalState)
			vi.spyOn(context.globalState, "update").mockImplementationOnce(async (key, value) => {
				// VS Code updates its local Memento value before the asynchronous acknowledgement.
				await update(key, value)
				entered()
				await blocked
			})
		}
		const reading = manager.getCustomModes()
		try {
			if (boundary === "none") {
				const result = await reading
				expect(result).toEqual(expected)
				expect(await manager.getCustomModes()).toBe(result)
				expect(stored.get("customModes")).toEqual(expected)
				expect(load).toHaveBeenCalledOnce()
			} else {
				await started
				await manager.resetCustomModes()
				expect(manager["cachedModes"]).toBeNull()
				release()
				expect(await reading).toEqual(expected)
				expect(stored.get("customModes")).toEqual([])
				expect(manager["cachedModes"]).toBeNull()
				expect(await manager.getCustomModes()).toEqual([])
			}
		} finally {
			release()
			await Promise.allSettled([reading])
			manager.dispose()
		}
	})
})
