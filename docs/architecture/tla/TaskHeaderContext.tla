---- MODULE TaskHeaderContext ----
EXTENDS Integers

\* Source: useSelectedModel and the TaskHeader expand control.
\* Sink: TaskHeader renders the Condense control.
\* Failure: the expanded header removes Condense when the model window is unavailable.
\* Invariant: Condense stays available in both header states.
\* Expectation: TLC rejects the old expanded gate.
\* Result: TLC passed 6 states and rejected HiddenCondense on CondenseAvailable.
\* Replay: TaskHeader tests failed on undefined, zero, and negative windows before the fix.
\* No new failure. Undefined, zero, and negative windows share the same display rule.
\* PR #3212 finding 1: Condense stays available when the window is unknown.
\* Review ratchet: 0 covered, 1 added, 6 gaps (5 through 9, 18).
\* DOM tests cover metrics and cost. Code review covers alignment, fixtures, types, and docs.
\* Invariants were written after receipt of the review and before the fix.

CONSTANT HideExpandedCondense
VARIABLES window, expanded

WindowKnown == window > 0
ShowCondense == ~(HideExpandedCondense /\ expanded /\ ~WindowKnown)

Init ==
    /\ window \in {-1, 0, 1000}
    /\ expanded \in BOOLEAN

Next == UNCHANGED <<window, expanded>>

CondenseAvailable == ShowCondense
====
