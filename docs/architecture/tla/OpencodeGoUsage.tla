---- MODULE OpencodeGoUsage ----
\* Source: OpencodeGoHandler chat-completions stream loop, chunk.usage events.
\* Sink: Task stream loop case "usage" (add to tokensIn), consolidateTokenUsage
\* (contextTokens), willManageContext (condense trigger).
\* Failure: the loop yields a usage event for every chunk that carries usage.
\* chunk.usage holds the full request totals, and Go-plan models repeat it on
\* many chunks, so the sink adds the same totals N times. tokensIn grows to
\* N chunks x prompt_tokens, contextTokens exceeds the window, and the task
\* condenses every turn (issue 1365: 280M tokens, 6M used of a 1M window).
\* First invariant: OneRequestOneUsageTotal. The sink sees one usage event per
\* request, and its totals equal the last chunk usage, never a sum.
\* Derived invariant: CondenseMatchesLastUsage. Condense triggers only when
\* the last-usage context tokens exceed the threshold (the issue symptom).
\* Look-ahead failure: the sink reads one item ahead of processing, so a
\* usage event followed by an error or the stream end on the next read is
\* never added. Emission and consumption are separate steps (pending);
\* the TaskOrder sabotage discards a pending event at the error or the end (pending = NoUsage).
\* Oracle: the wire shape of DeepSeek usage chunks is not observable in this
\* environment (this workspace has no network access). The fix holds under
\* both shapes: one final
\* usage chunk (lastUsage is that chunk) and repeated per-chunk usage (the
\* last one wins). The spec models the sink contract, not the wire.
\* Expected finding: the PerChunk sabotage reproduces issue 1365. The base
\* config models the fixed code and must pass.
\* Run result (TLC): OpencodeGoUsage.cfg passes with 49 distinct states.
\* PerChunk fails (23 states), NoErrorEmit fails (21), ErrorAfterLastChunk
\* fails (11), TaskOrder fails (21). Counts reproduced 2026-12-16.
\* Cost: about 30 minutes of agent work; each TLC run takes seconds.
\* Review ratchet (PR #2689, comment 4690155652): a stream that throws after
\* a usage chunk must still deliver the stored usage to Task before the
\* error propagates. Added invariant ErrorStillAccountsUsage and input rule
\* StreamError; NoErrorEmit.cfg sabotages the error-path emission and
\* must fail. Counts: covered 2 (round-1 findings already expressed by
\* the first-version invariants), added 1 (error path), gap 0.
\* Review ratchet r2 (PR #2689, comment 4695439815): completion is a
\* state of its own - StreamError no longer requires chunks to remain,
\* so an error after the final usage chunk (single-usage shape included)
\* is modeled and delivers the stash first. ErrorAfterLastChunkUnseen is
\* the reachability witness: ErrorAfterLastChunk.cfg lists it and must
\* fail, and its counterexample names that ordering. Counts: covered 2,
\* added 2 (error path; error-after-final-chunk ordering), gap 0.
\* Review ratchet r3 (PR #2689, threads 4923175087 4923175140 4923175148
\* 4923175154 4923175165 4923175180): emission and consumption split by the
\* pending variable; YieldUsage gains the missing ~errored guard; PerChunk
\* also lists CondenseMatchesLastUsage; header records the run result; the
\* TypeOK indent is fixed. Counts: covered 4, added 3 (look-ahead order,
\* run-result record, condense sabotage listing), gap 0.
EXTENDS Naturals
CONSTANTS EmitPerChunk, EmitOnError, TaskOrder, MaxChunks, Usages, Threshold, NoUsage
VARIABLES left, lastU, emitted, pending, sinkIn, sinkOut, condense, done, errored
vars == <<left, lastU, emitted, pending, sinkIn, sinkOut, condense, done, errored>>

Init == /\ left \in 0..MaxChunks
        /\ lastU = NoUsage
        /\ emitted = 0
        /\ pending = NoUsage
        /\ sinkIn = 0
        /\ sinkOut = 0
        /\ condense = FALSE
        /\ done = 0
        /\ errored = FALSE

\* A chunk without usage. The loop passes it through.
ChunkPlain == /\ ~errored
              /\ left > 0
              /\ left' = left - 1
              /\ UNCHANGED <<lastU, emitted, pending, sinkIn, sinkOut, condense, done, errored>>

\* A chunk with usage. The fixed loop only stashes it. The per-chunk
\* defect also emits a usage event here, so the sink adds the totals now.
ChunkUsage(u) == /\ u \in Usages
                 /\ ~errored
                 /\ left > 0
                 /\ lastU' = u
                 /\ left' = left - 1
                 /\ IF EmitPerChunk
                    THEN /\ emitted' = emitted + 1
                         /\ pending' = u
                    ELSE /\ UNCHANGED <<emitted, pending>>
                 /\ UNCHANGED <<sinkIn, sinkOut, condense, done, errored>>

\* The fixed loop emits one usage event after the stream, with last totals.
\* Emission only places the event on the wire (pending). The ~errored guard
\* keeps an errored stream from leaking usage through normal completion.
YieldUsage == /\ ~EmitPerChunk
              /\ ~errored
              /\ left = 0
              /\ lastU /= NoUsage
              /\ emitted = 0
              /\ emitted' = 1
              /\ pending' = lastU
              /\ UNCHANGED <<left, lastU, sinkIn, sinkOut, condense, done, errored>>

\* The sink records the pending event. The fixed order accumulates the
\* event before the look-ahead read, so this step still runs after an
\* error step; the TaskOrder sabotage discards the pending event instead.
ConsumePending == /\ pending /= NoUsage
                  /\ done = 0
                  /\ sinkIn' = sinkIn + pending.prompt
                  /\ sinkOut' = sinkOut + pending.output
                  /\ pending' = NoUsage
                  /\ UNCHANGED <<left, lastU, emitted, condense, done, errored>>

\* The sink evaluates the condense threshold once, from recorded totals.
\* TaskOrder models the look-ahead read reaching the end first: a pending
\* event is discarded unconsumed. The fixed order requires no pending here.
Evaluate == /\ left = 0
            /\ lastU = NoUsage \/ emitted >= 1
            /\ done = 0
            /\ ~TaskOrder => pending = NoUsage
            /\ condense' = (sinkIn + sinkOut > Threshold)
            /\ done' = 1
            /\ pending' = NoUsage
            /\ UNCHANGED <<left, lastU, emitted, sinkIn, sinkOut, errored>>

\* The stream dies mid-request. The fixed code emits the stashed usage
\* (pending) before the error reaches the sink. The NoErrorEmit defect
\* variant skips the emission and ErrorStillAccountsUsage fails. The
\* TaskOrder sabotage emits but discards the pending event unconsumed.
\* Completion is done, not the chunk count: an error can land after the
\* final usage chunk, before normal completion and before any emission
\* (PR #2689 review r2, comment 4695439815 - includes the single-usage
\* stream shape, which leaves left = 0).
StreamError == /\ ~errored
              /\ done = 0
              /\ emitted = 0
              /\ errored' = TRUE
              /\ IF lastU /= NoUsage /\ EmitOnError
                 THEN /\ emitted' = emitted + 1
                      /\ pending' = IF TaskOrder THEN NoUsage ELSE lastU
                      /\ UNCHANGED <<left, lastU, condense, done, sinkIn, sinkOut>>
                 ELSE /\ UNCHANGED <<emitted, pending, left, lastU, condense, done, sinkIn, sinkOut>>

Next == \/ ChunkPlain
        \/ \E u \in Usages : ChunkUsage(u)
        \/ YieldUsage
        \/ ConsumePending
        \/ Evaluate
        \/ StreamError
Spec == Init /\ [][Next]_vars

TypeOK == /\ left \in 0..MaxChunks
          /\ lastU \in Usages \cup {NoUsage}
          /\ emitted \in Nat
          /\ pending \in Usages \cup {NoUsage}
          /\ sinkIn \in Nat
          /\ sinkOut \in Nat
          /\ condense \in BOOLEAN
          /\ done \in {0, 1}
          /\ errored \in BOOLEAN

LastPrompt == IF lastU = NoUsage THEN 0 ELSE lastU.prompt
LastOutput == IF lastU = NoUsage THEN 0 ELSE lastU.output

\* One usage event per request; its totals equal the last chunk usage.
OneRequestOneUsageTotal == /\ emitted <= 1
                           /\ emitted = 0 => sinkIn = 0 /\ sinkOut = 0
                           /\ emitted >= 1 =>
                                \/ sinkIn = LastPrompt /\ sinkOut = LastOutput
                                \/ pending /= NoUsage /\ sinkIn = 0 /\ sinkOut = 0

\* An errored request that saw a usage chunk must have recorded it in
\* the sink, not merely emitted it (PR #2689 comment 4690155652; the
\* look-ahead order of thread 4923175087 requires the recorded form).
\* The pending disjunct covers the in-flight event between emission and
\* consumption; a discarded event (pending cleared, sink still zero)
\* violates the invariant, which is the TaskOrder counterexample.
ErrorStillAccountsUsage == errored => (lastU = NoUsage
                                         \/ (sinkIn = LastPrompt /\ sinkOut = LastOutput)
                                         \/ (emitted >= 1 /\ pending /= NoUsage))


\* Condense matches the last-usage context tokens, not an accumulated sum.
CondenseMatchesLastUsage == done = 0 \/ (condense <=> (LastPrompt + LastOutput > Threshold))

\* Witness only (never listed in a must-pass config): ErrorAfterLastChunk
\* deliberately fails, and its counterexample is the demanded ordering -
\* single-usage stream, error after the final chunk, usage delivered.
ErrorAfterLastChunkUnseen == ~(errored /\ emitted >= 1 /\ left = 0 /\ lastU /= NoUsage /\ done = 0)
====
