import { finalizeCopyReport } from "./fixtures/copy-spike-report.js"

describe("copy report finalization", () => {
	it.each([false, true])("keeps a stable snapshot when unsettled=%s", async (unsettled) => {
		const rows = [{ status: "copied", nested: ["before"] }]
		const pending = unsettled ? [{ status: "unsettled", nested: [] }] : []
		const cleanup = vi.fn()
		await finalizeCopyReport(
			rows,
			pending,
			async (snapshot) => {
				await Promise.resolve()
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
		expect(cleanup).toHaveBeenCalledTimes(unsettled ? 0 : 1)
	})

	it.each([false, true])("retains the output failure and chooses cleanup when unsettled=%s", async (unsettled) => {
		const cleanup = vi.fn()
		await expect(
			finalizeCopyReport(
				[],
				unsettled ? ["unsettled"] : [],
				async () => {
					throw new Error("report failed")
				},
				cleanup,
			),
		).rejects.toThrow("report failed")
		expect(cleanup).toHaveBeenCalledTimes(unsettled ? 0 : 1)
	})
})
