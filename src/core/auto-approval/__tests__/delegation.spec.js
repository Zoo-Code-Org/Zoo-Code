import { checkAutoApproval } from "..";
import { baseState } from "./fixtures";
// Issue 2906: a `new_task` ask that delegates into another mode is a mode
// switch. The branch that approves it on `alwaysAllowSubtasks` alone must
// also honor `alwaysAllowModeSwitch`. The tests mirror the two invariants of
// docs/architecture/tla/DelegationApproval.tla: `CrossModeApprovalGated` and
// `SameModeApprovalFollowsSubtasks`.
describe("delegation auto-approval", () => {
    // The message `NewTaskTool` sends: the display mode name plus the slug the
    // checker compares. A partial ask carries no slug or an empty one.
    const newTaskAsk = (modeSlug) => ({
        ask: "tool",
        text: JSON.stringify({
            tool: "newTask",
            mode: "Code",
            modeSlug,
            content: "do the thing",
            todos: [],
        }),
    });
    describe("cross-mode delegation (CrossModeApprovalGated)", () => {
        it("asks when subtasks are allowed but mode switching is not", async () => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: false },
                currentMode: "ask",
                ...newTaskAsk("code"),
            });
            expect(result.decision).toBe("ask");
        });
        it("approves when subtasks and mode switching are both allowed", async () => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: true },
                currentMode: "ask",
                ...newTaskAsk("code"),
            });
            expect(result.decision).toBe("approve");
        });
        it.each([true, false])("asks when subtasks are off (mode switch %s)", async (modeSwitch) => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: false, alwaysAllowModeSwitch: modeSwitch },
                currentMode: "ask",
                ...newTaskAsk("code"),
            });
            expect(result.decision).toBe("ask");
        });
        it("asks on a missing or empty target slug unless both settings allow the ask", async () => {
            for (const modeSlug of [undefined, ""]) {
                const ungated = await checkAutoApproval({
                    state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: false },
                    currentMode: "ask",
                    ...newTaskAsk(modeSlug),
                });
                expect(ungated.decision).toBe("ask");
                const gated = await checkAutoApproval({
                    state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: true },
                    currentMode: "ask",
                    ...newTaskAsk(modeSlug),
                });
                expect(gated.decision).toBe("approve");
            }
        });
        it("treats an omitted current mode as cross-mode (fail-closed)", async () => {
            for (const modeSlug of ["code", undefined, ""]) {
                const ungated = await checkAutoApproval({
                    state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: false },
                    ...newTaskAsk(modeSlug),
                });
                expect(ungated.decision).toBe("ask");
            }
            const gated = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: true },
                ...newTaskAsk("code"),
            });
            expect(gated.decision).toBe("approve");
        });
    });
    describe("same-mode delegation (SameModeApprovalFollowsSubtasks)", () => {
        it("approves on the subtask setting alone, without mode switching", async () => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: false },
                currentMode: "code",
                ...newTaskAsk("code"),
            });
            expect(result.decision).toBe("approve");
        });
        it("asks when the subtask setting is off", async () => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: false, alwaysAllowModeSwitch: true },
                currentMode: "code",
                ...newTaskAsk("code"),
            });
            expect(result.decision).toBe("ask");
        });
    });
    describe("neighbors stay on their own settings", () => {
        it("keeps finishTask on the subtask setting alone", async () => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowSubtasks: true, alwaysAllowModeSwitch: false },
                currentMode: "code",
                ask: "tool",
                text: JSON.stringify({ tool: "finishTask" }),
            });
            expect(result.decision).toBe("approve");
        });
        it("keeps switchMode on the mode-switch setting", async () => {
            const result = await checkAutoApproval({
                state: { ...baseState, alwaysAllowModeSwitch: true, alwaysAllowSubtasks: false },
                currentMode: "code",
                ask: "tool",
                text: JSON.stringify({ tool: "switchMode", mode: "ask" }),
            });
            expect(result.decision).toBe("approve");
        });
    });
    describe("property: the whole input domain of DelegationApproval.tla", () => {
        const settings = [true, false];
        const modes = ["ask", "code"];
        const targets = [...modes, undefined];
        it("approves a cross-mode delegation only when mode switching is on", async () => {
            for (const subtasksOn of settings) {
                for (const modeSwitchOn of settings) {
                    for (const currentMode of modes) {
                        for (const targetSlug of targets) {
                            const result = await checkAutoApproval({
                                state: {
                                    ...baseState,
                                    alwaysAllowSubtasks: subtasksOn,
                                    alwaysAllowModeSwitch: modeSwitchOn,
                                },
                                currentMode,
                                ...newTaskAsk(targetSlug),
                            });
                            const crossMode = targetSlug === undefined || targetSlug !== currentMode;
                            if (result.decision === "approve" && crossMode) {
                                expect(modeSwitchOn).toBe(true);
                            }
                        }
                    }
                }
            }
        });
        it("approves a same-mode delegation whenever subtasks are on", async () => {
            for (const subtasksOn of settings) {
                for (const modeSwitchOn of settings) {
                    for (const currentMode of modes) {
                        for (const targetSlug of targets) {
                            const result = await checkAutoApproval({
                                state: {
                                    ...baseState,
                                    alwaysAllowSubtasks: subtasksOn,
                                    alwaysAllowModeSwitch: modeSwitchOn,
                                },
                                currentMode,
                                ...newTaskAsk(targetSlug),
                            });
                            const crossMode = targetSlug === undefined || targetSlug !== currentMode;
                            if (subtasksOn && !crossMode) {
                                expect(result.decision).toBe("approve");
                            }
                        }
                    }
                }
            }
        });
    });
});
//# sourceMappingURL=delegation.spec.js.map