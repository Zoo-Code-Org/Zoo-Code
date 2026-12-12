---- MODULE FollowUpModeSwitch ----
EXTENDS Naturals
\* Source: ChatView.handleSuggestionClickInRow reads the suggestion mode.
\* Source: ChatView.handleSuggestionClickInRow reads alwaysAllowModeSwitch.
\* Sink: ChatView.switchToMode posts one mode message to the host.
\* Failure: a click switches the mode while the toggle is off.
\* Failure: a shift click switches the mode.
\* Failure: a suggestion with no mode switches the mode.
\* Invariant NoSwitchWhenOff: no switch step runs with the toggle off.
\* Invariant ShiftNeverSwitches: no shift click is in the switch paths.
\* Invariant NoModeNoSwitch: no switch step runs with no suggestion mode.
\* Scope: one suggestion, 3 clicks, manual or auto or shift, one toggle.
\* The suggestion mode and the toggle flips are oracles.
\* Expect: fixed holds. ManualBypass fails NoSwitchWhenOff.
\* Expect: ShiftSwitch fails ShiftNeverSwitches.
\* Expect: AutoBypass fails NoSwitchWhenOff. NoMode fails NoModeNoSwitch.
\* Result: fixed passes in 20 states. Each sabotage cfg fails one invariant.
\* Replay: the toggle-off and shift-click tests fail on the old code.
\* Replay: the toggle-on and no-mode tests pass on the old code.
\* Cost: one agent; one corrected model, four sabotage configurations.
\* Review ratchet: covered 0, added 0, gap 0. No review round yet.
\* Property test: ChatView - Follow-up Suggestions toggle cases in ChatView.spec.tsx.
\* This model does not prove the code.
CONSTANTS ManualGate, AutoGate, ShiftGate, NoModeGate
VARIABLES toggle, mode, sent, paths, switchedOff, switchedNoMode
vars == <<toggle, mode, sent, paths, switchedOff, switchedNoMode>>

Landmarks == {"ask", "code"}

Init ==
    /\ toggle \in {"on", "off"}
    /\ mode = "ask"
    /\ sent = 0
    /\ paths = {}
    /\ switchedOff = FALSE
    /\ switchedNoMode = FALSE

FlipToggle ==
    /\ toggle' = IF toggle = "on" THEN "off" ELSE "on"
    /\ UNCHANGED <<mode, sent, paths, switchedOff, switchedNoMode>>

\* HasMode is TRUE for a real mode value. NoModeGate removes the mode check.
\* Gate asks the toggle for manual and auto clicks. Each Gate constant
\* removes one check. A sabotage config sets one constant to TRUE.
HasMode(suggestionMode) == suggestionMode = "code" \/ NoModeGate

Gate(kind) ==
    \/ kind = "manual" /\ (toggle = "on" \/ ManualGate)
    \/ kind = "auto" /\ (toggle = "on" \/ AutoGate)
    \/ kind = "shift" /\ (ShiftGate /\ toggle = "on")

WouldSwitch(kind, suggestionMode) ==
    mode = "ask" /\ HasMode(suggestionMode) /\ Gate(kind)

Click(kind, suggestionMode) ==
    /\ sent < 3
    /\ sent' = sent + 1
    /\ paths' = IF WouldSwitch(kind, suggestionMode)
                THEN paths \union {kind} ELSE paths
    /\ switchedOff' = (switchedOff \/
        (WouldSwitch(kind, suggestionMode) /\ toggle = "off"))
    /\ switchedNoMode' = (switchedNoMode \/
        (WouldSwitch(kind, suggestionMode) /\ suggestionMode = "none"))
    /\ mode' = IF WouldSwitch(kind, suggestionMode) THEN "code" ELSE mode
    /\ UNCHANGED toggle

Next ==
    \/ FlipToggle
    \/ \E kind \in {"manual", "auto", "shift"},
           sm \in {"none", "code"} : Click(kind, sm)
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ toggle \in {"on", "off"}
    /\ mode \in Landmarks
    /\ sent \in 0..3
    /\ paths \subseteq {"manual", "auto", "shift"}
    /\ switchedOff \in BOOLEAN
    /\ switchedNoMode \in BOOLEAN
NoSwitchWhenOff == ~switchedOff
ShiftNeverSwitches == "shift" \notin paths
NoModeNoSwitch == ~switchedNoMode
====
