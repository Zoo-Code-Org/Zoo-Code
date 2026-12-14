\* Models OpenAiHandler.createMessage and Task.recursivelyMakeClineRequests.
\* Expect output exhaustion and an unreadable tool call to block completion.
\* TLC found five states. Both fault configs violated their invariants.
\* Review ratchet, PR #2752: 2 added (output exhaustion and failed tool parse).
\* Tests check provider finish reasons and the task reply.
---- MODULE PlainResponse ----

CONSTANT IgnoreLimit, IgnoreToolAttempt
VARIABLES ending, outcome
vars == <<ending, outcome>>

Init == /\ ending = "pending" /\ outcome = "pending"

\* Each response has visible prose. The parser is an oracle for tool calls.
Decide(reason) ==
    /\ ending = "pending"
    /\ ending' = reason
    /\ outcome' =
        CASE reason = "length" /\ ~IgnoreLimit -> "retry"
          [] reason = "tool" -> "tool"
          [] reason = "unreadableTool" /\ ~IgnoreToolAttempt -> "retry"
          [] OTHER -> "complete"

Next == \E reason \in {"stop", "length", "tool", "unreadableTool"} : Decide(reason)
Spec == Init /\ [][Next]_vars

OnlyCompleteCleanText == outcome = "complete" => ending = "stop"
LengthNeedsRetry == ending = "length" => outcome = "retry"
====
