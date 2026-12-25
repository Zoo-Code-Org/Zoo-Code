---- MODULE ListLimitVisibility ----
\* Source: listFiles receives a capped ripgrep file list and a top-level link.
\* Sink: formatAndCombineResults returns the capped tool listing.
\* Failure: a full file list hides an allowed top-level link name.
\* Expectation: reserving a place keeps the name visible; the fault fails.
\* Cost: the safe config checked 12 states; the fault failed in 12 states.
\* Finding: Claude #3052 found a hidden link at the cap; the fault repeats it.
\* Limit: the ignore decision is an oracle. Filesystem tests check real names.
EXTENDS Naturals
CONSTANT KeepTopLink
VARIABLES phase, fileCount, linkAllowed, selectedFiles, linkShown
vars == <<phase, fileCount, linkAllowed, selectedFiles, linkShown>>

Limit == 2
IncludeLink == linkAllowed /\ (KeepTopLink \/ fileCount < Limit)

Init == /\ phase = "start"
        /\ fileCount \in 0..Limit
        /\ linkAllowed \in BOOLEAN
        /\ selectedFiles = 0
        /\ linkShown = FALSE

Assemble == /\ phase = "start"
            /\ phase' = "done"
            /\ selectedFiles' = IF IncludeLink /\ fileCount = Limit THEN Limit - 1 ELSE fileCount
            /\ linkShown' = IncludeLink
            /\ UNCHANGED <<fileCount, linkAllowed>>

Next == Assemble
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"start", "done"}
          /\ fileCount \in 0..Limit
          /\ linkAllowed \in BOOLEAN
          /\ selectedFiles \in 0..Limit
          /\ linkShown \in BOOLEAN
          /\ selectedFiles + (IF linkShown THEN 1 ELSE 0) <= Limit
AllowedTopLinkVisible == phase = "done" /\ linkAllowed => linkShown
IgnoredTopLinkHidden == ~linkAllowed => ~linkShown
====
