import type { HistoryItem } from "@roo-code/types"

export const LEGACY_TASK_HISTORY_BACKUP_FILE = "legacy-task-history.backup.json"

export type LegacyBlobSweepDecision =
	{ action: "keep"; reason: "unverified-entries" | "backup-unwritten"; unverifiedIds: string[] } | { action: "clear" }

/**
 * Decide whether the legacy globalState taskHistory blob can be removed.
 *
 * The file-backed store must hold every entry whose task directory still
 * exists, and a backup must hold the full array before the delete. Entries
 * without an id were never migrated, so they count like orphans here.
 */
export function planLegacyBlobSweep(
	entries: HistoryItem[],
	storeHeldIds: ReadonlySet<string>,
	orphanIds: ReadonlySet<string>,
	backupWritten: boolean,
): LegacyBlobSweepDecision {
	const unverifiedIds = entries
		.map((item) => item?.id)
		.filter((id): id is string => Boolean(id))
		.filter((id) => !orphanIds.has(id) && !storeHeldIds.has(id))

	if (unverifiedIds.length > 0) {
		return { action: "keep", reason: "unverified-entries", unverifiedIds }
	}

	if (!backupWritten) {
		return { action: "keep", reason: "backup-unwritten", unverifiedIds: [] }
	}

	return { action: "clear" }
}

/**
 * Merge the current legacy array with an earlier sweep's backup.
 *
 * Entries only the earlier backup holds (e.g. orphans with no task
 * directory) must survive the write; current entries win on an id clash.
 */
export function mergeLegacyBackup(current: HistoryItem[], prior: HistoryItem[]): HistoryItem[] {
	const currentIds = new Set(current.map((item) => item?.id).filter((id): id is string => Boolean(id)))
	const keptPrior = prior.filter((item) => !item?.id || !currentIds.has(item.id))
	return [...current, ...keptPrior]
}
