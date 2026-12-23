---- MODULE ProjectRuleNotice ----
\* Source: Task.attemptApiRequest builds a prompt and collects rule read failures.
\* Sink: Task.attemptApiRequest emits a warning before api.createMessage.
\* Failure: the initial prompt silently omits a rejected project rule.
\* Invariant: a request with a rejected rule warns before model send.
\* Prior expectation: CollectInitial = FALSE violates NoticeBeforeSend.
\* Cost: safe config 14 states pass; no-initial-collection fault fails at 10.
\* Findings: #3005 Claude review, zero covered, one added, zero gaps.
\* Limit: a rule failure is an oracle; this does not model filesystem reads.
EXTENDS Naturals
CONSTANT CollectInitial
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
Next == Build \/ Warn \/ Send
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"start", "prompt", "noticed", "sent"}
          /\ refresh \in BOOLEAN /\ rejected \in BOOLEAN
          /\ collected \in BOOLEAN /\ warned \in BOOLEAN
NoticeBeforeSend == (phase = "sent" /\ rejected) => warned
====
