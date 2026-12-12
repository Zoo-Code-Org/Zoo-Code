// Restore-profile decision for task restore (issue #970).
//
// When a stopped task is restored, its HistoryItem.apiConfigName pins the provider
// profile the task last ran under. If the user switched to a different profile
// while the task was stopped, blindly re-activating that pin reverts the user's
// choice: the restored task and the task header keep the old provider's context
// window, and the usage bar can exceed 100%.
//
// Invariants (first version written before the fix; see
// docs/architecture/tla/RestoreProfileDecision.tla):
// - FollowActive: with an existing pin and a resolvable active profile that
//   differs from it, restore must not reactivate the pinned profile.
// - PinNamesEffect: a pin refresh must name exactly the active profile, and a
//   decision that reactivates must never also refresh.
// - LegacyFallback: with no resolvable active profile, an existing pinned
//   profile is reactivated exactly as before the change.
// - ChildPinStable: a delegated child's restore never refreshes the child's
//   task-local pin to the global active profile and never overwrites it.
// - RetainSavedPolicy: an automatic parent reopen or delegation rollback
//   (restorePolicy "retain-saved") re-activates the task's own saved pin and
//   never refreshes it - the delegated child's restore re-activated the child's
//   task-local profile globally, which is not the user's choice for the parent.

import type { RestoreProfileOrigin } from "../task-persistence/taskLifecycle"

export type { RestoreProfileOrigin }

/** A profile to re-activate, or undefined to leave the active configuration untouched. */
export interface RestoreProfileDecision {
	/** Profile to re-activate before constructing the restored task; undefined leaves the current configuration in place. */
	reactivateProfileName: string | undefined
	/** Replacement pin for the history item; undefined keeps the stored pin unchanged. */
	refreshedApiConfigName: string | undefined
}

/**
 * Who asked for the restore. `follow-active` is the explicit history-navigation
 * policy: the user's active profile wins. `retain-saved` is the automatic
 * policy for a parent reopen after a delegated child ran (and for delegation
 * rollback): the child's restore re-activated the child's task-local profile
 * globally, which is not the user's choice, so the parent keeps its own saved
 * pin exactly as the pre-#970 restore did (PR 2649 CR thread on
 * ClineProvider.ts:1679).
 */
export type RestoreProfilePolicy = "follow-active" | "retain-saved"

export interface RestoreProfileInput {
	/** The pin recorded on the history item at last save; undefined when absent. */
	pinnedApiConfigName: string | undefined
	/** The profile active at restore time (currentApiConfigName); undefined when none resolves. */
	activeProfileName: string | undefined
	/** Whether the pinned profile still exists in the profile list. */
	pinnedProfileExists: boolean
	/** Whether the pinned task runs a delegated child's task-local profile or the user's global choice. */
	profileOrigin: RestoreProfileOrigin
	/** Why the restore runs; defaults to the explicit-navigation follow-active policy. */
	restorePolicy?: RestoreProfilePolicy
}

/**
 * Decide how a task restore treats the profile pin stored on its history item.
 *
 * Rules:
 * - No pin: nothing to do; the active configuration stays untouched.
 * - Delegated child: the child's own task-local profile (selected at delegation by
 *   selectHandoffExecutionContext) is authoritative; the child is never re-pinned
 *   to the global active profile and its saved profile is never overwritten.
 * - Pin exists and no active profile resolves: legacy fallback re-activates the pin.
 * - Pin exists and equals the active profile: re-activate it (idempotent re-apply
 *   of the saved profile settings, unchanged behavior for restores without a switch).
 * - Pin exists and differs from the active profile: keep the user's active profile
 *   and refresh the stale pin to it.
 * - Pin no longer exists: keep the active configuration; refresh the pin to the
 *   active profile when one resolves.
 */
export function resolveRestoreProfileActivation(input: RestoreProfileInput): RestoreProfileDecision {
	const { pinnedApiConfigName, activeProfileName, pinnedProfileExists, profileOrigin, restorePolicy } = input

	if (!pinnedApiConfigName) {
		return { reactivateProfileName: undefined, refreshedApiConfigName: undefined }
	}

	if (restorePolicy === "retain-saved") {
		// Automatic reopen or rollback: the child's restore re-activated the child's
		// task-local profile globally, which is not the user's choice for this task.
		// Re-activate the saved pin (the pre-#970 behavior) and never refresh it.
		if (!pinnedProfileExists) {
			return { reactivateProfileName: undefined, refreshedApiConfigName: undefined }
		}
		return { reactivateProfileName: pinnedApiConfigName, refreshedApiConfigName: undefined }
	}

	if (profileOrigin === "delegated-child") {
		// Delegation never changes the global profile, so the active global profile is
		// not the user's choice for this child: restore the child's own pin (the
		// legacy behavior) and never refresh it to the global profile.
		if (!pinnedProfileExists) {
			return { reactivateProfileName: undefined, refreshedApiConfigName: undefined }
		}
		return { reactivateProfileName: pinnedApiConfigName, refreshedApiConfigName: undefined }
	}

	if (!pinnedProfileExists) {
		// The pinned profile is gone; the active configuration (if any) is what runs.
		return { reactivateProfileName: undefined, refreshedApiConfigName: activeProfileName }
	}

	if (!activeProfileName || activeProfileName === pinnedApiConfigName) {
		// No switch happened since the save: re-apply the saved profile settings as before.
		return { reactivateProfileName: pinnedApiConfigName, refreshedApiConfigName: undefined }
	}

	// The user switched profiles while the task was stopped; their choice wins.
	return { reactivateProfileName: undefined, refreshedApiConfigName: activeProfileName }
}
