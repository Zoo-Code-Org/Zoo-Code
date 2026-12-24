---- MODULE ProjectRuleNotice ----
\* Source: Task.attemptApiRequest builds a prompt and collects rule read failures.
\* Sink: Task.attemptApiRequest emits a warning before api.createMessage.
\* Failure: the initial prompt silently omits a rejected project rule.
\* Invariant: a request with a rejected rule warns before model send.
\* Prior expectation: CollectInitial = FALSE violates NoticeBeforeSend.
\* Cost: two requests, 22 states pass; initial fault fails at 10 states;
\* later-collection fault fails at 21 states. Tests replay both failures.
\* Findings: #3005 Claude reviews, zero covered, two added, zero gaps.
\* Limit: a rule failure is an oracle; this does not model filesystem reads.
EXTENDS Naturals
CONSTANTS CollectInitial, CollectLater
VARIABLES phase, refresh, rejected, collected, warned
vars == <<phase, refresh, rejected, collected, warned>>

Init == /\ phase = "start" /\ refresh \in BOOLEAN /\ rejected \in BOOLEAN
        /\ collected = FALSE /\ warned = FALSE
Build == /\ phase = "start" /\ phase' = "prompt"
         /\ collected' = (refresh \/ CollectInitial)
         /\ UNCHANGED <<refresh, rejected, warned>>
Warn == /\ phase = "prompt" /\ rejected /\ collected
        /\ phase' = "noticed" /\ warned' = TRUE
        /\ UNCHANGED <<refresh, rejected, collected>>
Send == /\ phase \in {"prompt", "noticed"}
        /\ (~rejected \/ ~collected \/ warned)
        /\ phase' = "sent"
        /\ UNCHANGED <<refresh, rejected, collected, warned>>
NextRequest == /\ phase = "sent" /\ phase' = "prompt2"
               /\ collected' = CollectLater
               /\ UNCHANGED <<refresh, rejected, warned>>
Advance2 == /\ phase = "prompt2"
            /\ phase' = IF rejected /\ ~collected THEN "failed" ELSE "sent2"
            /\ UNCHANGED <<refresh, rejected, collected, warned>>
Next == Build \/ Warn \/ Send \/ NextRequest \/ Advance2
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"start", "prompt", "noticed", "sent", "prompt2", "sent2", "failed"}
          /\ refresh \in BOOLEAN /\ rejected \in BOOLEAN
          /\ collected \in BOOLEAN /\ warned \in BOOLEAN
NoticeBeforeSend == (phase \in {"sent", "sent2"} /\ rejected) => warned
NoUnhandledFailure == phase # "failed"
====
