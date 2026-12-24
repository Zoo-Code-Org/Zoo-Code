-------------------------- MODULE TaskReadConsentQueue --------------------------
\* Source: Task.ask sees queued text before or during a read-only tool ask.
\* Sink: the ask returns approval or feedback, then a later ask may start.
\* Failure: queued text grants a read or remains to approve a later action.
\* Invariants: queued text denies a read and cannot approve the next ask.
\* Expected: direct-approval and retained-queue faults violate invariants.
\* Cost: safe 24 states; direct-approval fault 12; retained-queue fault 24.
\* Findings: #3027, 2 added; prompt identity is a gap.
\* Image-only tool results are a gap here; ReadFileFeedback models that sink.
\* Native read_file has one path; legacy files[] makes separate asks.
\* TLC 2.19 direct: safe passes; both fault variants violate an invariant.

CONSTANTS ApproveReadFromQueue, RetainQueueAfterRead
VARIABLES kind, phase, queue, source, laterApproved
vars == <<kind, phase, queue, source, laterApproved>>

Init == /\ kind \in {"read", "other"}
        /\ phase = "start"
        /\ queue \in {"absent", "pending"}
        /\ source = "none"
        /\ laterApproved = FALSE

BeginAsk == /\ phase = "start"
            /\ phase' = "asking"
            /\ UNCHANGED <<kind, queue, source, laterApproved>>

QueueArrives == /\ phase = "asking"
                /\ queue = "absent"
                /\ queue' = "pending"
                /\ UNCHANGED <<kind, phase, source, laterApproved>>

ConsumeQueue == /\ phase = "asking"
                /\ queue = "pending"
                /\ queue' = IF kind = "read" /\ RetainQueueAfterRead THEN "pending" ELSE "consumed"
                /\ source' = IF kind = "read" /\ ~ApproveReadFromQueue THEN "queueDeny" ELSE "queueAllow"
                /\ phase' = "done"
                /\ UNCHANGED <<kind, laterApproved>>

UserApproves == /\ phase = "asking"
                /\ queue = "absent"
                /\ source' = "user"
                /\ phase' = "done"
                /\ UNCHANGED <<kind, queue, laterApproved>>

PolicyApproves == /\ phase = "asking"
                  /\ queue = "absent"
                  /\ source' = "policy"
                  /\ phase' = "done"
                  /\ UNCHANGED <<kind, queue, laterApproved>>

UserDenies == /\ phase = "asking"
              /\ queue = "absent"
              /\ source' = "denied"
              /\ phase' = "done"
              /\ UNCHANGED <<kind, queue, laterApproved>>

BeginLaterAsk == /\ phase = "done"
                 /\ kind = "read"
                 /\ phase' = "laterAsking"
                 /\ UNCHANGED <<kind, queue, source, laterApproved>>

LaterConsumesQueue == /\ phase = "laterAsking"
                      /\ queue = "pending"
                      /\ queue' = "consumed"
                      /\ laterApproved' = TRUE
                      /\ phase' = "laterDone"
                      /\ UNCHANGED <<kind, source>>

LaterUserDenies == /\ phase = "laterAsking"
                   /\ phase' = "laterDone"
                   /\ UNCHANGED <<kind, queue, source, laterApproved>>

Next == BeginAsk \/ QueueArrives \/ ConsumeQueue \/ UserApproves \/ PolicyApproves \/ UserDenies
        \/ BeginLaterAsk \/ LaterConsumesQueue \/ LaterUserDenies
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"read", "other"}
          /\ phase \in {"start", "asking", "done", "laterAsking", "laterDone"}
          /\ queue \in {"absent", "pending", "consumed"}
          /\ source \in {"none", "queueDeny", "queueAllow", "user", "policy", "denied"}
          /\ laterApproved \in BOOLEAN
ReadConsentRequired == (kind = "read") => source # "queueAllow"
NoLaterQueueApproval == ~laterApproved
=============================================================================
