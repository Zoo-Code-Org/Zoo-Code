---- MODULE StreamStopRetry ----
\* processResponsesApiStream and OpenRouterHandler.createMessage report stops.
\* attemptApiRequest passes stops to recursivelyMakeClineRequests. abortStream saves usage.
\* A stop must save usage before the ask. A decline or message must never resend.
\* A queued message must stay queued. A retry must reuse the saved user turn.
\* A complete tool call requires recovery. Its interrupted request cannot be replayed.
\* Expect FirstChunk to lose usage and resend after decline. Expect Fixed to pass.
\* Review #2771 has 1 covered (#18), 7 added (#1, #2, #6–8, #13, #17), and 11 gaps.
\* Gaps #3, #14–16 check test setup, payload fields, and tool execution in TypeScript.
\* Gaps #4, #5, #9–12, #19 concern CLI exit, accounting, timing, and comments.
\* The complete-tool audit adds NoToolReplay. The real task loop tests recovery.
\* The model treats normalized usage as present or absent and disk writes as atomic.
\* The review arrived before this revision. The model replays its known failure.
\* Fixed passed in 98 states. All six fault configurations failed.
\* FirstChunk failed when the reply gave no consent. FirstChunkUsage failed before the reply.
\* The other faults cover a consumed queue entry, a duplicate turn, a tool replay,
\* and the old automatic retry. TLC did not find an additional failure.
\* On 5613227ad3, decline made two requests and cancel lost usage.
\* The regression suite core/task/__tests__/stream-stop-retry.spec.ts uses createMessage.
\* It checks both auto-approval modes because stop replies use the same rule.
\* The TLC gate took less than 10 seconds.

\* Review #2771 P2 adds a read failure after a provider stop.
\* Expect DrainFailure to resend an early stop without approval and lose usage.
\* Fixed passed in 98 states. All eight fault configurations failed in an 8-second run.
\* The OpenRouter SDK tests reproduced both lost stops on 9799b80ce5.
\* The fixed tests also cover explicit cancellation and the saved cache-write count.

EXTENDS Naturals, Sequences

CONSTANTS Mode, MaxStops
VARIABLES phase, early, queued, rows, resends, approvals, turns
vars == <<phase, early, queued, rows, resends, approvals, turns>>

Init ==
    /\ phase = "run"
    /\ early = FALSE
    /\ queued = FALSE
    /\ rows = <<>>
    /\ resends = 0
    /\ approvals = 0
    /\ turns = 1

Queue ==
    /\ phase \in {"run", "ask"}
    /\ ~queued
    /\ queued' = TRUE
    /\ UNCHANGED <<phase, early, rows, resends, approvals, turns>>

Stop(first, usage, tool, drain) ==
    /\ phase = "run"
    /\ Len(rows) < MaxStops
    /\ ~(first /\ tool)
    /\ early' = first
    /\ LET lostStop == Mode = "drain_failure" /\ first /\ drain = "read_error"
       IN /\ rows' = Append(rows, [reported |-> usage /\ drain # "cancel", tool |-> tool,
                                    saved |-> usage /\ drain # "cancel" /\ Mode # "unfixed" /\ ~lostStop
                                                   /\ ~(Mode = "first_chunk" /\ first)])
          /\ phase' = CASE drain = "cancel" -> "end"
                        [] tool /\ Mode # "tool_retry" -> "recover"
                        [] Mode = "unfixed" \/ lostStop -> "run"
                        [] OTHER -> "ask"
    /\ resends' = IF phase' = "run" THEN resends + 1 ELSE resends
    /\ UNCHANGED <<queued, approvals, turns>>

Reply(answer) ==
    /\ phase = "ask"
    /\ answer \in {"yes", "no", "message", "cancel", "reload"}
    /\ LET approved == answer = "yes"
           repeats == approved \/ (Mode = "first_chunk" /\ early /\ answer \in {"no", "message"})
       IN /\ phase' = IF repeats THEN "run" ELSE "end"
          /\ resends' = IF repeats THEN resends + 1 ELSE resends
          /\ approvals' = IF approved THEN approvals + 1 ELSE approvals
          /\ turns' = IF approved /\ Mode = "second_turn" THEN turns + 1 ELSE turns
    /\ UNCHANGED <<early, queued, rows>>

ConsumeQueue ==
    /\ Mode = "queued_reply"
    /\ phase = "ask"
    /\ queued
    /\ queued' = FALSE
    /\ phase' = "end"
    /\ UNCHANGED <<early, rows, resends, approvals, turns>>

\* Recovery continues with fresh context outside the resend protocol.
Recover ==
    /\ phase = "recover"
    /\ phase' = "end"
    /\ UNCHANGED <<early, queued, rows, resends, approvals, turns>>

Next ==
    \/ Queue
    \/ \E first, usage, tool \in BOOLEAN, drain \in {"done", "read_error", "cancel"} :
           Stop(first, usage, tool, drain)
    \/ \E answer \in {"yes", "no", "message", "cancel", "reload"} : Reply(answer)
    \/ ConsumeQueue
    \/ Recover

Spec == Init /\ [][Next]_vars

NoResendWithoutConsent == resends <= approvals
NoLostUsage == \A i \in 1..Len(rows) : rows[i].reported => rows[i].saved
NoSecondUserTurn == turns = 1
NoToolReplay == phase = "ask" => ~rows[Len(rows)].tool
QueuePreserved == [][queued => queued']_vars
====
