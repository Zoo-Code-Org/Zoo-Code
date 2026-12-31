---- MODULE DelegationApproval ----
\* Models the new_task auto-approve decision of issues 2906 and 3196.
\* Source: the settings alwaysAllowSubtasks and alwaysAllowCrossModeSubtasks,
\* plus alwaysAllowModeSwitch, which the #2919 rule read but the #3196 rule no
\* longer consults here (it governs switch_mode alone). Readers:
\* checkAutoApproval, via the state snapshot from ClineProvider.getState.
\* Sink: the ["newTask", "finishTask"] branch of checkAutoApproval. It approves
\* on alwaysAllowSubtasks alone and never consults the other two settings.
\* Failure 1 (invariant CrossModeApprovalGated): a delegation into a mode other
\* than the task's current mode, or with an unknown target mode, is
\* auto-approved without the cross-mode override.
\* Failure 2 (invariant SameModeApprovalFollowsSubtasks): the fix must not
\* over-block a same-mode delegation that the subtask setting allows.
\* Failure 3 (invariant OverrideOnApprovesCrossMode): the #2919 coupling must
\* not come back - with subtasks and the override on, a cross-mode delegation
\* is approved again, and the mode-switch setting stays out of the rule.
\* The decision models the #3196 rule: approve a new_task ask when subtasks
\* are allowed, plus the cross-mode override when the target mode differs from
\* the current mode.
\* finishTask has no target mode and keeps the subtasks-only rule; it is
\* outside this model.
\* Inputs: three settings, the current mode slug, and the target mode slug
\* carried by the message (modeSlug; absent or empty for a streaming partial).
\* Two built-in slugs stand for the restricted-to-privileged hop of the issue.
\* Oracle: Decision is the one operator the sabotage cfgs override, and
\* FixedDecision is the fixed code. Each cfg runs on DelegationApprovalMC.tla;
\* the MC module holds the sabotage operators.
\* Expected finding: the NoOverrideGate variant drops the override conjunct
\* and reproduces the #2906 escalation. The The2919Rule variant restores the
\* old coupling and must fail OverrideOnApprovesCrossMode only, because the
\* coupling asked for a cross-mode delegation that #3196 approves.
\* Result (TLC 2.19 via tla2tools 1.8.0, Java 21): the base config passes with
\* 96 distinct states. NoOverrideGate violates CrossModeApprovalGated on the
\* trace subtasks=TRUE, override=FALSE, currentMode="ask", targetSlug="code",
\* decision="approve" - the issue's delegation. The2919Rule violates
\* OverrideOnApprovesCrossMode only, on subtasks=TRUE, override=TRUE,
\* modeSwitch=FALSE, currentMode="ask", targetSlug="code", decision="ask".
\* No new defect beyond issue 3196 was found.
\* The replay and delegation.spec.ts carry the claim about the code; this
\* model carries the claim about the rule.
\* Cost: TLC runs the three configs in about 6 seconds. Agent time is not
\* measured.
\* Ratchet (issue 3196): 0 covered, 2 added (OverrideOnApprovesCrossMode; the
\* NoOverrideGate sabotage replaced the NoModeSwitchGate one), 1 gap carried.
\* Gap: the modeled domain holds the current mode always, so it cannot express
\* a caller that omits the mode. The code treats an unknown current mode as
\* cross-mode (fail-closed), and delegation.spec.ts pins that polarity.

EXTENDS Naturals

CONSTANT Decision(_, _, _, _, _)

VARIABLES subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, decision
vars == <<subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, decision>>

\* Built-in slugs of the issue: `ask` delegates into `code`.
Modes == {"ask", "code"}

\* The message slug: a real slug, or none when the ask carries no usable one.
NoSlug == "none"

\* A delegation is cross-mode when the target is another mode, or when the
\* message names no target the checker can compare.
CrossMode ==
             \/ targetSlug = NoSlug
             \/ targetSlug /= currentMode

\* The #3196 code: subtasks allow the ask; a cross-mode delegation also
\* needs the cross-mode override. The mode-switch setting is out of the rule.
FixedDecision(sub, ovr, sw, cur, tgt) ==
    IF tgt = NoSlug \/ tgt /= cur
        THEN IF sub /\ ovr THEN "approve" ELSE "ask"
        ELSE IF sub THEN "approve" ELSE "ask"

\* One decision per input state; the inputs never change after Init.
Init ==
        /\ subtasksOn \in BOOLEAN
        /\ overrideOn \in BOOLEAN
        /\ modeSwitchOn \in BOOLEAN
        /\ currentMode \in Modes
        /\ targetSlug \in Modes \cup {NoSlug}
        /\ decision = "none"

Decide ==
          /\ decision' = Decision(subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug)
          /\ UNCHANGED <<subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug>>

Next ==
          \/ Decide

Spec == Init /\ [][Next]_vars

TypeOK ==
          /\ subtasksOn \in BOOLEAN
          /\ overrideOn \in BOOLEAN
          /\ modeSwitchOn \in BOOLEAN
          /\ currentMode \in Modes
          /\ targetSlug \in Modes \cup {NoSlug}
          /\ decision \in {"approve", "ask", "none"}

\* Failure 1: no approval of a cross-mode delegation without the override.
CrossModeApprovalGated ==
    (decision = "approve" /\ CrossMode) => subtasksOn /\ overrideOn

\* Failure 2: a same-mode delegation follows the subtask setting alone.
\* Initial states carry no decision, so the claim speaks of decided states.
SameModeApprovalFollowsSubtasks ==
    (decision # "none" /\ subtasksOn /\ ~CrossMode) => decision = "approve"

\* Failure 3: with subtasks and the override on, a cross-mode delegation is
\* approved; the mode-switch setting cannot block it.
OverrideOnApprovesCrossMode ==
    (decision # "none" /\ subtasksOn /\ overrideOn /\ CrossMode) => decision = "approve"

====
