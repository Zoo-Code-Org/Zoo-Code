---- MODULE FollowUpModeSwitch ----
EXTENDS Naturals
\* Source: ChatView.handleSuggestionClickInRow reads the suggestion mode.
\* Source: ChatView.handleSuggestionClickInRow reads alwaysAllowModeSwitch.
\* Source: checkAutoApproval returns only the answer for a follow-up timer.
\* Sink: ChatView.switchToMode posts one mode message to the host.
\* Sink: Task.handleWebviewAskResponse records the timer answer. No switch.
\* Failure: a click switches the mode while the toggle is off.
\* Failure: a shift click switches the mode.
\* Failure: a suggestion with no mode switches the mode.
\* Failure: the auto-approval timer switches the mode.
\* Invariant NoSwitchWhenOff: no switch step runs with toggle off.
\* Invariant ShiftNeverSwitches: no shift click is in the switch paths.
\* Invariant NoModeNoSwitch: no switch step runs with no suggestion mode.
\* Invariant TimerNeverSwitches: no timer response is in switch paths.
\* Scope: one suggestion, 3 responses, manual or shift click or host timer.
\* The suggestion mode and the toggle flips are oracles.
\* Expect: fixed passes. ManualBypass fails NoSwitchWhenOff.
\* Expect: ShiftSwitch fails ShiftNeverSwitches. NoMode fails NoModeNoSwitch.
\* Expect: TimerSwitch fails TimerNeverSwitches.
\* Result: fixed passes in 14 states. Each sabotage cfg fails its invariant.
\* Replay: the toggle-off and shift-click tests fail on the old code.
\* Replay: the toggle-on and no-mode tests pass on the old code.
\* Cost: one agent; one corrected model, four sabotage configurations.
\* Review ratchet: covered 0, added 1, gap 0.
\* Added: TimerNeverSwitches. PR #2938, comment 4896411819.
\* Property test: ChatView toggle cases. Timer case in followup.spec.ts.
\* This model does not prove the code.
CONSTANTS ManualGate, ShiftGate, NoModeGate, TimerGate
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
HasMode(suggestionMode) == suggestionMode = "code" \/ NoModeGate

\* Gate asks the toggle for clicks. Each gate constant removes one check.
\* A sabotage config sets one constant to TRUE.
Gate(kind) ==
    \/ kind = "manual" /\ (toggle = "on" \/ ManualGate)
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

\* The timer path is separate. checkAutoApproval returns only the answer.
\* handleWebviewAskResponse records it. No code calls switchToMode here.
\* TimerGate TRUE sabotages this rule. The sabotage sends the timer
\* response through the click switch logic.
TimerWouldSwitch(suggestionMode) ==
    TimerGate /\ toggle = "on" /\ mode = "ask" /\ HasMode(suggestionMode)

TimerResponse(suggestionMode) ==
    /\ sent < 3
    /\ sent' = sent + 1
    /\ paths' = IF TimerWouldSwitch(suggestionMode)
                THEN paths \union {"timer"} ELSE paths
    /\ switchedOff' = (switchedOff \/
        (TimerWouldSwitch(suggestionMode) /\ toggle = "off"))
    /\ switchedNoMode' = (switchedNoMode \/
        (TimerWouldSwitch(suggestionMode) /\ suggestionMode = "none"))
    /\ mode' = IF TimerWouldSwitch(suggestionMode) THEN "code" ELSE mode
    /\ UNCHANGED toggle

Next ==
    \/ FlipToggle
    \/ \E kind \in {"manual", "shift"},
           sm \in {"none", "code"} : Click(kind, sm)
    \/ \E sm \in {"none", "code"} : TimerResponse(sm)
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ toggle \in {"on", "off"}
    /\ mode \in Landmarks
    /\ sent \in 0..3
    /\ paths \subseteq {"manual", "shift", "timer"}
    /\ switchedOff \in BOOLEAN
    /\ switchedNoMode \in BOOLEAN
NoSwitchWhenOff == ~switchedOff
ShiftNeverSwitches == "shift" \notin paths
NoModeNoSwitch == ~switchedNoMode
TimerNeverSwitches == "timer" \notin paths
====
