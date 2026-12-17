---- MODULE CliCommandOutputRender ----
\* Models the CLI transcript sink for command_output frames:
\* apps/cli/src/ui/hooks/useMessageHandlers.ts handleSayMessage -> useCLIStore addMessage.
\* Source: say frames from the extension host. A command streams one or more
\* partial frames, then one finalized frame. Frames carry the command identity
\* (progressStatus.executionId); the model's cmd field is that identity.
\* Task#say folds the final into the tail partial OF ITS OWN EXECUTION only
\* (the fold compares progressStatus.executionId), so when another message
\* moved the tail the final arrives under a NEW ts. A backgrounded
\* command's final can arrive after the NEXT command's partial. A state
\* snapshot replays the full history later.
\* Sink: the rendered box list in the store transcript.
\* Failure: a command's output renders twice - the partial streaming frame and
\* the final frame both display - so the transcript shows duplicated blocks.
\* A second failure: a final retires the WRONG command's live box (the
\* background trace), swallowing another command's live output.
\* A third failure: interleaved messages move the transcript tail, so
\* Task#say creates SEVERAL partial ids for one execution; a final that
\* retires only the newest match leaves the older partial ids rendered
\* beside the final (duplicated output).
\* Fixed sink: a final frame drops EVERY live partial box OF ITS OWN
\* command (identity correlation, size-independent), retires all those box
\* ids (a retired id never renders again), and appends the final box once;
\* the same-ts fold replaces the rendered box with the final frame AND
\* retires the execution's other partial ids (the folded box keeps its id);
\* a seen final id never re-renders; a partial frame whose id already has a
\* box updates it in place (content is an oracle). The runtime keeps a
\* longest-prefix fallback for frames without an executionId (version skew);
\* identity correlation is the modeled contract.
\* Invariants:
\*   NoPartialFinalPair   - no command shows both a partial box and a final box.
\*   DeliveredFinalHasBox - every delivered final frame leaves a final-kind
\*                          box for its command (no streaming box survives).
\*   NoForeignBoxDrop     - every box a final removed belonged to that final's
\*                          command (never a foreign live box). The drop
\*                          records derive from the entries the sink
\*                          actually removed, not from the final's command.
\* Variants (operators in CliCommandOutputRenderMC.tla):
\*   NoDrop        - the final appends without dropping the live partial box.
\*                   The code before the first fix. Fails NoPartialFinalPair.
\*   NoRetire      - the retirement guard is off, so a state replay re-adds the
\*                   replaced partial box. Fails NoPartialFinalPair (replay).
\*   NoFinalBox    - the final box append is suppressed; the drop stays. An
\*                   over-aggressive fix. Fails DeliveredFinalHasBox.
\*   PositionalDrop - the drop picks the NEWEST live partial box without the
\*                   command identity check (the code before the review-2 fix).
\*                   Fails NoForeignBoxDrop on the background trace.
\*   SingleRetire  - the final drops only the newest same-command partial
\*                   box and the fold leaves the execution's other partial
\*                   ids alive (the code before the review-4 fix). Fails
\*                   NoPartialFinalPair on the multi-partial traces.
\* Expect before the run: base holds; each variant fails exactly its named
\* invariant (the PositionalDrop cfg lists only NoForeignBoxDrop beside
\* TypeOK: a same-command positional drop can strand an older partial beside
\* the final, and that trace can precede the foreign-drop trace in BFS).
\* Result: base holds in 952 distinct states (NoForeignBoxDrop now derives
\* its records from the entries the sinks remove; a KeepIdxs sabotage that
\* drops every partial, foreign included, fails NoForeignBoxDrop on the
\* base cfg). NoDrop fails NoPartialFinalPair on the live trace. NoRetire
\* fails NoPartialFinalPair on the replay trace. NoFinalBox fails
\* DeliveredFinalHasBox. PositionalDrop fails NoForeignBoxDrop on the
\* background trace (final of command 1 retires the live box of command 2).
\* SingleRetire fails NoPartialFinalPair on the multi-partial traces (the
\* older partial id survives beside the final). Null result on the fixed
\* sink: no invariant found a further defect.
\* Tests: apps/cli/src/ui/hooks/__tests__/useMessageHandlers.test.tsx - the
\* property sweep mirrors the invariants over all 24 histories (sequential
\* 16 plus the 4 background orders plus 4 multi-partial identity frames);
\* targeted traces cover executionId correlation under output truncation,
\* command metadata preservation, multi-partial retirement on both final
\* paths, no-match finals, the same-ts fold through addMessage, the debounce
\* window and replays.
\* Review ratchet (PR 2842): round 1 - 2 added (identity-correlated drop +
\* NoForeignBoxDrop), 1 covered (stale toolData on the fold is content-level),
\* 1 gap (frame text not modeled). Round 3 - 2 added (the same-ts fold now
\* replaces the box in the model and DeliveredFinalHasBox requires a
\* final-kind box, from the review finding; the sink drop is identity-based,
\* so the data-prefix machinery dissolved - the simplify pass removed it),
\* 1 gap (the legacy longest-prefix fallback for frames without an
\* executionId is unmodeled; it only covers version skew). Round 4 - 2 added
\* (the input domain now admits several partial boxes per execution, and the
\* fold branch retires the execution's other partial ids; from the CR
\* finding on head 371ed2e9b, thread 44ll), 1 gap (without an executionId a
\* same-execution older partial is indistinguishable from a foreign
\* nested-content box, so the runtime fallback keeps the single
\* longest-prefix match; unmodeled, version skew only). Round 4b - 1
\* covered (the Task.say fold now compares executionId before folding,
\* CR follow-up on thread 1wtH: the model already assumed the
\* within-execution fold, the code converged to it; Task.spec carries the
\* cross-command fold regression). Round 5 (head fee9a38ed) - 1 covered
\* (the cross-execution fold guard, thread 8IOs: the model already folded
\* only within an execution; Task.spec pins both fold directions), 1 added
\* (thread 8IOw: NoForeignBoxDrop records now derive from the entries the
\* sinks actually remove - the old records compared f.cmd with itself, so
\* a RemoveAllMatching regression dropping a foreign partial passed every
\* base invariant).
\* Not modeled: frame text, other say kinds, the webview, the JSON emitter
\* path, aborts without a final, delivery-order interleaving across commands
\* (the extension serializes command frames sequentially).
\* Cost: TLC runs in seconds (232 distinct states on the base cfg, under 5 s).

EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Cmds                  \* command executions, delivered in numeric order
CONSTANT Histories             \* admissible frame histories (set in the MC module)
CONSTANT FinalSink(_, _)       \* (transcript, finalFrame) -> [tr |-> ..., ret |-> ..., drop |-> ...]
CONSTANT FoldSink(_, _, _)     \* (transcript, foldIdx, finalFrame) -> [tr |-> ..., ret |-> ..., drop |-> ...]
CONSTANT RetireGuard(_, _)     \* (ts, retired): this frame's box was replaced
CONSTANT SeenFinalGuard(_, _)  \* (ts, seen): this final id already rendered

VARIABLES pending, history, delivered, transcript, seen, retired, replays, dropped

vars == <<pending, history, delivered, transcript, seen, retired, replays, dropped>>

\* Two partial frames per execution: an interleaved message moves the
\* transcript tail, so Task#say creates a second partial id instead of
\* updating the first box. k = 0 is the first chunk, k = 1 the second.
PartialTs(c, k) == c * 10 + k
FinalTs(c, n) == IF n THEN c * 10 + 5 ELSE c * 10 + 1

PartialFrame(c, k) == [cmd |-> c, kind |-> "partial", ts |-> PartialTs(c, k)]
FinalFrame(c, n) == [cmd |-> c, kind |-> "final", ts |-> FinalTs(c, n)]

TsValues == (UNION { {PartialTs(c, 0), PartialTs(c, 1), FinalTs(c, TRUE), FinalTs(c, FALSE)} : c \in Cmds })

Frame == [cmd: Cmds, kind: {"partial", "final"}, ts: TsValues]
DroppedPair == [boxCmd: Cmds, finalCmd: Cmds]

PartialIdxs(tr, c) == {i \in 1..Len(tr) : tr[i].cmd = c /\ tr[i].kind = "partial"}
SameCommandPartialIdx(tr, c) ==
  IF PartialIdxs(tr, c) = {} THEN 0
  ELSE (CHOOSE i \in PartialIdxs(tr, c) : \A j \in PartialIdxs(tr, c) : j <= i)

\* Every live partial box of command c: the ids a final of c must retire.
RemovedTss(tr, c) == {tr[i].ts : i \in PartialIdxs(tr, c)}
KeepIdxs(tr, c) == {i \in 1..Len(tr) : ~(tr[i].cmd = c /\ tr[i].kind = "partial")}
JthKeepIdx(tr, c, j) ==
  CHOOSE i \in KeepIdxs(tr, c) : Cardinality({m \in KeepIdxs(tr, c) : m < i}) = j - 1
RemoveAllMatching(tr, c) == [j \in 1..Cardinality(KeepIdxs(tr, c)) |-> tr[JthKeepIdx(tr, c, j)]]

\* The NEWEST live partial box overall - the sabotage's positional rule.
NewestPartialIdx(tr) ==
  IF {i \in 1..Len(tr) : tr[i].kind = "partial"} = {} THEN 0
  ELSE (CHOOSE i \in {i \in 1..Len(tr) : tr[i].kind = "partial"} :
        \A j \in {j \in 1..Len(tr) : tr[j].kind = "partial"} : j <= i)

TsIdx(tr, t) ==
  IF {i \in 1..Len(tr) : tr[i].ts = t} = {} THEN 0
  ELSE (CHOOSE i \in {i \in 1..Len(tr) : tr[i].ts = t} : TRUE)

RemoveAt(tr, i) == [j \in 1..(Len(tr) - 1) |-> IF j < i THEN tr[j] ELSE tr[j + 1]]
ReplaceAt(tr, i, v) == [j \in 1..Len(tr) |-> IF j = i THEN v ELSE tr[j]]

\* The partial entries a sink actually removed: pre-state partial frames
\* whose ts is gone from the post-state transcript, or survives only as a
\* non-partial (the same-ts fold). A drop record per entry, carrying that
\* entry's command, so a foreign removal fails NoForeignBoxDrop.
RemovedPartialIdxs(tr, tr2) ==
  {i \in 1..Len(tr) :
    tr[i].kind = "partial" /\
    ~\E j \in 1..Len(tr2) : tr2[j].ts = tr[i].ts /\ tr2[j].kind = "partial"}

JthRemovedIdx(tr, tr2, j) ==
  CHOOSE i \in RemovedPartialIdxs(tr, tr2) :
    Cardinality({m \in RemovedPartialIdxs(tr, tr2) : m < i}) = j - 1

DropRecords(tr, tr2, finalCmd) ==
  [j \in 1..Cardinality(RemovedPartialIdxs(tr, tr2)) |->
    [boxCmd |-> tr[JthRemovedIdx(tr, tr2, j)].cmd, finalCmd |-> finalCmd]]

TypeOK ==
  /\ history \in Histories
  /\ pending \in Seq(Frame)
  /\ delivered \in Seq(Frame)
  /\ transcript \in Seq(Frame)
  /\ seen \subseteq TsValues
  /\ retired \subseteq TsValues
  /\ replays \in {0, 1}
  /\ dropped \in Seq(DroppedPair)

Init ==
  /\ history \in Histories
  /\ pending = history
  /\ delivered = <<>>
  /\ transcript = <<>>
  /\ seen = {}
  /\ retired = {}
  /\ replays = 0
  /\ dropped = <<>>

Noop == [tr |-> transcript, seen |-> seen, ret |-> retired, drop |-> <<>>]

StepFor(f) ==
  IF RetireGuard(f.ts, retired)
  THEN Noop
  ELSE IF f.kind = "final" /\ SeenFinalGuard(f.ts, seen) /\ TsIdx(transcript, f.ts) # 0
  THEN LET s == FoldSink(transcript, TsIdx(transcript, f.ts), f)
       IN [tr |-> s.tr, seen |-> seen, ret |-> retired \cup s.ret, drop |-> s.drop]
  ELSE IF f.kind = "final"
  THEN LET s == FinalSink(transcript, f)
       IN [tr |-> s.tr, seen |-> seen \cup {f.ts}, ret |-> retired \cup s.ret, drop |-> s.drop]
  ELSE IF \E i \in 1..Len(transcript) : transcript[i].ts = f.ts
  THEN Noop
  ELSE [tr |-> Append(transcript, f), seen |-> seen \cup {f.ts}, ret |-> retired, drop |-> <<>>]

Deliver ==
  /\ pending # <<>>
  /\ LET f == Head(pending)
         u == StepFor(f)
     IN
       /\ transcript' = u.tr
       /\ seen' = u.seen
       /\ retired' = u.ret
       /\ dropped' = dropped \o u.drop
       /\ delivered' = Append(delivered, f)
       /\ pending' = Tail(pending)
       /\ history' = history
       /\ replays' = replays

ReplayAll ==
  /\ replays = 0
  /\ pending' = pending \o history
  /\ delivered' = delivered
  /\ transcript' = transcript
  /\ seen' = seen
  /\ retired' = retired
  /\ history' = history
  /\ replays' = 1
  /\ dropped' = dropped

Next == Deliver \/ ReplayAll

Spec == Init /\ [][Next]_vars

NoPartialFinalPair ==
  \A c \in Cmds :
    ~( /\ \E i \in 1..Len(transcript) : transcript[i].cmd = c /\ transcript[i].kind = "partial"
       /\ \E j \in 1..Len(transcript) : transcript[j].cmd = c /\ transcript[j].kind = "final" )

DeliveredFinalHasBox ==
  \A i \in 1..Len(delivered) :
    delivered[i].kind = "final" =>
      \E j \in 1..Len(transcript) :
        transcript[j].cmd = delivered[i].cmd /\ transcript[j].kind = "final"

NoForeignBoxDrop ==
  \A i \in 1..Len(dropped) : dropped[i].boxCmd = dropped[i].finalCmd

====
