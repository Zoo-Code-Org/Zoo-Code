---- MODULE MockOnceQueue ----
\* Source: a test queues one-shot mock responses with mockResolvedValueOnce.
\* Sink: resetAllMocks runs in beforeEach in src/test-utils/reset.ts.
\* Failure: a queued response that a test did not consume reaches the next test.
\* Invariant: NoQueuedLeak. The queue is empty when the next test acts.
\* Expect before the run: Reset holds. ClearOnly fails NoQueuedLeak.
\* Result: Reset passes in 5 states. ClearOnly fails NoQueuedLeak in 8 states.
\* Replay: queue one 401 response. Run clearAllMocks. The next test reads 401.
\* Scope: queue entries are an oracle. This model checks the reset only.
\* Property test: reset.spec.ts checks that reset drops queued responses.
\* Review: 0 covered, 0 added, 0 gap.
\* Cost: two TLC runs take under 2 seconds. Agent time is about 20 minutes.
\* This model check does not prove the code correct.
EXTENDS Sequences, Naturals
CONSTANT ResetDropsQueue
VARIABLES queue, phase, consumed
vars == <<queue, phase, consumed>>
TypeOK ==
    /\ queue \in Seq({"r401", "r500"})
    /\ Len(queue) <= 2
    /\ phase \in {"testA", "reset", "testB"}
    /\ consumed \in {"none", "r401", "r500"}
Init ==
    /\ queue = <<>>
    /\ phase = "testA"
    /\ consumed = "none"
QueueFirst ==
    /\ phase = "testA"
    /\ Len(queue) = 0
    /\ queue' = <<"r401">>
    /\ UNCHANGED <<phase, consumed>>
QueueRest ==
    /\ phase = "testA"
    /\ Len(queue) = 1
    /\ queue' = queue \o <<"r500">>
    /\ UNCHANGED <<phase, consumed>>
ResetStep ==
    /\ phase = "testA"
    /\ phase' = "reset"
    /\ queue' = IF ResetDropsQueue THEN <<>> ELSE queue
    /\ UNCHANGED consumed
Consume ==
    /\ phase = "reset"
    /\ phase' = "testB"
    /\ consumed' = IF Len(queue) = 0 THEN "none" ELSE Head(queue)
    /\ queue' = IF Len(queue) = 0 THEN queue ELSE Tail(queue)
Next == QueueFirst \/ QueueRest \/ ResetStep \/ Consume
Spec == Init /\ [][Next]_vars
NoQueuedLeak == phase = "testB" => consumed = "none"
====
