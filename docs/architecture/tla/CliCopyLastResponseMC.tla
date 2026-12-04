---- MODULE CliCopyLastResponseMC ----
\* Model-checking settings for CliCopyLastResponse.
EXTENDS CliCopyLastResponse

MinOf(S) == CHOOSE i \in S : \A j \in S : i <= j

\* Sabotage: the sink captures the FIRST copyable assistant text.
FirstSel(m) ==
    LET S == { i \in 1..Len(m) : Copyable(m[i]) } IN
    IF S = {} THEN "none" ELSE m[MinOf(S)].text

\* Sabotage: resolutions write the clipboard but emit no toast.
SilentResolve ==
    /\ phase = "resolving"
    /\ phase' = "idle"
    /\ clipboard' = IF pendingText /= "none" THEN pendingText ELSE clipboard
    /\ clipWritten' = IF pendingText /= "none" THEN TRUE ELSE clipWritten
    /\ informed' = informed
    /\ UNCHANGED << msgs, pendingText >>

====
