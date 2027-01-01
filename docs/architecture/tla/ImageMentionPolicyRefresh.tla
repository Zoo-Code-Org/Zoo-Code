------------------------- MODULE ImageMentionPolicyRefresh -------------------------
\* Source: resolveImageMentions loads .rooignore for each image candidate.
\* Sink: image validation and byte read after policy validation.
\* Failure: a policy change, load error, or adopted Task deny exposes an image.
\* Invariant: the image is read only after both policies allow it.
\* Expected: one-load and snapshot-only faults find counterexamples.
\* Cost: safe 20 states; one-load fault 17; adopted-guard fault 16.
\* Findings: #2999 CodeRabbit and Claude, 0 covered, 3 added,
\* 1 gap (change during image read).

CONSTANTS OneLoadPerScan, SkipAdoptedGuard
VARIABLES phase, policy, adoptedPolicy, firstDecision, secondDecision, secondRead

vars == <<phase, policy, adoptedPolicy, firstDecision, secondDecision, secondRead>>

Init == /\ phase = "start"
        /\ policy = "allow"
        /\ adoptedPolicy \in {"allow", "deny"}
        /\ firstDecision = "none"
        /\ secondDecision = "none"
        /\ secondRead = FALSE

LoadFirst == /\ phase = "start"
             /\ firstDecision' = policy
             /\ phase' = "firstDone"
             /\ UNCHANGED <<policy, adoptedPolicy, secondDecision, secondRead>>

ChangePolicy == /\ phase = "firstDone"
                /\ policy' \in {"deny", "failed"}
                /\ phase' = "changed"
                /\ UNCHANGED <<adoptedPolicy, firstDecision, secondDecision, secondRead>>

LoadSecond == /\ phase \in {"firstDone", "changed"}
              /\ secondDecision' = IF OneLoadPerScan THEN firstDecision ELSE policy
              /\ phase' = "secondDone"
              /\ UNCHANGED <<policy, adoptedPolicy, firstDecision, secondRead>>

ReadSecond == /\ phase = "secondDone"
              /\ secondRead' = (secondDecision = "allow" /\ (adoptedPolicy = "allow" \/ SkipAdoptedGuard))
              /\ phase' = "complete"
              /\ UNCHANGED <<policy, adoptedPolicy, firstDecision, secondDecision>>

Next == LoadFirst \/ ChangePolicy \/ LoadSecond \/ ReadSecond
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"start", "firstDone", "changed", "secondDone", "complete"}
          /\ policy \in {"allow", "deny", "failed"}
          /\ adoptedPolicy \in {"allow", "deny"}
          /\ firstDecision \in {"none", "allow", "deny", "failed"}
          /\ secondDecision \in {"none", "allow", "deny", "failed"}
          /\ secondRead \in BOOLEAN

CurrentPolicyRequired == (phase = "complete" /\ policy # "allow") => ~secondRead
AdoptedPolicyRequired == (adoptedPolicy = "deny") => ~secondRead
=====================================================================================
