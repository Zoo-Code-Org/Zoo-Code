import { describe, expect, it } from "vitest"
import type { HistoryItem } from "@roo-code/types"
import { mergeLegacyBackup, planLegacyBlobSweep } from "../legacyTaskHistoryBlob"

// pnpm --filter zoo-code test core/task-persistence/__tests__/legacyTaskHistoryBlob.spec.ts

/**
 * Deterministic LCG so a failure reproduces with the same scenario set.
 */
function makeRng(seed: number) {
	let s = seed >>> 0
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0
		return s / 4294967296
	}
}

const IDS = ["t1", "t2", "t3"]

const makeEntries = (rng: () => number): HistoryItem[] =>
	IDS.filter(() => rng() < 0.5).map((id) => ({ number: 1, ts: 1, id, task: id }) as HistoryItem)

const pickSet = (rng: () => number): Set<string> => new Set(IDS.filter(() => rng() < 0.5))

describe("planLegacyBlobSweep", () => {
	it("clears only when every non-orphan entry is held and a backup exists", () => {
		const rng = makeRng(20261206)
		for (let i = 0; i < 500; i++) {
			const entries = makeEntries(rng)
			const held = pickSet(rng)
			const orphans = pickSet(rng)
			const backupWritten = rng() < 0.5
			const decision = planLegacyBlobSweep(entries, held, orphans, backupWritten)
			const nonOrphans = entries.map((entry) => entry.id!).filter((id) => !orphans.has(id))
			const allHeld = nonOrphans.every((id) => held.has(id))
			const scenario = JSON.stringify({
				entries: entries.map((e) => e.id),
				nonOrphans,
				held: [...held],
				orphans: [...orphans],
				backupWritten,
			})
			if (decision.action === "clear") {
				expect(backupWritten, scenario).toBe(true)
				expect(allHeld, scenario).toBe(true)
			} else if (!allHeld) {
				expect(decision.reason, scenario).toBe("unverified-entries")
				expect(decision.unverifiedIds.sort(), scenario).toStrictEqual(
					nonOrphans.filter((id) => !held.has(id)).sort(),
				)
			} else {
				expect(decision.reason, scenario).toBe(backupWritten ? undefined : "backup-unwritten")
			}
		}
	})

	it("keeps with the unverified ids listed when a directory-backed entry is missing", () => {
		const entries = [{ id: "t1" }, { id: "t2" }] as HistoryItem[]
		const decision = planLegacyBlobSweep(entries, new Set(["t1"]), new Set<string>(), true)
		expect(decision).toStrictEqual({ action: "keep", reason: "unverified-entries", unverifiedIds: ["t2"] })
	})

	it("keeps with backup-unwritten before the backup write even when everything is held", () => {
		const entries = [{ id: "t1" }] as HistoryItem[]
		const decision = planLegacyBlobSweep(entries, new Set(["t1"]), new Set<string>(), false)
		expect(decision).toStrictEqual({ action: "keep", reason: "backup-unwritten", unverifiedIds: [] })
	})

	it("clears orphans too once they are backed up", () => {
		const entries = [{ id: "t1" }, { id: "t2" }] as HistoryItem[]
		const decision = planLegacyBlobSweep(entries, new Set(["t1"]), new Set(["t2"]), true)
		expect(decision).toStrictEqual({ action: "clear" })
	})

	it("ignores id-less entries like orphans", () => {
		const entries = [{ id: "t1" }, { task: "no-id" }] as unknown as HistoryItem[]
		const decision = planLegacyBlobSweep(entries, new Set(["t1"]), new Set<string>(), true)
		expect(decision).toStrictEqual({ action: "clear" })
	})
})

describe("mergeLegacyBackup", () => {
	it("keeps prior-only entries behind the current array", () => {
		const current = [{ id: "t1" }, { id: "t2" }] as HistoryItem[]
		const prior = [{ id: "t1" }, { id: "t9" }] as HistoryItem[]
		expect(mergeLegacyBackup(current, prior)).toStrictEqual([{ id: "t1" }, { id: "t2" }, { id: "t9" }])
	})

	it("lets the current array win on an id clash", () => {
		const current = [{ id: "t1", task: "fresh" }] as HistoryItem[]
		const prior = [{ id: "t1", task: "stale" }, { id: "t8" }] as HistoryItem[]
		expect(mergeLegacyBackup(current, prior)).toStrictEqual([{ id: "t1", task: "fresh" }, { id: "t8" }])
	})

	it("keeps id-less prior entries like any other backup content", () => {
		const current = [{ id: "t1" }] as HistoryItem[]
		const prior = [{ task: "no-id" }] as HistoryItem[]
		expect(mergeLegacyBackup(current, prior)).toStrictEqual([{ id: "t1" }, { task: "no-id" }])
	})

	it("returns the current array unchanged when the prior backup is empty", () => {
		const current = [{ id: "t1" }] as HistoryItem[]
		expect(mergeLegacyBackup(current, [])).toStrictEqual([{ id: "t1" }])
	})

	it("keeps the backup stable across repeated deferred sweeps with ID-less entries", () => {
		const orphan = { task: "no-id" } as unknown as HistoryItem
		const itemA = { id: "t1" } as HistoryItem
		// Sweep 1 retains the blob, so sweep 2 reads the same current
		// array and merges against the backup written before.
		const first = mergeLegacyBackup([orphan, itemA], [orphan])
		expect(first).toStrictEqual([orphan, itemA])
		const second = mergeLegacyBackup([orphan, itemA], first)
		expect(second).toStrictEqual([orphan, itemA])
	})

	it("preserves the prior-only multiplicity of identical ID-less records", () => {
		const orphan = { task: "no-id" } as unknown as HistoryItem
		// The current array holds one copy; a second prior copy survives.
		expect(mergeLegacyBackup([orphan] as HistoryItem[], [orphan, orphan])).toStrictEqual([orphan, orphan])
		// A distinct ID-less record never collapses into a matching one.
		const distinct = { task: "other" } as unknown as HistoryItem
		expect(mergeLegacyBackup([{ id: "t1" } as HistoryItem, orphan], [orphan, distinct])).toStrictEqual([
			{ id: "t1" } as HistoryItem,
			orphan,
			distinct,
		])
	})
})
