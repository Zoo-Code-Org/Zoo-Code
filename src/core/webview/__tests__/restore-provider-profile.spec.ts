// npx vitest run core/webview/__tests__/restore-provider-profile.spec.ts
//
// Decision-table tests for resolveRestoreProfileActivation, the pure decision at
// the heart of the issue #970 fix ("restore follows the active profile").
//
// Invariants (one per failure sentence):
// - FollowActive: with an existing pin and a resolvable active profile that
//   differs from it, the decision must not reactivate the pinned profile.
// - PinNamesEffect: a refresh must name exactly the active profile, and a
//   decision that reactivates must never also refresh.
// - LegacyFallback: with no resolvable active profile, an existing pinned
//   profile is reactivated exactly as before the fix.
// - ChildPinStable: a delegated child is never refreshed to the global active
//   profile; the child's own task-local pin is the only profile a child
//   restore reactivates (PR 2649 human review, restore-provider-profile.ts:66).

import { describe, it, expect } from "vitest"

import {
	resolveRestoreProfileActivation,
	type RestoreProfileDecision,
	type RestoreProfileOrigin,
} from "../restore-provider-profile"

interface DecisionCase {
	name: string
	pinnedApiConfigName: string | undefined
	activeProfileName: string | undefined
	pinnedProfileExists: boolean
	profileOrigin: RestoreProfileOrigin
	expected: RestoreProfileDecision
}

describe("resolveRestoreProfileActivation", () => {
	it.each<DecisionCase>([
		{
			name: "no pin: nothing to reactivate and nothing to refresh",
			pinnedApiConfigName: undefined,
			activeProfileName: "provider-2",
			pinnedProfileExists: false,
			profileOrigin: "user",
			expected: { reactivateProfileName: undefined, refreshedApiConfigName: undefined },
		},
		{
			name: "existing pin with no resolvable active profile: legacy fallback reactivates the pin",
			pinnedApiConfigName: "provider-1",
			activeProfileName: undefined,
			pinnedProfileExists: true,
			profileOrigin: "user",
			expected: { reactivateProfileName: "provider-1", refreshedApiConfigName: undefined },
		},
		{
			name: "existing pin equal to the active profile: reactivation only, pin preserved",
			pinnedApiConfigName: "provider-1",
			activeProfileName: "provider-1",
			pinnedProfileExists: true,
			profileOrigin: "user",
			expected: { reactivateProfileName: "provider-1", refreshedApiConfigName: undefined },
		},
		{
			name: "existing pin that differs from the active profile: follow the active profile",
			pinnedApiConfigName: "provider-1",
			activeProfileName: "provider-2",
			pinnedProfileExists: true,
			profileOrigin: "user",
			expected: { reactivateProfileName: undefined, refreshedApiConfigName: "provider-2" },
		},
		{
			name: "deleted pin with no resolvable active profile: leave the configuration untouched",
			pinnedApiConfigName: "deleted-profile",
			activeProfileName: undefined,
			pinnedProfileExists: false,
			profileOrigin: "user",
			expected: { reactivateProfileName: undefined, refreshedApiConfigName: undefined },
		},
		{
			name: "deleted pin with a resolvable active profile: re-pin to the active profile",
			pinnedApiConfigName: "deleted-profile",
			activeProfileName: "provider-2",
			pinnedProfileExists: false,
			profileOrigin: "user",
			expected: { reactivateProfileName: undefined, refreshedApiConfigName: "provider-2" },
		},
		{
			name: "delegated child with its own pin: reactivate the child pin only, never refresh",
			pinnedApiConfigName: "provider-1",
			activeProfileName: "provider-2",
			pinnedProfileExists: true,
			profileOrigin: "delegated-child",
			expected: { reactivateProfileName: "provider-1", refreshedApiConfigName: undefined },
		},
		{
			name: "delegated child whose pin no longer exists: keep the configuration, never re-pin to the global profile",
			pinnedApiConfigName: "deleted-profile",
			activeProfileName: "provider-2",
			pinnedProfileExists: false,
			profileOrigin: "delegated-child",
			expected: { reactivateProfileName: undefined, refreshedApiConfigName: undefined },
		},
	])("$name", ({ pinnedApiConfigName, activeProfileName, pinnedProfileExists, profileOrigin, expected }) => {
		expect(
			resolveRestoreProfileActivation({
				pinnedApiConfigName,
				activeProfileName,
				pinnedProfileExists,
				profileOrigin,
			}),
		).toStrictEqual(expected)
	})

	// Property test over the whole input domain (the TLA rules ask for a property
	// test from the same invariant sentence; the domain is small enough to check
	// exhaustively, which is stronger than sampling). Every combination of pin,
	// active profile, existence flag and origin must satisfy the invariant set.
	const pins = [undefined, "provider-1", "provider-2", "deleted-profile"] as const
	const actives = [undefined, "provider-1", "provider-2"] as const
	const exists = [true, false] as const
	const origins = ["user", "delegated-child"] as const

	it("satisfies the invariant set for every input in the domain", () => {
		const failures: string[] = []

		for (const pinnedApiConfigName of pins) {
			for (const activeProfileName of actives) {
				for (const pinnedProfileExists of exists) {
					for (const profileOrigin of origins) {
						const decision = resolveRestoreProfileActivation({
							pinnedApiConfigName,
							activeProfileName,
							pinnedProfileExists,
							profileOrigin,
						})
						const label = `pin=${String(pinnedApiConfigName)} active=${String(activeProfileName)} exists=${String(pinnedProfileExists)} origin=${profileOrigin}`
						const refreshes = decision.refreshedApiConfigName !== undefined
						const reactivates = decision.reactivateProfileName !== undefined

						// PinNamesEffect holds for both origins: a refresh names exactly the
						// active profile, and a reactivation never also refreshes.
						if (refreshes && decision.refreshedApiConfigName !== activeProfileName) {
							failures.push(`${label}: refresh does not name the active profile`)
						}
						if (refreshes && reactivates) {
							failures.push(`${label}: refresh and reactivation combined`)
						}

						if (profileOrigin === "user") {
							// FollowActive: an existing pin differing from the resolvable active
							// profile is never reactivated.
							if (
								pinnedApiConfigName !== undefined &&
								pinnedProfileExists &&
								activeProfileName !== undefined &&
								activeProfileName !== pinnedApiConfigName &&
								reactivates
							) {
								failures.push(`${label}: stale pin reactivated over the active profile`)
							}
							// LegacyFallback: an existing pin with no resolvable active profile
							// is reactivated exactly as before the fix.
							if (
								pinnedApiConfigName !== undefined &&
								pinnedProfileExists &&
								activeProfileName === undefined &&
								decision.reactivateProfileName !== pinnedApiConfigName
							) {
								failures.push(`${label}: legacy fallback lost the pin reactivation`)
							}
						} else {
							// ChildPinStable: a delegated child is never refreshed to the global
							// profile and only ever reactivates its own pin.
							if (refreshes) {
								failures.push(`${label}: delegated child refreshed to the global profile`)
							}
							if (reactivates && decision.reactivateProfileName !== pinnedApiConfigName) {
								failures.push(`${label}: delegated child reactivated a foreign profile`)
							}
						}
					}
				}
			}
		}

		expect(failures).toStrictEqual([])
	})
})
