import { checkAutoApproval } from ".."

import { baseState } from "./fixtures"

// Issues 2906 and 3196: a `new_task` ask that delegates into another mode is
// its own consent class. With the Subtasks toggle on, it auto-approves only
// when the cross-mode subtask override (`alwaysAllowCrossModeSubtasks`) is
// also on, so `alwaysAllowModeSwitch` governs `switch_mode` alone again. The
// tests mirror the three invariants of docs/architecture/tla/
// DelegationApproval.tla: `CrossModeApprovalGated`,
// `SameModeApprovalFollowsSubtasks`, and `OverrideOnApprovesCrossMode`.
describe("delegation auto-approval", () => {
	// The message `NewTaskTool` sends: the display mode name plus the slug the
	// checker compares. A partial ask carries no slug or an empty one.
	const newTaskAsk = (modeSlug?: string) => ({
		ask: "tool" as const,
		text: JSON.stringify({
			tool: "newTask",
			mode: "Code",
			modeSlug,
			content: "do the thing",
			todos: [],
		}),
	})

	describe("cross-mode delegation (CrossModeApprovalGated)", () => {
		// The default after #2919 is preserved: the override is opt-in.
		it("asks when the subtask setting is on but the cross-mode override is off", async () => {
			const result = await checkAutoApproval({
				state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: false },
				currentMode: "ask",
				...newTaskAsk("code"),
			})
			expect(result.decision).toBe("ask")
		})

		// The setting #2919 required no longer plays a role in the rule.
		it.each([true, false] as const)("asks when the override is off (mode switch %s)", async (modeSwitch) => {
			const result = await checkAutoApproval({
				state: {
					...baseState,
					alwaysAllowSubtasks: true,
					alwaysAllowCrossModeSubtasks: false,
					alwaysAllowModeSwitch: modeSwitch,
				},
				currentMode: "ask",
				...newTaskAsk("code"),
			})
			expect(result.decision).toBe("ask")
		})

		it.each([true, false] as const)("asks when subtasks are off (override %s)", async (override) => {
			const result = await checkAutoApproval({
				state: {
					...baseState,
					alwaysAllowSubtasks: false,
					alwaysAllowCrossModeSubtasks: override,
				},
				currentMode: "ask",
				...newTaskAsk("code"),
			})
			expect(result.decision).toBe("ask")
		})

		it("asks on a missing or empty target slug unless subtasks and the override allow the ask", async () => {
			for (const modeSlug of [undefined, ""]) {
				const ungated = await checkAutoApproval({
					state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: false },
					currentMode: "ask",
					...newTaskAsk(modeSlug),
				})
				expect(ungated.decision).toBe("ask")

				const gated = await checkAutoApproval({
					state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: true },
					currentMode: "ask",
					...newTaskAsk(modeSlug),
				})
				expect(gated.decision).toBe("approve")
			}
		})

		it("treats an omitted current mode as cross-mode (fail-closed)", async () => {
			for (const modeSlug of ["code", undefined, ""]) {
				const ungated = await checkAutoApproval({
					state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: false },
					...newTaskAsk(modeSlug),
				})
				expect(ungated.decision).toBe("ask")
			}

			const gated = await checkAutoApproval({
				state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: true },
				...newTaskAsk("code"),
			})
			expect(gated.decision).toBe("approve")
		})
	})

	describe("cross-mode delegation restored (OverrideOnApprovesCrossMode)", () => {
		// The workflow #2919 took away: orchestrator-style delegation runs
		// hands-free while mode switching outside a subtask still asks.
		it("approves with subtasks and the override on, without mode switching", async () => {
			const result = await checkAutoApproval({
				state: {
					...baseState,
					alwaysAllowSubtasks: true,
					alwaysAllowCrossModeSubtasks: true,
					alwaysAllowModeSwitch: false,
				},
				currentMode: "ask",
				...newTaskAsk("code"),
			})
			expect(result.decision).toBe("approve")
		})
	})

	describe("same-mode delegation (SameModeApprovalFollowsSubtasks)", () => {
		it("approves on the subtask setting alone, without the override", async () => {
			const result = await checkAutoApproval({
				state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: false },
				currentMode: "code",
				...newTaskAsk("code"),
			})
			expect(result.decision).toBe("approve")
		})

		it("asks when the subtask setting is off", async () => {
			const result = await checkAutoApproval({
				state: { ...baseState, alwaysAllowSubtasks: false, alwaysAllowCrossModeSubtasks: true },
				currentMode: "code",
				...newTaskAsk("code"),
			})
			expect(result.decision).toBe("ask")
		})
	})

	describe("neighbors stay on their own settings", () => {
		it("keeps finishTask on the subtask setting alone", async () => {
			const result = await checkAutoApproval({
				state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowCrossModeSubtasks: false },
				currentMode: "code",
				ask: "tool",
				text: JSON.stringify({ tool: "finishTask" }),
			})
			expect(result.decision).toBe("approve")
		})

		it("keeps switchMode on the mode-switch setting", async () => {
			const result = await checkAutoApproval({
				state: { ...baseState, alwaysAllowModeSwitch: true, alwaysAllowSubtasks: false },
				currentMode: "code",
				ask: "tool",
				text: JSON.stringify({ tool: "switchMode", mode: "ask" }),
			})
			expect(result.decision).toBe("approve")
		})

		it.each([
			["with subtasks off", false],
			["with subtasks on", true],
		])("does not let the override approve a switchMode ask (%s)", async (_label, subtasks) => {
			const result = await checkAutoApproval({
				state: {
					...baseState,
					alwaysAllowModeSwitch: false,
					alwaysAllowSubtasks: subtasks,
					alwaysAllowCrossModeSubtasks: true,
				},
				currentMode: "code",
				ask: "tool",
				text: JSON.stringify({ tool: "switchMode", mode: "ask" }),
			})
			expect(result.decision).toBe("ask")
		})
	})

	describe("property: the whole input domain of DelegationApproval.tla", () => {
		const settings = [true, false] as const
		const modes = ["ask", "code"] as const
		const targets = [...modes, undefined] as const

		it("approves a cross-mode delegation only when subtasks and the override are on", async () => {
			for (const subtasksOn of settings) {
				for (const overrideOn of settings) {
					for (const modeSwitchOn of settings) {
						for (const currentMode of modes) {
							for (const targetSlug of targets) {
								const result = await checkAutoApproval({
									state: {
										...baseState,
										alwaysAllowSubtasks: subtasksOn,
										alwaysAllowCrossModeSubtasks: overrideOn,
										alwaysAllowModeSwitch: modeSwitchOn,
									},
									currentMode,
									...newTaskAsk(targetSlug),
								})
								const crossMode = targetSlug === undefined || targetSlug !== currentMode

								if (result.decision === "approve" && crossMode) {
									expect(subtasksOn).toBe(true)
									expect(overrideOn).toBe(true)
								}
							}
						}
					}
				}
			}
		})

		it("approves a same-mode delegation whenever subtasks are on", async () => {
			for (const subtasksOn of settings) {
				for (const overrideOn of settings) {
					for (const modeSwitchOn of settings) {
						for (const currentMode of modes) {
							for (const targetSlug of targets) {
								const result = await checkAutoApproval({
									state: {
										...baseState,
										alwaysAllowSubtasks: subtasksOn,
										alwaysAllowCrossModeSubtasks: overrideOn,
										alwaysAllowModeSwitch: modeSwitchOn,
									},
									currentMode,
									...newTaskAsk(targetSlug),
								})
								const crossMode = targetSlug === undefined || targetSlug !== currentMode

								if (subtasksOn && !crossMode) {
									expect(result.decision).toBe("approve")
								}
							}
						}
					}
				}
			}
		})

		it("approves a cross-mode delegation whenever subtasks and the override are on", async () => {
			for (const modeSwitchOn of settings) {
				for (const currentMode of modes) {
					for (const targetSlug of targets) {
						const result = await checkAutoApproval({
							state: {
								...baseState,
								alwaysAllowSubtasks: true,
								alwaysAllowCrossModeSubtasks: true,
								alwaysAllowModeSwitch: modeSwitchOn,
							},
							currentMode,
							...newTaskAsk(targetSlug),
						})
						const crossMode = targetSlug === undefined || targetSlug !== currentMode

						if (crossMode) {
							expect(result.decision).toBe("approve")
						}
					}
				}
			}
		})
	})
})
