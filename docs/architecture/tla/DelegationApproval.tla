---- MODULE DelegationApproval ----
\* Models the new_task auto-approve decision of issues 2906 and 3196.
\* Source: the settings alwaysAllowSubtasks and alwaysAllowCrossModeSubtasks,
\* plus alwaysAllowModeSwitch, which the #2919 rule read but the #3196 rule no
\* longer consults here (it governs switch_mode alone). Readers:
\* checkAutoApproval, via the state snapshot from ClineProvider.getState.
\* Decision sink: the newTask branch of checkAutoApproval.
\* Save source: the cross-mode checkbox in AutoApproveSettings.
\* Save sink: the updateSettings payload in SettingsView.handleSubmit.
\* Launch sink: NewTaskTool.execute calls delegateParentAndOpenChild
\* after Task.ask returns approval. This model stops before user input.
\* Failure 1 (invariant CrossModeApprovalGated): a delegation into a mode other
\* than the task's current mode, or with an unknown target mode, is
\* auto-approved without the cross-mode override.
\* Failure 2 (invariant SameModeApprovalFollowsSubtasks): the fix must not
\* over-block a same-mode delegation that the subtask setting allows.
\* Failure 3 (invariant OverrideOnApprovesCrossMode): the #2919 coupling must
\* not come back - with subtasks and the override on, a cross-mode delegation
\* is approved again, and the mode-switch setting stays out of the rule.
\* Failure 4: Save drops the cached override or resets it to its default.
\* Failure 5: a cross-mode child starts while its ask needs user approval.
\* The decision models the #3196 rule: approve a new_task ask when subtasks
\* are allowed, plus the cross-mode override when the target mode differs from
\* the current mode.
\* finishTask has no target mode and keeps the subtasks-only rule; it is
\* outside this model.
\* Inputs: three settings, the current mode slug, and the target mode slug
\* carried by the message (modeSlug; absent or empty for a streaming partial).
\* Two built-in slugs stand for the restricted-to-privileged hop of the issue.
\* Each sabotage config replaces one of Decision, SaveOverride, CanLaunch, or Present.
\* DelegationApprovalMC.tla defines the sabotage operators.
\* Expected: the restored OverBlock variant rejects a same-mode ask.
\* DroppedSave loses the enabled value. EarlyLaunch starts before consent.
\* The #2919 rule can both approve without the override and block with it.
\* TLC result: 160 distinct states in the base run. All six variants fail.
\* DroppedSave fails SaveKeepsOverride. EarlyLaunch fails
\* CrossModeLaunchNeedsApproval. OverBlock fails SameModeApprovalFollowsSubtasks.
\* NoOverrideGate and The2919RuleAllows fail CrossModeApprovalGated.
\* The2919Rule fails OverrideOnApprovesCrossMode.
\* No new defect was found. SettingsView.spec.tsx checks the Save payload.
\* ask-current-mode.spec.ts checks the pending ask and the child launch.
\* Each variant also failed its matching test when replayed on the code.
\* The #2919 replay failed both cross-mode approval tests.
\* Cost: seven TLC runs took about four seconds. Agent time was not measured.
\* Review ratchet (PR #3231, review items 1-12): 3 covered, 2 added, 7 gaps.
\* Added: SaveKeepsOverride (#1) and CrossModeLaunchNeedsApproval (#2).
\* Covered: same-mode over-blocking (#4) and both #2919 failures (#5).
\* Covered: the old rule allows cross-mode approval for some upgrades (#3).
\* Gaps: the model cannot check source and sink wording (#6-7), setting IDs,
\* translations, visual baselines, or GitHub issue tracking (#8-12).
\* Prior gap: the model assumes Auto-approve is on and the current mode is known.
\* delegation.spec.ts checks the unknown-mode case.

\* PR #3231 UI review. Source: the saved approval settings and the Subtasks toggle.
\* Sinks: AutoApproveSettings registration and AutoApproveDropdown status.
\* Failure 6: users cannot find the override when Subtasks is off.
\* Failure 7: chat shows automatic approval when the runtime asks.
\* Expected: hiding the setting or omitting the master switch fails a check.
\* TLC result: 160 base states. HiddenSetting fails OverrideStaysFindable.
\* StatusWithoutMasterSwitch fails ChatStatusFollowsDecision.
\* The six previous variants still fail. The nine runs took about five seconds.
\* The UX review added two invariants. Focus, layout and wording are gaps.
\* SettingsView.spec.tsx checks search. AutoApproveDropdown.spec.tsx checks status.
\* Both tests failed when the matching UI change was replayed on the code.
\* Scope: the model checks availability and status, with no layout or focus.

CONSTANTS Decision(_, _, _, _, _), SaveOverride(_), CanLaunch(_), Present(_, _, _)

VARIABLES subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, decision, savedOverride, childStarted
vars == <<subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, decision, savedOverride, childStarted>>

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

\* overrideOn represents the effective reader value or the buffered Save input.
\* Save is a separate trace from delegation. It does not change a pending ask.
FixedSave(value) == IF value THEN "on" ELSE "off"
FixedCanLaunch(result) == result = "approve"

\* Each trace checks one entry point. Inputs stay fixed after Init.
Init ==
        /\ subtasksOn \in BOOLEAN
        /\ overrideOn \in BOOLEAN
        /\ modeSwitchOn \in BOOLEAN
        /\ currentMode \in Modes
        /\ targetSlug \in Modes \cup {NoSlug}
        /\ decision = "none"
        /\ savedOverride = "none"
        /\ childStarted = FALSE

Decide ==
          /\ decision = "none"
          /\ savedOverride = "none"
          /\ decision' = Decision(subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug)
          /\ UNCHANGED <<subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, savedOverride, childStarted>>

Save ==
        /\ decision = "none"
        /\ savedOverride = "none"
        /\ savedOverride' = SaveOverride(overrideOn)
        /\ UNCHANGED <<subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, decision, childStarted>>

Launch ==
          /\ decision # "none"
          /\ CanLaunch(decision)
          /\ childStarted' = TRUE
          /\ UNCHANGED <<subtasksOn, overrideOn, modeSwitchOn, currentMode, targetSlug, decision, savedOverride>>

Next == Decide \/ Save \/ Launch

Spec == Init /\ [][Next]_vars

TypeOK ==
          /\ subtasksOn \in BOOLEAN
          /\ overrideOn \in BOOLEAN
          /\ modeSwitchOn \in BOOLEAN
          /\ currentMode \in Modes
          /\ targetSlug \in Modes \cup {NoSlug}
          /\ decision \in {"approve", "ask", "none"}
          /\ savedOverride \in {"off", "on", "none"}
          /\ childStarted \in BOOLEAN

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

SaveKeepsOverride ==
    savedOverride # "none" => (savedOverride = "on") = overrideOn

CrossModeLaunchNeedsApproval ==
    (childStarted /\ CrossMode) => decision = "approve" /\ subtasksOn /\ overrideOn

\* The panel stays searchable while the checkbox is unavailable.
FixedPresentation(master, sub, ovr) ==
    [findable |-> TRUE, editable |-> sub, autoApproved |-> master /\ sub /\ ovr]

OverrideStaysFindable ==
    \A master \in BOOLEAN:
        LET ui == Present(master, subtasksOn, overrideOn)
        IN ui.findable /\ ui.editable = subtasksOn

ChatStatusFollowsDecision ==
    (CrossMode /\ decision # "none") =>
        \A master \in BOOLEAN:
            Present(master, subtasksOn, overrideOn).autoApproved = (master /\ decision = "approve")

====
