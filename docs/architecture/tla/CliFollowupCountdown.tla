---- MODULE CliFollowupCountdown ----
\* Models the CLI TUI followup auto-accept countdown.
\* Code: useFollowupCountdown in apps/cli/src/ui/hooks/useFollowupCountdown.ts
\* ticks a store counter each second and calls onAutoSubmit with the first
\* suggestion when the counter reaches 1. App renders the counter in the hint
\* row of the suggestion list and passes paused = (a toast is on screen), so a
\* toast that replaces the row holds the counter.
\* Source: the toast that hides the hint row. Sink: the onAutoSubmit call.
\* Failure: the counter reaches zero while the toast hides its row, so a
\* suggestion is submitted that the user never saw (PR #2851 round 2).
\* Invariant NoHiddenSubmit: no reachable state has submitted = TRUE while the
\* row is hidden. The fixed Tick holds the counter while the row is hidden.
\* Run each config on CliFollowupCountdownMC.tla. The MC module holds the
\* sabotage operator HiddenTick.
\* Expected before the run: the base config passes; Hidden fails
\* NoHiddenSubmit.
\* Result: base passed in 7 distinct states. Hidden violated NoHiddenSubmit
\* (8-state search) on the trace: tick to 1, the row hides, the counter
\* submits while hidden. No false alarms.
\* Not modeled: cancelCountdown (user navigation cancels the countdown; it
\* cannot produce a hidden submit), the 60 s start value (scaled to
\* MaxSeconds), the toast duration (the row hides for any positive time), and
\* custom-input mode (the hook clears the counter there; no submit path).
\* Cost: under 1 second for both cfgs.
\* Review ratchet (PR #2851 round 2, thread PRRT_kwDOSK-bwM7AEJFD):
\* 1 added (NoHiddenSubmit + the paused Tick; tests in App.test.tsx run the
\* real hook with fake timers).

EXTENDS Naturals

CONSTANT MaxSeconds

VARIABLES seconds, hidden, submitted

Init ==
    /\ seconds = MaxSeconds
    /\ hidden = FALSE
    /\ submitted = FALSE

\* One countdown tick. A tick with the row hidden holds the counter; the
\* counter can only fall and submit while the user can see it.
HoldTick ==
    /\ ~submitted
    /\ hidden
    /\ UNCHANGED <<seconds, submitted, hidden>>

CountTick ==
    /\ ~submitted
    /\ ~hidden
    /\ seconds > 1
    /\ seconds' = seconds - 1
    /\ UNCHANGED <<hidden, submitted>>

\* The counter reached 1 on a visible row: submit the first suggestion.
SubmitTick ==
    /\ ~submitted
    /\ ~hidden
    /\ seconds <= 1
    /\ seconds' = 0
    /\ submitted' = TRUE
    /\ UNCHANGED hidden

Tick == HoldTick \/ CountTick \/ SubmitTick

\* A toast replaces the hint row; after a submit the view closes, so no new
\* toast can hide a live row.
HideRow ==
    /\ ~submitted
    /\ ~hidden
    /\ hidden' = TRUE
    /\ UNCHANGED <<seconds, submitted>>

ShowRow ==
    /\ hidden
    /\ hidden' = FALSE
    /\ UNCHANGED <<seconds, submitted>>

Next == Tick \/ HideRow \/ ShowRow

Spec == Init /\ [][Next]_<<seconds, hidden, submitted>>

TypeOK ==
    /\ seconds \in 0..MaxSeconds
    /\ hidden \in BOOLEAN
    /\ submitted \in BOOLEAN

\* No suggestion is submitted while the toast hides the countdown row.
NoHiddenSubmit == ~(submitted /\ hidden)

====
