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
 * Identical ID-less records match one-for-one, so a repeated deferred
 * sweep does not duplicate them; unmatched prior-only records keep their
 * existing multiplicity.
 */
export function mergeLegacyBackup(current: HistoryItem[], prior: HistoryItem[]): HistoryItem[] {
	const currentIds = new Set(current.map((item) => item?.id).filter((id): id is string => Boolean(id)))
	// An ID-less entry has no merge key, so the id filter below would
	// append the prior copy again on every deferred sweep and grow the
	// backup. Match identical ID-less records one-for-one and keep only
	// the prior excess (CR 2873 thread 4814737822).
	const currentIdless = new Map<string, number>()
	for (const item of current) {
		if (!item?.id) {
			const key = JSON.stringify(item)
			currentIdless.set(key, (currentIdless.get(key) ?? 0) + 1)
		}
	}
	const keptPrior: HistoryItem[] = []
	for (const item of prior) {
		if (!item?.id) {
			const key = JSON.stringify(item)
			const matched = currentIdless.get(key) ?? 0
			if (matched > 0) {
				currentIdless.set(key, matched - 1)
				continue
			}
		} else if (currentIds.has(item.id)) {
			continue
		}
		keptPrior.push(item)
	}
	return [...current, ...keptPrior]
}
