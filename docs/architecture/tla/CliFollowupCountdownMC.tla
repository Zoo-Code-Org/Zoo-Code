---- MODULE CliFollowupCountdownMC ----
\* Model-checking settings for CliFollowupCountdown.
EXTENDS CliFollowupCountdown

\* Sabotage: the code before the PR #2851 round-2 fix. Ticks run while the
\* toast hides the row, so the counter can reach zero and submit unseen.
HiddenTick ==
    /\ ~submitted
    /\ IF seconds > 1
       THEN seconds' = seconds - 1 /\ submitted' = FALSE
       ELSE seconds' = 0 /\ submitted' = TRUE
    /\ UNCHANGED hidden

====
