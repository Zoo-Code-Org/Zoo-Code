---- MODULE ModeRulesWorkspaceBinding ----
\* Source: getWorkspacePath in importModeWithRules and an active-editor switch.
\* Sink: updateCustomMode definition and importRulesFiles rules targets.
\* Failure: preflight, definition, or rules use different workspaces.
\* Invariants: both writes use the workspace selected before preflight.
\* Expect: without a captured target, an editor switch breaks the invariant.
\* Review ratchet: #2994 CodeRabbit persistence finding, 0 covered, 1 added, 0 gaps.
\* Cost: one small interleaving model and one focused import regression.
\* Result: base 9 distinct states pass; NoBind fails after 5 distinct states.

CONSTANT BindWorkspace
VARIABLES active, selected, phase, preflight, definition, rules
vars == <<active, selected, phase, preflight, definition, rules>>

Init ==
    /\ active = "A"
    /\ selected = "none"
    /\ phase = "start"
    /\ preflight = "none"
    /\ definition = "none"
    /\ rules = "none"

Select ==
    /\ phase = "start"
    /\ selected' = active
    /\ phase' = "selected"
    /\ UNCHANGED <<active, preflight, definition, rules>>

Preflight ==
    /\ phase = "selected"
    /\ preflight' = IF BindWorkspace THEN selected ELSE active
    /\ phase' = "checked"
    /\ UNCHANGED <<active, selected, definition, rules>>

Switch ==
    /\ phase \in {"selected", "checked", "mode"}
    /\ active' = IF active = "A" THEN "B" ELSE "A"
    /\ UNCHANGED <<selected, phase, preflight, definition, rules>>

WriteMode ==
    /\ phase = "checked"
    /\ definition' = IF BindWorkspace THEN selected ELSE active
    /\ phase' = "mode"
    /\ UNCHANGED <<active, selected, preflight, rules>>

WriteRules ==
    /\ phase = "mode"
    /\ rules' = IF BindWorkspace THEN selected ELSE active
    /\ phase' = "done"
    /\ UNCHANGED <<active, selected, preflight, definition>>

Next == Select \/ Switch \/ Preflight \/ WriteMode \/ WriteRules
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ active \in {"A", "B"}
    /\ selected \in {"none", "A", "B"}
    /\ phase \in {"start", "selected", "checked", "mode", "done"}
    /\ preflight \in {"none", "A", "B"}
    /\ definition \in {"none", "A", "B"}
    /\ rules \in {"none", "A", "B"}

SameTarget ==
    /\ (preflight # "none" => preflight = selected)
    /\ (definition # "none" => definition = selected)
    /\ (rules # "none" => rules = selected)
====
