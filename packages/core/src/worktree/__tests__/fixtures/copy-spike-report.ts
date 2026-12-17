/** Freeze the report before asynchronous output. Keep fixtures for unsettled work. */
export async function finalizeCopyReport<T>(
	rows: T[],
	unsettledRows: T[],
	write: (snapshot: T[]) => Promise<void>,
	cleanup: () => Promise<void>,
): Promise<void> {
	const snapshot = structuredClone([...rows, ...unsettledRows])
	const canRemoveFixture = unsettledRows.length === 0
	try {
		await write(snapshot)
	} finally {
		if (canRemoveFixture) await cleanup()
	}
}
