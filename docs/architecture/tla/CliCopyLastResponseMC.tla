---- MODULE CliCopyLastResponseMC ----
\* Model-checking settings for CliCopyLastResponse.
EXTENDS CliCopyLastResponse

MinOf(S) == CHOOSE i \in S : \A j \in S : i <= j

\* Sabotage: the sink captures the FIRST copyable assistant text.
FirstSel(m) ==
    LET S == { i \in 1..Len(m) : Copyable(m[i]) } IN
    IF S = {} THEN "none" ELSE m[MinOf(S)].text

\* Sabotage: the toast shows at the press, before the write settles.
ToastAtPress == Press(TRUE)

\* Sabotage: the write settles but no toast is emitted.
SilentResolve ==
    IF Len(acts) = 0 THEN FALSE
    ELSE \E o \in OutcomeOf(acts[1]) : Settle(1, o, FALSE)

\* Sabotage: the round-1 code. Independent writes settle in any order, so an
\* older capture can be the last write to reach the clipboard.
RaceResolve ==
    \E k \in 1..Len(acts) : \E o \in OutcomeOf(acts[k]) : Settle(k, o, TRUE)

====
