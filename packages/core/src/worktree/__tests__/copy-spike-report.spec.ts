import { finalizeCopyReport, PendingMeasurements, reportableMeasurements } from "./fixtures/copy-spike-report.js"

function writerGate() {
	let release!: () => void
	const pending = new Promise<void>((resolve) => {
		release = resolve
	})
	return { pending, release }
}

describe("copy report finalization", () => {
	it.each([false, true])("keeps a stable snapshot when unsettled=%s", async (unsettled) => {
		const rows = [{ status: "copied", nested: ["before"] }]
		const pending = unsettled ? [{ status: "unsettled", nested: [] }] : []
		const gate = writerGate()
		const cleanup = vi.fn()
		const result = finalizeCopyReport(
			rows,
			pending,
			async (snapshot) => {
				await gate.pending
				expect(cleanup).not.toHaveBeenCalled()
				rows[0]!.nested.push("late mutation")
				rows.push({ status: "error", nested: [] })
				pending.length = 0
				expect(snapshot).toEqual([
					{ status: "copied", nested: ["before"] },
					...(unsettled ? [{ status: "unsettled", nested: [] }] : []),
				])
			},
			cleanup,
		)
		await Promise.resolve()
		expect(cleanup).not.toHaveBeenCalled()
		pending.length = 0
		gate.release()
		await result
		expect(cleanup).toHaveBeenCalledTimes(unsettled ? 0 : 1)
	})

	it.each([false, true])("retains the output failure and chooses cleanup when unsettled=%s", async (unsettled) => {
		const gate = writerGate()
		const cleanup = vi.fn()
		const result = finalizeCopyReport(
			[],
			unsettled ? ["unsettled"] : [],
			async () => {
				await gate.pending
				expect(cleanup).not.toHaveBeenCalled()
				throw new Error("report failed")
			},
			cleanup,
		)
		await Promise.resolve()
		expect(cleanup).not.toHaveBeenCalled()
		gate.release()
		await expect(result).rejects.toThrow("report failed")
		expect(cleanup).toHaveBeenCalledTimes(unsettled ? 0 : 1)
	})
})

describe("copy report failures", () => {
	it.each(
		[false, true].flatMap((pending) =>
			[false, true].flatMap((reportFails) =>
				[false, true].map((cleanupFails) => ({ pending, reportFails, cleanupFails })),
			),
		),
	)("preserves error identities: %j", async ({ pending, reportFails, cleanupFails }) => {
		const gate = writerGate()
		const reportError = new Error("report output failed")
		const cleanupError = new Error("fixture cleanup failed")
		const cleanup = vi.fn(async () => {
			if (cleanupFails) throw cleanupError
		})
		const result = finalizeCopyReport(
			[],
			pending ? ["unsettled"] : [],
			async () => {
				await gate.pending
				expect(cleanup).not.toHaveBeenCalled()
				if (reportFails) throw reportError
			},
			cleanup,
		)
		await Promise.resolve()
		expect(cleanup).not.toHaveBeenCalled()
		gate.release()
		if (reportFails && cleanupFails && !pending) {
			await expect(result).rejects.toBeInstanceOf(AggregateError)
			await expect(result).rejects.toMatchObject({ errors: [reportError, cleanupError] })
		} else if (reportFails) await expect(result).rejects.toBe(reportError)
		else if (cleanupFails && !pending) await expect(result).rejects.toBe(cleanupError)
		else await expect(result).resolves.toBeUndefined()
		expect(cleanup).toHaveBeenCalledTimes(pending ? 0 : 1)
	})
})

describe("pending measurement ownership", () => {
	it("keeps overlapping bodies separate and snapshots their current stage", async () => {
		const pending = new PendingMeasurements<{ engine: string; boundary: string }>()
		let finishFirst!: () => void
		let finishSecond!: () => void
		const firstGate = new Promise<void>((resolve) => {
			finishFirst = resolve
		})
		const secondGate = new Promise<void>((resolve) => {
			finishSecond = resolve
		})
		const initial = { engine: "native", boundary: "raw-engine" }
		const first = pending.run(initial, async (update) => {
			update({ engine: "node", boundary: "unfiltered-control" })
			await firstGate
		})
		const second = pending.run(initial, async () => {
			await secondGate
		})
		const snapshot = pending.snapshot()
		expect(snapshot).toEqual([{ engine: "node", boundary: "unfiltered-control" }, initial])
		snapshot[0]!.engine = "changed"
		expect(pending.snapshot()[0]!.engine).toBe("node")
		finishFirst()
		await first
		expect(pending.snapshot()).toEqual([initial])
		finishSecond()
		await second
		expect(pending.snapshot()).toEqual([])
	})

	it("releases failed bodies", async () => {
		const pending = new PendingMeasurements<string>()
		await expect(
			pending.run("case", async () => {
				throw new Error("failed")
			}),
		).rejects.toThrow("failed")
		expect(pending.snapshot()).toEqual([])
	})
})

describe("report observations during later pending work", () => {
	const key = { scenario: "small-files", engine: "node", boundary: "unfiltered-control" }
	const checkout = { scenario: "pnpm", engine: "node", boundary: "node-modules-only-worktree" }
	it.each([
		{ status: "error", error: "earlier control failed" },
		{ ...checkout, status: "unsafe" },
		{ ...checkout, status: "copied", workflowError: "lookup failed" },
		{ ...checkout, status: "copied", probeError: "probe failed" },
		{ ...checkout, status: "copied", workflowError: "" },
		{ ...checkout, status: "copied", probeError: "" },
	])("keeps an earlier diagnostic during later pending work: %j", async (diagnostic) => {
		const failed = { ...key, ...diagnostic }
		const pending = {
			scenario: failed.scenario,
			engine: failed.engine,
			boundary: failed.boundary,
			status: "unsettled",
			error: "later measurement pending",
		}
		const write = vi.fn(async (_rows: (typeof failed)[]) => {})
		const cleanup = vi.fn()
		await finalizeCopyReport(reportableMeasurements([failed], [pending]), [pending], write, cleanup)
		expect(write).toHaveBeenCalledWith([failed, pending])
		expect(cleanup).not.toHaveBeenCalled()
	})
	it("omits an uncertain aggregate and matches the default raw boundary", () => {
		const row = { scenario: "ordinary", engine: "node", status: "copied" }
		expect(reportableMeasurements([row], [{ ...row, boundary: "raw-engine" }])).toEqual([])
	})
	it.each([
		{ ...key, scenario: "other" },
		{ ...key, engine: "native" },
		{ ...key, boundary: "candidate" },
	])("keeps completed observations from a different measurement: %j", (other) => {
		const row = { ...key, status: "copied" }
		expect(reportableMeasurements([row], [other])).toEqual([row])
	})
})
