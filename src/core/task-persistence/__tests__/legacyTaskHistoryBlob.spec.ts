import { describe, expect, it } from "vitest"
import type { HistoryItem } from "@roo-code/types"
import { planLegacyBlobSweep } from "../legacyTaskHistoryBlob"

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
