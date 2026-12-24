-------------------------- MODULE TaskReadConsentQueue --------------------------
\* Source: Task.ask sees a queued message before or during a tool ask.
\* Sink: the ask returns approval to a read, list, or search tool.
\* Failure: queued text grants file access without a consent decision.
\* Invariant: file access approval comes from user or policy, never queue.
\* Expected: the SkipReadGate fault consumes queued text for a read ask.
\* Cost: safe 21 states; SkipReadGate fault 12 states.
\* Findings: #3027 shared queued approval, 1 added; prompt identity is a gap.
\* TLC 2.19 direct: safe passes; fault violates ReadConsentRequired.

CONSTANT SkipReadGate
VARIABLES kind, phase, queue, source
vars == <<kind, phase, queue, source>>

Init == /\ kind \in {"read", "other"}
        /\ phase = "start"
        /\ queue \in {"absent", "pending"}
        /\ source = "none"

BeginAsk == /\ phase = "start"
            /\ phase' = "asking"
            /\ UNCHANGED <<kind, queue, source>>

QueueArrives == /\ phase = "asking"
                /\ queue = "absent"
                /\ queue' = "pending"
                /\ UNCHANGED <<kind, phase, source>>

ConsumeQueue == /\ phase = "asking"
                /\ queue = "pending"
                /\ (kind = "other" \/ SkipReadGate)
                /\ queue' = "consumed"
                /\ source' = "queue"
                /\ phase' = "done"
                /\ UNCHANGED kind

UserApproves == /\ phase = "asking"
                /\ source' = "user"
                /\ phase' = "done"
                /\ UNCHANGED <<kind, queue>>

PolicyApproves == /\ phase = "asking"
                  /\ source' = "policy"
                  /\ phase' = "done"
                  /\ UNCHANGED <<kind, queue>>

UserDenies == /\ phase = "asking"
              /\ source' = "denied"
              /\ phase' = "done"
              /\ UNCHANGED <<kind, queue>>

Next == BeginAsk \/ QueueArrives \/ ConsumeQueue \/ UserApproves \/ PolicyApproves \/ UserDenies
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"read", "other"}
          /\ phase \in {"start", "asking", "done"}
          /\ queue \in {"absent", "pending", "consumed"}
          /\ source \in {"none", "queue", "user", "policy", "denied"}
ReadConsentRequired == (kind = "read") => source # "queue"
=============================================================================
