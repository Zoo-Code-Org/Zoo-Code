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

\* Review #2771 P3. Expect lookahead to lose the last delivered delta.
\* A stop must show the delivered delta before it opens a prompt.
\* A detached drain can annotate its own row without opening a prompt.
\* Expect EarlyPrompt to open a prompt before the request row is durable.
\* The model abstracts delta contents, disk failures, and request row identity.
\* The TypeScript replay checks detached cancellation and replacement of a row.
\* Ratchet for #2771 P3: 1 covered (#10), 3 added (#1, #4, #20), and 16 gaps.
\* The new save action extends #20. The queue invariant covers direct drain attempts.
\* Gaps #2, #3, #5, #6, and #11-#19 concern adapter, accounting, or code details.
\* Gaps #7-#9 concern terminal events and recovery across a reload.
\* Expected: the two new fault configs fail. Observed: both failed as expected.
\* Fixed passed in 352 states. All ten fault configs failed in 7 seconds.
\* TLC found no new bug.
\* Before the fix the three delta replays failed. After the fix they passed.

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
    /\ phase \in {"run", "save", "ask"}
    /\ ~queued
    /\ queued' = TRUE
    /\ UNCHANGED <<phase, early, rows, resends, approvals, turns>>

Stop(first, usage, tool, drain) ==
    /\ phase = "run"
    /\ Len(rows) < MaxStops
    /\ ~(first /\ (tool \/ drain = "background"))
    /\ early' = first
    /\ LET lostStop == Mode = "drain_failure" /\ first /\ drain = "read_error"
           target == CASE drain \in {"cancel", "background"} -> "end"
                       [] tool /\ Mode # "tool_retry" -> "recover"
                       [] Mode = "unfixed" \/ lostStop -> "run"
                       [] OTHER -> "ask"
           needsSave == target \in {"ask", "recover"}
       IN /\ rows' = Append(rows, [reported |-> usage /\ drain # "cancel", tool |-> tool,
                                    delivered |-> ~first /\ ~tool /\ drain = "done",
                                    visible |-> ~first /\ ~tool /\ drain = "done" /\ Mode # "drop_delta",
                                    saved |-> usage /\ drain # "cancel" /\ Mode # "unfixed" /\ ~lostStop
                                                   /\ ~(Mode = "first_chunk" /\ first),
                                    durable |-> ~needsSave, target |-> target])
          /\ phase' = IF needsSave /\ Mode # "early_prompt" THEN "save" ELSE target
    /\ resends' = IF phase' = "run" THEN resends + 1 ELSE resends
    /\ UNCHANGED <<queued, approvals, turns>>

\* The request row is durable before the prompt opens. Cancel can win during the save.
Save(cancelled) ==
    /\ phase = "save"
    /\ rows' = [rows EXCEPT ![Len(rows)].durable = TRUE]
    /\ phase' = IF cancelled THEN "end" ELSE rows[Len(rows)].target
    /\ UNCHANGED <<early, queued, resends, approvals, turns>>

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
    \/ \E first, usage, tool \in BOOLEAN, drain \in {"done", "read_error", "cancel", "background"} :
           Stop(first, usage, tool, drain)
    \/ \E answer \in {"yes", "no", "message", "cancel", "reload"} : Reply(answer)
    \/ ConsumeQueue
    \/ Recover
    \/ \E cancelled \in BOOLEAN : Save(cancelled)

Spec == Init /\ [][Next]_vars

NoResendWithoutConsent == resends <= approvals
NoLostUsage == \A i \in 1..Len(rows) : rows[i].reported => rows[i].saved
NoSecondUserTurn == turns = 1
NoToolReplay == phase = "ask" => ~rows[Len(rows)].tool
NoLostDelta == \A i \in 1..Len(rows) : rows[i].delivered => rows[i].visible
NoPromptBeforeSave == phase \in {"ask", "recover"} => rows[Len(rows)].durable
QueuePreserved == [][queued => queued']_vars
====
