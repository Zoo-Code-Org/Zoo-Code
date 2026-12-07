/**
 * Code-index restart durability (issue #2401).
 *
 * Invariants (docs/architecture/tla/CodeIndexRestart.tla):
 * - NoUnchangedReembed: a restart of a completed index must not re-embed unchanged
 *   code. The scan's cache update must be persisted when indexing completes, not
 *   left to the debounced save that a shutdown kills.
 * - StalePointsPurged: re-indexing a file must purge its stale points even when
 *   the hash cache lost the file, so orphan points cannot accumulate.
 *
 * Sources: CodeIndexOrchestrator.startIndexing completion paths, CacheManager
 * flush/debounce, DirectoryScanner.processBatch delete-before-upsert.
 * Sinks: the embedder call counter and the fake store's point set.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest"
import * as path from "path"
import * as fs from "fs/promises"
import * as os from "os"
import ignore from "ignore"
import { createHash } from "crypto"
import type { ICodeParser, IEmbedder, IFileWatcher, IVectorStore, CodeBlock, PointStruct } from "../interfaces"
import type { CodeIndexConfigManager } from "../config-manager"
import type { CodeIndexStateManager } from "../state-manager"

const harness = {
	root: path.join(os.tmpdir(), "zoo2401-restart-spec"),
	workspacePath: path.join(os.tmpdir(), "zoo2401-restart-spec", "ws"),
	storageDir: path.join(os.tmpdir(), "zoo2401-restart-spec", "storage"),
}

const FILE_V1 = [
	"export function alpha(x: number): number {",
	"\tconst a = x * 2",
	"\tconst b = a + 3",
	"\tconst c = b * 4",
	"\tconst d = c - 5",
	"\tconst e = d + 6",
	"\tconst f = e * 7",
	"\treturn f",
	"}",
	"",
	"export function beta(y: number): number {",
	"\tconst a = y - 1",
	"\tconst b = a * 2",
	"\tconst c = b + 3",
	"\tconst d = c * 4",
	"\tconst e = d - 5",
	"\treturn e",
	"}",
	"",
].join("\n")

const FILE_V2 = [
	"export function alpha(x: number): number {",
	"\treturn x + 42",
	"}",
	"",
	"export function beta(y: number): number {",
	"\treturn y - 1",
	"}",
	"",
].join("\n")

beforeAll(async () => {
	await fs.rm(harness.root, { recursive: true, force: true })
	await fs.mkdir(harness.workspacePath, { recursive: true })
	await fs.mkdir(harness.storageDir, { recursive: true })
})

afterEach(async () => {
	await fs.rm(harness.workspacePath, { recursive: true, force: true })
	await fs.mkdir(harness.workspacePath, { recursive: true })
	await fs.rm(harness.storageDir, { recursive: true, force: true })
	await fs.mkdir(harness.storageDir, { recursive: true })
})

vi.mock("vscode", () => {
	const nodePath = require("path")
	const nodeFs = require("fs/promises")
	const nodeOs = require("os")
	const root = nodePath.join(nodeOs.tmpdir(), "zoo2401-restart-spec")
	class EventEmitter {
		event = () => ({ dispose: () => {} })
		fire = () => {}
		dispose = () => {}
	}
	type FsPathUri = { fsPath: string }
	return {
		EventEmitter,
		env: { appRoot: nodePath.join(root, "vsc") },
		window: { activeTextEditor: null },
		workspace: {
			workspaceFolders: [{ uri: { fsPath: nodePath.join(root, "ws") }, name: "ws", index: 0 }],
			fs: {
				readFile: async (uri: FsPathUri) => nodeFs.readFile(uri.fsPath),
				writeFile: async (uri: FsPathUri, content: Uint8Array) => nodeFs.writeFile(uri.fsPath, content),
				stat: async (uri: FsPathUri) => nodeFs.stat(uri.fsPath),
			},
			// Honor the caller's default like the real API does; a mock that
			// returns undefined silently breaks batch sizing.
			getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
			createFileSystemWatcher: () => ({
				onDidCreate: () => ({ dispose: () => {} }),
				onDidChange: () => ({ dispose: () => {} }),
				onDidDelete: () => ({ dispose: () => {} }),
				dispose: () => {},
			}),
		},
		Uri: {
			file: (p: string) => ({ fsPath: p }),
			joinPath: (base: FsPathUri | string, ...parts: string[]) => ({
				fsPath: nodePath.join(typeof base === "string" ? base : base.fsPath, ...parts),
			}),
		},
		RelativePattern: function (base: string, pattern: string) {
			return { base, pattern }
		},
	}
})

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: { instance: { captureEvent: vi.fn() } },
}))

// Automock the qdrant transport: only the purge-failure test constructs the
// real QdrantVectorStore and pins its client's delete behaviour. Every other
// test in this file uses the FakeStore double and never touches this module.
vi.mock("@qdrant/js-client-rest")

// listFiles locates ripgrep through getBinPath(appRoot); hand it the real
// binary found under node_modules so the scan lists files without a VS Code
// installation. Found from the vitest cwd (src/), no climb above this file.
vi.mock("../../../services/ripgrep", () => {
	const nodePath = require("path")
	const nodeFs = require("fs")
	const rgRealPath = (() => {
		// pnpm layout: .pnpm/<name>@<version>/node_modules/<name-without-version>/bin/<rg|rg.exe>.
		// The platform package is @vscode/ripgrep-<platform>-<arch> (rg.exe on win32).
		const binName = process.platform === "win32" ? "rg.exe" : "rg"
		const candidates = [
			nodePath.resolve("node_modules", ".pnpm"),
			nodePath.resolve(process.cwd(), "..", "node_modules", ".pnpm"),
		]
		const pnpmDir = candidates.find((dir) => nodeFs.existsSync(dir))
		const entries: string[] = nodeFs.readdirSync(pnpmDir)
		const pkgDir = entries.find((e) => {
			if (!e.startsWith(`@vscode+ripgrep-${process.platform}-`)) return false
			const pkgName = e.slice(0, e.lastIndexOf("@")).replace("+", "/")
			const bin = nodePath.join(pnpmDir, e, "node_modules", pkgName, "bin", binName)
			return nodeFs.existsSync(bin)
		})
		const pkgName = (pkgDir ?? "").slice(0, Math.max(0, (pkgDir ?? "").lastIndexOf("@"))).replace("+", "/")
		return nodePath.join(pnpmDir, pkgDir ?? "", "node_modules", pkgName, "bin", binName)
	})()
	return { getBinPath: vi.fn(async () => rgRealPath) }
})

// scanDirectory resolves the workspace root through utils/path; the vscode
// mock alone is not enough because getWorkspacePath falls back to cwd in tests.
vi.mock("../../../utils/path", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/path")>()
	const nodePath = require("path")
	const nodeOs = require("os")
	const ws = nodePath.join(nodeOs.tmpdir(), "zoo2401-restart-spec", "ws")
	return {
		...actual,
		getWorkspacePath: vi.fn(() => ws),
		getWorkspacePathForContext: vi.fn(() => ws),
	}
})

import { CacheManager } from "../cache-manager"
import { CodeIndexOrchestrator } from "../orchestrator"
import { DirectoryScanner } from "../processors/scanner"
import { QdrantVectorStore } from "../vector-store/qdrant-client"

/** Deterministic parser double: one block per line, content-derived segmentHash. */
function makeFakeParser(): ICodeParser {
	return {
		parseFile: async (
			filePath: string,
			options?: { minBlockLines?: number; maxBlockLines?: number; content?: string; fileHash?: string },
		): Promise<CodeBlock[]> => {
			const content = options?.content ?? (await fs.readFile(filePath, "utf8"))
			const fileHash = options?.fileHash ?? createHash("sha256").update(content).digest("hex")
			const lines = content.split("\n").filter((line) => line.trim().length > 0)
			return lines.map((line, i): CodeBlock => {
				const chunk = line.length > 100 ? line.slice(0, 100) : line
				return {
					file_path: filePath,
					identifier: null,
					type: "fallback_chunk",
					start_line: i + 1,
					end_line: i + 1,
					content: chunk,
					segmentHash: createHash("sha256").update(`${fileHash}-${i}-${chunk}`).digest("hex"),
					fileHash,
				}
			})
		},
	}
}

type StoredPoint = { payload: { filePath: string; segmentHash?: string } }

type FakeStore = {
	points: Map<string, StoredPoint>
	state: { embedCalls: number }
	store: IVectorStore
}

function makeFakeStore(workspacePath: string): FakeStore {
	const points = new Map<string, StoredPoint>()
	let marker = false
	let exists = false
	const state = { embedCalls: 0 }
	const store: IVectorStore = {
		initialize: vi.fn(async () => {
			const created = !exists
			exists = true
			return created
		}),
		upsertPoints: vi.fn(async (pts: PointStruct[]) => {
			state.embedCalls += pts.length
			for (const p of pts) points.set(p.id, p as unknown as StoredPoint)
		}),
		search: vi.fn(async () => []),
		deletePointsByFilePath: vi.fn(async (filePath: string) => {
			await store.deletePointsByMultipleFilePaths([filePath])
		}),
		deletePointsByMultipleFilePaths: vi.fn(async (filePaths: string[]) => {
			const rels = filePaths.map((fp) => (path.isAbsolute(fp) ? path.relative(workspacePath, fp) : fp))
			for (const [id, p] of [...points.entries()]) {
				if (rels.includes(p.payload.filePath)) points.delete(id)
			}
		}),
		clearCollection: vi.fn(async () => {
			points.clear()
		}),
		deleteCollection: vi.fn(async () => {
			points.clear()
			exists = false
		}),
		collectionExists: vi.fn(async () => exists),
		hasIndexedData: vi.fn(async () => exists && points.size > 0 && marker),
		markIndexingComplete: vi.fn(async () => {
			marker = true
		}),
		markIndexingIncomplete: vi.fn(async () => {
			marker = false
		}),
	}
	return { points, state, store }
}

function makeEmbedder(): IEmbedder {
	return {
		createEmbeddings: vi.fn(async (texts: string[]) => ({
			embeddings: texts.map(() => [1, 0, 0]),
		})),
		validateConfiguration: vi.fn(async () => ({ valid: true })),
		embedderInfo: { name: "ollama" },
	}
}

async function runSession(store: FakeStore) {
	const cacheManager = new CacheManager(
		{ globalStorageUri: { fsPath: harness.storageDir } } as unknown as ConstructorParameters<
			typeof CacheManager
		>[0],
		harness.workspacePath,
	)
	await cacheManager.initialize()

	const embedder = makeEmbedder()
	const scanner = new DirectoryScanner(embedder, store.store, makeFakeParser(), cacheManager, ignore(), 30)
	const fileWatcher: IFileWatcher = {
		initialize: vi.fn(async () => {}),
		onDidStartBatchProcessing: () => ({ dispose: () => {} }),
		onBatchProgressUpdate: () => ({ dispose: () => {} }),
		onDidFinishBatchProcessing: () => ({ dispose: () => {} }),
		processFile: vi.fn(async () => ({
			path: "",
			status: "skipped" as const,
			reason: "unused in this spec",
		})),
		dispose: () => {},
	}
	const stateManager = {
		state: "Standby",
		setSystemState: (s: string) => {
			stateManager.state = s
		},
		reportFileQueueProgress: () => {},
		reportBlockIndexingProgress: () => {},
	}
	const orchestrator = new CodeIndexOrchestrator(
		{ isFeatureConfigured: true } as unknown as CodeIndexConfigManager,
		stateManager as unknown as CodeIndexStateManager,
		harness.workspacePath,
		cacheManager,
		store.store,
		scanner,
		fileWatcher,
	)
	await orchestrator.startIndexing()
	return { cacheManager, orchestrator, embedder, state: stateManager.state }
}

function survivingSegmentHashes(store: FakeStore): (string | undefined)[] {
	return [...store.points.values()].map((p) => p.payload.segmentHash)
}

describe("code index restart durability (#2401)", () => {
	it("does not re-embed unchanged files after a restart that lost the pending cache save", async () => {
		await fs.writeFile(path.join(harness.workspacePath, "a.ts"), FILE_V1)

		const store = makeFakeStore(harness.workspacePath)
		const session1 = await runSession(store)
		expect(store.points.size).toBeGreaterThan(0)
		expect(store.state.embedCalls).toBeGreaterThan(0)
		expect(session1.state).toBe("Indexed")
		// No flush wait: the debounced save from session 1 has not fired yet.
		// The completion path itself must have persisted the cache.

		const session2 = await runSession(store)
		expect(session2.embedder.createEmbeddings).not.toHaveBeenCalled()
	}, 60000)

	it("does not re-embed unchanged files when the cache save already landed", async () => {
		await fs.writeFile(path.join(harness.workspacePath, "a.ts"), FILE_V1)

		const store = makeFakeStore(harness.workspacePath)
		const session1 = await runSession(store)
		// Simulate the debounced save having landed before shutdown.
		await session1.cacheManager.flush()

		const session2 = await runSession(store)
		expect(session2.embedder.createEmbeddings).not.toHaveBeenCalled()
	}, 60000)

	it("does not record the file hash when the pre-upsert purge fails", async () => {
		const REL = "purge-fail.ts"
		const ABS = path.join(harness.workspacePath, REL)
		const CONTENT = "export function boom(x: number): number {\n\treturn x\n}\n"
		await fs.writeFile(ABS, CONTENT)

		// Real QdrantVectorStore over the mocked @qdrant/js-client-rest client:
		// the collection exists and upserts succeed, but every delete rejects.
		const store = new QdrantVectorStore(harness.workspacePath, "http://localhost:6333", 3)
		store["collectionExists"] = vi.fn().mockResolvedValue(true)
		store["client"]["delete"] = vi.fn().mockRejectedValue(new Error("Qdrant delete failed"))

		// Direct call: the purge failure must fail the batch after all retries,
		// and the embedder must never run. processBatch never touches the
		// parser or cache manager, so inert stubs satisfy the ctor signature.
		const embedder = makeEmbedder()
		const scanner = new DirectoryScanner(
			embedder,
			store,
			{} as unknown as ICodeParser,
			{} as unknown as CacheManager,
			ignore(),
			30,
		)
		// Only the fields processBatch reads are set on the block.
		const block = {
			file_path: ABS,
			content: CONTENT,
			start_line: 1,
			end_line: 3,
			segmentHash: "purge-fail-segment",
		} as unknown as CodeBlock
		const ok = await scanner["processBatch"](
			[block],
			[CONTENT],
			[{ filePath: ABS, fileHash: "purge-fail-hash" }],
			[ABS],
			harness.workspacePath,
		)
		expect(ok).toBe(false)
		expect(embedder.createEmbeddings).not.toHaveBeenCalled()

		// Following scanDirectory run with a real CacheManager: the post-settle
		// sweep must skip the failed file, so no hash is recorded and the next
		// scan retries the purge instead of leaving stale points searchable.
		// Reset storage first so an earlier test's late debounced save cannot
		// leak into this session's cache, and scope the assertion to the failed
		// file - the contract is that THIS file stays a cache miss.
		await fs.rm(harness.storageDir, { recursive: true, force: true })
		await fs.mkdir(harness.storageDir, { recursive: true })
		// runSession reads only .store from its FakeStore argument; adapt the
		// real QdrantVectorStore to that shape.
		const session = await runSession({ store } as unknown as FakeStore)
		expect(session.embedder.createEmbeddings).not.toHaveBeenCalled()
		expect(session.cacheManager.getAllHashes()["purge-fail.ts"]).toBeUndefined()
	}, 60000)

	it("fully replaces points of a changed file spanning multiple batches", async () => {
		const lines1 = Array.from(
			{ length: 65 },
			(_, i) => `export function big1_${i}(x: number): number { return x + ${i} }`,
		)
		const lines2 = Array.from(
			{ length: 65 },
			(_, i) => `export function big2_${i}(x: number): number { return x - ${i} }`,
		)
		const BIG_V1 = `${lines1.join("\n")}\n`
		const BIG_V2 = `${lines2.join("\n")}\n`
		// 65 blocks at threshold 30 stream as 3 batches: 30 + 30 + 5, and only
		// the final batch carries the file metadata. The purge must not land
		// after the earlier batches' upserts, or their points are lost.
		await fs.writeFile(path.join(harness.workspacePath, "big.ts"), BIG_V1)

		const store = makeFakeStore(harness.workspacePath)
		const session1 = await runSession(store)
		await session1.cacheManager.flush()
		expect(store.points.size).toBe(65)

		await fs.writeFile(path.join(harness.workspacePath, "big.ts"), BIG_V2)
		await runSession(store)
		const v2Hashes = (await makeFakeParser().parseFile("big.ts", { content: BIG_V2 })).map((b) => b.segmentHash)
		// The store must hold exactly the file's full current block set: no
		// block lost to a late purge, no stale block left behind.
		expect(survivingSegmentHashes(store).sort()).toStrictEqual([...v2Hashes].sort())
	}, 60000)

	it("purges stale points of a changed file even when the cache lost the file", async () => {
		await fs.writeFile(path.join(harness.workspacePath, "a.ts"), FILE_V1)

		const store = makeFakeStore(harness.workspacePath)
		const session1 = await runSession(store)
		await session1.cacheManager.flush()
		expect(survivingSegmentHashes(store).length).toBeGreaterThan(0)

		// The user edits the file, then an external loss removes the cache
		// (storage restore, corruption). The store still holds v1 points.
		await fs.writeFile(path.join(harness.workspacePath, "a.ts"), FILE_V2)
		for (const f of await fs.readdir(harness.storageDir)) {
			await fs.unlink(path.join(harness.storageDir, f))
		}

		await runSession(store)
		const v2Hashes = (await makeFakeParser().parseFile("a.ts", { content: FILE_V2 })).map((b) => b.segmentHash)
		// The scan must REPLACE the file's points, not only purge or only
		// partially rewrite them: every stale hash gone, every v2 hash present.
		expect(survivingSegmentHashes(store).sort()).toStrictEqual([...v2Hashes].sort())
	}, 60000)

	it("purges stale points of a changed file when the cache entry is intact", async () => {
		await fs.writeFile(path.join(harness.workspacePath, "a.ts"), FILE_V1)

		const store = makeFakeStore(harness.workspacePath)
		const session1 = await runSession(store)
		await session1.cacheManager.flush()

		await fs.writeFile(path.join(harness.workspacePath, "a.ts"), FILE_V2)
		await runSession(store)
		const v2Hashes = (await makeFakeParser().parseFile("a.ts", { content: FILE_V2 })).map((b) => b.segmentHash)
		// The scan must REPLACE the file's points: every stale hash gone,
		// every v2 hash present, nothing else left over.
		expect(survivingSegmentHashes(store).sort()).toStrictEqual([...v2Hashes].sort())
	}, 60000)

	it("records the hash when the last block exactly fills a batch", async () => {
		// 30 non-blank lines at threshold 30: the last block fills the batch,
		// so it dispatches before the file metadata is pushed, and no blocks
		// remain for a final dispatch to carry that metadata. The hash must
		// still be recorded, or the next scan re-embeds the unchanged file.
		const lines = Array.from(
			{ length: 30 },
			(_, i) => `export function edge_${i}(x: number): number { return x + ${i} }`,
		)
		const EXACT = `${lines.join("\n")}\n`
		await fs.writeFile(path.join(harness.workspacePath, "exact.ts"), EXACT)

		const store = makeFakeStore(harness.workspacePath)
		const session1 = await runSession(store)
		await session1.cacheManager.flush()
		expect(store.points.size).toBe(30)
		expect(session1.embedder.createEmbeddings).toHaveBeenCalled()

		const session2 = await runSession(store)
		expect(session2.embedder.createEmbeddings).not.toHaveBeenCalled()
		expect(session2.state).toBe("Indexed")
	}, 60000)

	it("records the hash when file metadata misses its own batch dispatch", async () => {
		// first.ts's 30 blocks fill and settle a batch before late.ts parses,
		// so first.ts's metadata can only ride late.ts's final batch - which
		// settles only late.ts. Per-batch settlement never records first.ts;
		// the post-settle sweep must, or the next scan re-embeds it.
		const firstLines = Array.from(
			{ length: 30 },
			(_, i) => `export function first_${i}(x: number): number { return x + ${i} }`,
		)
		const FIRST = `${firstLines.join("\n")}\n`
		const LATE = `export function late(x: number): number { return x * 2 }\n`
		await fs.writeFile(path.join(harness.workspacePath, "first.ts"), FIRST)
		await fs.writeFile(path.join(harness.workspacePath, "late.ts"), LATE)

		const store = makeFakeStore(harness.workspacePath)
		// The store double signals once the first batch's points have landed.
		const originalUpsert = store.store.upsertPoints
		let markFirstBatchLanded: () => void = () => {}
		const firstBatchLanded = new Promise<void>((resolve) => {
			markFirstBatchLanded = resolve
		})
		store.store.upsertPoints = vi.fn(async (pts: PointStruct[]) => {
			await originalUpsert(pts)
			markFirstBatchLanded()
		})
		// Hold late.ts's content read until the first batch has settled; the
		// setTimeout(0) hop lets batch 1's settle microtasks flush before the
		// parse resumes. Coordination stays inside the test doubles.
		const vscode = await import("vscode")
		const fileSystem = vscode.workspace.fs
		const originalReadFile = fileSystem.readFile.bind(fileSystem)
		fileSystem.readFile = async (uri) => {
			if (uri.fsPath.endsWith("late.ts")) {
				await firstBatchLanded
				await new Promise<void>((resolve) => setTimeout(resolve, 0))
			}
			return originalReadFile(uri)
		}

		try {
			const session1 = await runSession(store)
			await session1.cacheManager.flush()
			expect(store.points.size).toBe(31)
			expect(session1.embedder.createEmbeddings).toHaveBeenCalled()

			const session2 = await runSession(store)
			expect(session2.embedder.createEmbeddings).not.toHaveBeenCalled()
			expect(session2.state).toBe("Indexed")
		} finally {
			fileSystem.readFile = originalReadFile
		}
	}, 60000)
})
