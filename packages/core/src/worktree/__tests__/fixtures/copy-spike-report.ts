/** Keep a pending test registered until its complete body settles. */
export class PendingMeasurements<T> {
	private readonly active = new Map<symbol, T>()

	async run<R>(metadata: T, body: (update: (metadata: T) => void) => Promise<R>): Promise<R> {
		const id = Symbol()
		const update = (value: T) => {
			this.active.set(id, value)
		}
		update(metadata)
		try {
			return await body(update)
		} finally {
			this.active.delete(id)
		}
	}

	snapshot(): T[] {
		return structuredClone([...this.active.values()])
	}
}

/** Freeze the report before asynchronous output. Keep fixtures for unsettled work. */
export async function finalizeCopyReport<T>(
	rows: T[],
	unsettledRows: T[],
	write: (snapshot: T[]) => Promise<void>,
	cleanup: () => Promise<void>,
): Promise<void> {
	const snapshot = structuredClone([...rows, ...unsettledRows])
	const canRemoveFixture = unsettledRows.length === 0
	let reportFailure: { error: unknown } | undefined
	try {
		await write(snapshot)
	} catch (error) {
		reportFailure = { error }
	}
	try {
		if (canRemoveFixture) await cleanup()
	} catch (error) {
		if (reportFailure)
			throw new AggregateError([reportFailure.error, error], "Report output and fixture cleanup failed")
		throw error
	}
	if (reportFailure) throw reportFailure.error
}

/** Keep completed failures when a later measurement with the same labels is pending. */
export function reportableMeasurements<
	T extends {
		scenario: string
		engine: string
		boundary?: string
		status: string
		workflowError?: string
		probeError?: string
	},
>(rows: T[], pending: readonly Pick<T, "scenario" | "engine" | "boundary">[]): T[] {
	return rows.filter(
		(row) =>
			row.status === "error" ||
			row.status === "unsafe" ||
			row.workflowError !== undefined ||
			row.probeError !== undefined ||
			!pending.some(
				(key) =>
					key.scenario === row.scenario &&
					key.engine === row.engine &&
					(key.boundary ?? "raw-engine") === (row.boundary ?? "raw-engine"),
			),
	)
}
