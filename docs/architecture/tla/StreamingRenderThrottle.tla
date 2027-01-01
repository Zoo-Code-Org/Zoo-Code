---- MODULE StreamingRenderThrottle ----
\* Source: Task.say partial updates post to the webview. Sink: MarkdownBlock ReactMarkdown parse.
\* Failure: every streamed chunk triggers a full parse. Invariant: NoParseEveryChunk.
\* Failure: held text never reaches the view. Invariant: FinalTextDelivered.
\* Expect: the unfixed model parses on every chunk. The dropped-timer model loses held text.
\* Expect: the fixed model holds both invariants. A timer fire resets the parse budget.
\* Result: Fixed holds (10 states). Unfixed fails NoParseEveryChunk (3 states). DroppedTimer fails FinalTextDelivered (6 states).
\* Replay: red test counted 3 parses for 3 chunks. Green test counts 1 parse per window and delivers held text.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Review: 0 covered, 0 added, 0 gap.

EXTENDS Naturals

CONSTANTS Variant

VARIABLES latest, shown, timerOn, pending, parsesOnChunk, fired

vars == <<latest, shown, timerOn, pending, parsesOnChunk, fired>>

Init == /\ latest = 0
        /\ shown = 0
        /\ timerOn = FALSE
        /\ pending = FALSE
        /\ parsesOnChunk = 0
        /\ fired = FALSE

Chunk ==
    /\ latest < 3
    /\ latest' = latest + 1
    /\ fired' = fired
    /\ IF Variant = "Unfixed"
       THEN /\ shown' = latest'
            /\ parsesOnChunk' = parsesOnChunk + 1
            /\ timerOn' = FALSE
            /\ pending' = FALSE
       ELSE IF ~timerOn
            THEN /\ shown' = latest'
                 /\ parsesOnChunk' = parsesOnChunk + 1
                 /\ timerOn' = TRUE
                 /\ pending' = FALSE
            ELSE /\ shown' = shown
                 /\ parsesOnChunk' = parsesOnChunk
                 /\ timerOn' = timerOn
                 /\ pending' = TRUE

TimerFire ==
    /\ timerOn
    /\ timerOn' = FALSE
    /\ fired' = TRUE
    /\ parsesOnChunk' = 0
    /\ UNCHANGED latest
    /\ IF Variant = "DroppedTimer"
       THEN /\ shown' = shown
            /\ pending' = pending
       ELSE /\ shown' = latest
            /\ pending' = FALSE

Next == Chunk \/ TimerFire
Spec == Init /\ [][Next]_vars

TypeOK == /\ latest \in 0..3
          /\ shown \in 0..3
          /\ timerOn \in BOOLEAN
          /\ pending \in BOOLEAN
          /\ parsesOnChunk \in 0..3
          /\ fired \in BOOLEAN

\* In one timer window, at most one chunk triggers a parse. A fire resets the budget.
NoParseEveryChunk == parsesOnChunk <= 1

\* Held text always has an armed timer that will deliver it.
FinalTextDelivered == ~pending \/ timerOn

====
