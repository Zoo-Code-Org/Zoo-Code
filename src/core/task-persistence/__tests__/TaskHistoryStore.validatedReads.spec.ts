import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { HistoryItem } from "@roo-code/types"

import { GlobalFileNames } from "../../../shared/globalFileNames"
import { TaskHistoryStore } from "../TaskHistoryStore"

vi.mock("../../../utils/storage", () => ({
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
}))

vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn().mockImplementation(async (filePath: string, data: unknown) => {
		await fs.mkdir(path.dirname(filePath), { recursive: true })
		await fs.writeFile(filePath, JSON.stringify(data, null, "\t"), "utf8")
	}),
}))

function makeValidItem(id: string, overrides: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id,
		number: 1,
		ts: 1000,
		task: "Test task",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		...overrides,
	}
}

async function writeRawHistoryFile(storagePath: string, taskId: string, raw: unknown): Promise<void> {
	const dir = path.join(storagePath, "tasks", taskId)
	await fs.mkdir(dir, { recursive: true })
	await fs.writeFile(
		path.join(dir, GlobalFileNames.historyItem),
		typeof raw === "string" ? raw : JSON.stringify(raw),
		"utf8",
	)
}

describe("TaskHistoryStore ordinary history reads (LIFE-GAP-018)", () => {
	let storagePath: string

	beforeEach(async () => {
		storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-1691-store-"))
	})

	afterEach(async () => {
		await fs.rm(storagePath, { recursive: true, force: true })
	})

	it("rejects a record with an invalid status enum value", async () => {
		await writeRawHistoryFile(storagePath, "task-bad-status", {
			...makeValidItem("task-bad-status"),
			status: "bogus",
		})
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-bad-status")).toBeUndefined()
	})

	it("rejects a record whose id does not match its directory", async () => {
		await writeRawHistoryFile(storagePath, "task-dir-a", makeValidItem("task-dir-b"))
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-dir-a")).toBeUndefined()
		expect(store.get("task-dir-b")).toBeUndefined()
	})

	it("rejects a record with a non-string id", async () => {
		await writeRawHistoryFile(storagePath, "task-numeric-id", { ...makeValidItem("task-numeric-id"), id: 42 })
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-numeric-id")).toBeUndefined()
	})

	it("rejects malformed JSON text deterministically", async () => {
		await writeRawHistoryFile(storagePath, "task-malformed", "{not json")
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-malformed")).toBeUndefined()
	})

	it("rejects a record missing required numeric fields", async () => {
		const broken = { ...makeValidItem("task-missing-fields") } as Record<string, unknown>
		delete broken.tokensIn
		await writeRawHistoryFile(storagePath, "task-missing-fields", broken)
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-missing-fields")).toBeUndefined()
	})

	it("accepts a legacy record without a status field", async () => {
		await writeRawHistoryFile(storagePath, "task-legacy", makeValidItem("task-legacy"))
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-legacy")?.id).toBe("task-legacy")
	})

	it("accepts a valid record with a status", async () => {
		await writeRawHistoryFile(storagePath, "task-valid", makeValidItem("task-valid", { status: "active" }))
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-valid")?.status).toBe("active")
	})

	it("keeps a valid sibling when one record is malformed", async () => {
		await writeRawHistoryFile(storagePath, "task-keeper", makeValidItem("task-keeper"))
		await writeRawHistoryFile(storagePath, "task-broken", {
			...makeValidItem("task-broken"),
			status: "bogus",
		})
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		expect(store.get("task-keeper")?.id).toBe("task-keeper")
		expect(store.get("task-broken")).toBeUndefined()
	})

	it("preserves an unknown field across a read and a save", async () => {
		await writeRawHistoryFile(storagePath, "task-forward", {
			...makeValidItem("task-forward"),
			futureField: "keep-me",
		})
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		const loaded = store.get("task-forward")
		expect(loaded).toBeDefined()
		expect((loaded as unknown as Record<string, unknown>)["futureField"]).toBe("keep-me")

		await store.upsert({ ...loaded!, title: "Renamed" })
		const persisted = JSON.parse(
			await fs.readFile(path.join(storagePath, "tasks", "task-forward", GlobalFileNames.historyItem), "utf8"),
		) as Record<string, unknown>
		expect(persisted["futureField"]).toBe("keep-me")
		expect(persisted["title"]).toBe("Renamed")
	})

	it("does not apply an auto title to a schema-invalid record", async () => {
		await writeRawHistoryFile(storagePath, "task-autotitle-bad", {
			...makeValidItem("task-autotitle-bad"),
			status: "bogus",
		})
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		const result = await store.setAutoTitleIfAbsent("task-autotitle-bad", "Generated title")
		expect(result.applied).toBe(false)
		const persisted = JSON.parse(
			await fs.readFile(
				path.join(storagePath, "tasks", "task-autotitle-bad", GlobalFileNames.historyItem),
				"utf8",
			),
		) as Record<string, unknown>
		expect(persisted["autoTitle"]).toBeUndefined()
	})

	it("finds a legacy record without a status on the auto-title read", async () => {
		await writeRawHistoryFile(storagePath, "task-autotitle-legacy", makeValidItem("task-autotitle-legacy"))
		const store = new TaskHistoryStore(storagePath)
		await store.initialize()
		// The mocked safeWriteJson ignores merge callbacks. The real one applies
		// them under the file lock. Exercise the read gate only here: a legacy
		// record reads as found, so the title path engages instead of skipping.
		const read = await store["readTaskFileForAutoTitle"]("task-autotitle-legacy")
		expect(read.kind).toBe("found")
		if (read.kind === "found") {
			expect(read.item.id).toBe("task-autotitle-legacy")
			expect(read.item.status).toBeUndefined()
		}
	})
})
