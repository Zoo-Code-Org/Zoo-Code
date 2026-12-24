------------------------- MODULE ImageMentionPolicyRefresh -------------------------
\* Source: resolveImageMentions loads .rooignore for each image candidate.
\* Sink: image validation and byte read after policy validation.
\* Failure: a policy change or load error exposes the second image.
\* Invariant: the second image is read only after its own valid allow decision.
\* Expected: per-image load passes; one-load fault finds a counterexample.
\* Cost: safe 10 states, one-load fault 9 states. Findings: #2999
\* CodeRabbit and Claude, 0 covered, 2 added, 1 gap (change during image read).

CONSTANT OneLoadPerScan
VARIABLES phase, policy, firstDecision, secondDecision, secondRead

vars == <<phase, policy, firstDecision, secondDecision, secondRead>>

Init == /\ phase = "start"
        /\ policy = "allow"
        /\ firstDecision = "none"
        /\ secondDecision = "none"
        /\ secondRead = FALSE

LoadFirst == /\ phase = "start"
             /\ firstDecision' = policy
             /\ phase' = "firstDone"
             /\ UNCHANGED <<policy, secondDecision, secondRead>>

ChangePolicy == /\ phase = "firstDone"
                /\ policy' \in {"deny", "failed"}
                /\ phase' = "changed"
                /\ UNCHANGED <<firstDecision, secondDecision, secondRead>>

LoadSecond == /\ phase \in {"firstDone", "changed"}
              /\ secondDecision' = IF OneLoadPerScan THEN firstDecision ELSE policy
              /\ phase' = "secondDone"
              /\ UNCHANGED <<policy, firstDecision, secondRead>>

ReadSecond == /\ phase = "secondDone"
              /\ secondRead' = (secondDecision = "allow")
              /\ phase' = "complete"
              /\ UNCHANGED <<policy, firstDecision, secondDecision>>

Next == LoadFirst \/ ChangePolicy \/ LoadSecond \/ ReadSecond
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"start", "firstDone", "changed", "secondDone", "complete"}
          /\ policy \in {"allow", "deny", "failed"}
          /\ firstDecision \in {"none", "allow", "deny", "failed"}
          /\ secondDecision \in {"none", "allow", "deny", "failed"}
          /\ secondRead \in BOOLEAN

CurrentPolicyRequired == (phase = "complete" /\ policy # "allow") => ~secondRead
=====================================================================================
