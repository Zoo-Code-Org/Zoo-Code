---- MODULE DelegationApproval ----
(* Issue 2906: `new_task` auto-approves a cross-mode delegation when Mode
   auto-approve is off. Source: the settings `alwaysAllowSubtasks` and
   `alwaysAllowModeSwitch` (readers in `checkAutoApproval` via the state
   snapshot from `ClineProvider.getState`), and the delegation ask built by
   `NewTaskTool.execute` / `NewTaskTool.handlePartial`. Sink: the
   `["newTask", "finishTask"]` branch of `checkAutoApproval`, which approves
   on `alwaysAllowSubtasks` alone and never consults `alwaysAllowModeSwitch`.
   Failure 1 (invariant `CrossModeApprovalGated`): a delegation into a mode
   different from the task's current mode, or with an unknown target mode,
   is auto-approved while the mode-switch setting is off. Failure 2
   (invariant `SameModeApprovalFollowsSubtasks`): the fix must not
   over-block a same-mode delegation that the subtask setting allows.
   The decision models the fixed rule: approve a `new_task` ask only when
   subtasks are allowed, and additionally the mode-switch setting when the
   target mode differs from the current mode. `finishTask` has no target
   mode and keeps the subtasks-only rule; it is outside this model.
   Inputs: two settings, the current mode slug, and the target mode slug
   carried by the message (`modeSlug`; absent or empty for a streaming
   partial). Two built-in slugs stand for the restricted-to-privileged hop
   of the issue. Oracle: `Decision` is the one operator the sabotage cfgs
   override; `FixedDecision` is the fixed code. Expected finding: the
   `NoModeSwitchGate` variant drops the mode-switch conjunct and reproduces
   the issue — its counterexample is the defect, because the unfixed code
   approves exactly as `UngatedDecision`. The `OverBlock` variant adds the
   mode-switch requirement to same-mode asks and must fail
   `SameModeApprovalFollowsSubtasks` only.
   Result (TLC 2.19, Java 21, tla2tools 1.7.4): the base config passes with
   48 distinct states. `NoModeSwitchGate` violates `CrossModeApprovalGated`
   on the trace subtasks=TRUE, modeSwitch=FALSE, currentMode="ask",
   targetSlug="code", decision="approve" — the issue's delegation. That
   trace is the reproduction of the unfixed rule. `OverBlock` violates
   `SameModeApprovalFollowsSubtasks` only. No new defect beyond issue 2906
   was found. The replay and `delegation.spec.ts` carry the claim about the
   code; this model carries the claim about the rule.
   Ratchet: 0 covered, 0 added, 1 gap (first version). Gap: the modeled
   domain holds the current mode always, so it cannot express a caller that
   omits the mode. The code treats an unknown current mode as cross-mode
   (fail-closed), and `delegation.spec.ts` pins that polarity. *)
EXTENDS Naturals

CONSTANT Decision(_, _, _, _)

VARIABLES subtasksOn, modeSwitchOn, currentMode, targetSlug, decision
vars == <<subtasksOn, modeSwitchOn, currentMode, targetSlug, decision>>

\* Built-in slugs of the issue: `ask` delegates into `code`.
Modes == {"ask", "code"}

\* The message slug: a real slug, or none when the ask carries no usable one.
NoSlug == "none"

\* A delegation is cross-mode when the target is another mode, or when the
\* message names no target the checker can compare.
CrossMode == \/ targetSlug = NoSlug
             \/ targetSlug /= currentMode

\* The fixed code: subtasks allow the ask; a cross-mode delegation also
\* needs the mode-switch setting.
FixedDecision(sub, sw, cur, tgt) ==
    IF tgt = NoSlug \/ tgt /= cur
        THEN IF sub /\ sw THEN "approve" ELSE "ask"
        ELSE IF sub THEN "approve" ELSE "ask"

\* Sabotage 1: the unfixed code. Subtasks alone approve any delegation.
UngatedDecision(sub, sw, cur, tgt) ==
    IF sub THEN "approve" ELSE "ask"

\* Sabotage 2: over-blocking. Every delegation needs both settings.
OverBlockingDecision(sub, sw, cur, tgt) ==
    IF sub /\ sw THEN "approve" ELSE "ask"

\* One decision per input state; the inputs never change after Init.
Init == /\ subtasksOn \in BOOLEAN
        /\ modeSwitchOn \in BOOLEAN
        /\ currentMode \in Modes
        /\ targetSlug \in Modes \cup {NoSlug}
        /\ decision = "none"

Decide == /\ decision' = Decision(subtasksOn, modeSwitchOn, currentMode, targetSlug)
          /\ UNCHANGED <<subtasksOn, modeSwitchOn, currentMode, targetSlug>>

Next == Decide

Spec == Init /\ [][Next]_vars

TypeOK == /\ subtasksOn \in BOOLEAN
          /\ modeSwitchOn \in BOOLEAN
          /\ currentMode \in Modes
          /\ targetSlug \in Modes \cup {NoSlug}
          /\ decision \in {"approve", "ask", "none"}

\* Failure 1: no approval of a cross-mode delegation without the switch.
CrossModeApprovalGated == ~(decision = "approve" /\ CrossMode /\ ~modeSwitchOn)

\* Failure 2: a same-mode delegation follows the subtask setting alone.
\* Initial states carry no decision, so the claim speaks of decided states.
SameModeApprovalFollowsSubtasks ==
    (decision # "none" /\ subtasksOn /\ ~CrossMode) => decision = "approve"

====
