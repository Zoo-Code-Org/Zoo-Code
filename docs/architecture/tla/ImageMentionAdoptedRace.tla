------------------------- MODULE ImageMentionAdoptedRace -------------------------
\* Source: resolveImageMentions awaits disk policy, validation, and image bytes.
\* Sink: resolveImageMentions appends the image to outgoing attachments.
\* Failure: a newer adopted deny is ignored after an await.
\* Invariants: a read requires an adopted allow; an attachment requires a current allow.
\* Expected: both one-check variants violate the invariant.
\* Cost: safe 9 states; no-policy fault 5; no-read fault 9.
\* Findings: #2999 CodeRabbit 5043971880, 1 added; Task switch is a gap.
\* The message handler binds the Task; this spec models one Task only.
\* ImageMentionPolicyRefresh models disk policy; this model isolates the adopted rule.
\* TLC 2.19 direct: safe passes; both fault variants violate an invariant.

CONSTANTS RecheckAfterPolicy, RecheckAfterRead
VARIABLES phase, adopted, accepted, attached, readWithoutPermission
vars == <<phase, adopted, accepted, attached, readWithoutPermission>>

Init == /\ phase = "start"
        /\ adopted = "allow"
        /\ accepted = FALSE
        /\ attached = FALSE
        /\ readWithoutPermission = FALSE

CheckFirst == /\ phase = "start"
              /\ accepted' = (adopted = "allow")
              /\ phase' = "loading"
              /\ UNCHANGED <<adopted, attached, readWithoutPermission>>

DenyDuringLoad == /\ phase = "loading"
                  /\ adopted' = "deny"
                  /\ UNCHANGED <<phase, accepted, attached, readWithoutPermission>>

\* The loading phase stands for both policy loading and image validation.
FinishLoad == /\ phase = "loading"
              /\ accepted' = (accepted /\ (IF RecheckAfterPolicy THEN adopted = "allow" ELSE TRUE))
              /\ readWithoutPermission' = (accepted' /\ adopted = "deny")
              /\ phase' = "reading"
              /\ UNCHANGED <<adopted, attached>>

DenyDuringRead == /\ phase = "reading"
                  /\ adopted' = "deny"
                  /\ UNCHANGED <<phase, accepted, attached, readWithoutPermission>>

FinishRead == /\ phase = "reading"
              /\ attached' = (accepted /\ (IF RecheckAfterRead THEN adopted = "allow" ELSE TRUE))
              /\ phase' = "done"
              /\ UNCHANGED <<adopted, accepted, readWithoutPermission>>

Next == CheckFirst \/ DenyDuringLoad \/ FinishLoad \/ DenyDuringRead \/ FinishRead
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"start", "loading", "reading", "done"}
          /\ adopted \in {"allow", "deny"}
          /\ accepted \in BOOLEAN
          /\ attached \in BOOLEAN
          /\ readWithoutPermission \in BOOLEAN
ReadRequiresAdoptedRule == ~readWithoutPermission
CurrentAdoptedRuleRequired == (adopted = "deny") => ~attached
=============================================================================
