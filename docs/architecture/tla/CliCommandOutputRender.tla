---- MODULE CliCommandOutputRender ----
\* Models the CLI transcript sink for command_output frames:
\* apps/cli/src/ui/hooks/useMessageHandlers.ts handleSayMessage -> useCLIStore addMessage.
\* Source: say frames from the extension host. A command streams one or more
\* partial frames, then one finalized frame. Task#say folds the final into the
\* tail partial only, so when another message moved the tail the final arrives
\* under a NEW ts and the two frame ids differ. A state snapshot replays the
\* full history later. A backgrounded command's final can arrive after the
\* NEXT command's partial (agent-timeout background transition).
\* Sink: the rendered box list in the store transcript. Each frame carries a
\* data payload; the producer contract makes a partial's data a PREFIX of its
\* own final's data (OutputManager.streamContent deltas rely on the same
\* property). Frame data stands in for text content.
\* Failure: a command's output renders twice - the partial streaming frame and
\* the final frame both display - so the transcript shows duplicated blocks.
\* A second failure: a final retires the WRONG command's live box (the
\* background trace), swallowing another command's live output.
\* Fixed sink: a final frame drops the live partial box whose data is the
\* LONGEST prefix of the final's data (ties keep the earliest box), retires
\* that box id (a retired id never renders again), and appends the final box
\* once; no prefix match means no drop; a seen final id never renders again;
\* a partial frame whose id already has a box updates it in place (content is
\* an oracle).
\* Invariants:
\*   NoPartialFinalPair   - no command shows both a partial box and a final box.
\*   DeliveredFinalHasBox - every delivered final frame leaves a box for its
\*                          command (the fix must not swallow finals).
\*   NoForeignBoxDrop     - every box a final removed was a data prefix of
\*                          that final (never a foreign live box).
\* Variants (operators in CliCommandOutputRenderMC.tla):
\*   NoDrop        - the final appends without dropping the live partial box.
\*                   The code before the first fix. Fails NoPartialFinalPair.
\*   NoRetire      - the retirement guard is off, so a state replay re-adds the
\*                   replaced partial box. Fails NoPartialFinalPair (replay).
\*   NoFinalBox    - the final box append is suppressed; the drop stays. An
\*                   over-aggressive fix. Fails DeliveredFinalHasBox.
\*   PositionalDrop - the drop picks the NEWEST live partial instead of the
\*                   longest prefix match (the code before the review-2 fix).
\*                   Fails NoForeignBoxDrop on the background trace.
\* Expect before the run: base holds; each variant fails exactly its named
\* invariant (the PositionalDrop cfg lists NoForeignBoxDrop first: the
\* positional drop can also strand a delivered final on other traces, and TLC
\* halts at the first violated invariant).
\* Result: base holds in 232 distinct states. NoDrop fails NoPartialFinalPair
\* on the live trace. NoRetire fails NoPartialFinalPair on the replay trace.
\* NoFinalBox fails DeliveredFinalHasBox. PositionalDrop fails
\* NoForeignBoxDrop on the background trace (final of command 1 retires the
\* live box of command 2). Null result on the fixed sink: no invariant found
\* a further defect.
\* Tests: apps/cli/src/ui/hooks/__tests__/useMessageHandlers.test.tsx - the
\* property sweep mirrors the invariants over all 20 histories (sequential 16
\* plus the 4 background orders); the 4 review-2 tests fail on the positional
\* code (5 pre-fix failures with the fold and store cases).
\* The code's same-ts fold replaces the box through addMessage (fresh
\* toolData, debounced update dropped); the model sees only box presence, so
\* it stays a Noop.
\* Review ratchet (PR 2842): 2 added (prefix-correlated drop + NoForeignBoxDrop
\* from the two Major findings), 1 covered (stale toolData on the fold is
\* content-level; box-presence invariants already expressed it), 1 gap (frame
\* text itself is not modeled; data stands in for it).
\* Not modeled: frame text, other say kinds, the webview, the JSON emitter
\* path, aborts without a final, delivery-order interleaving across commands
\* (the extension serializes command frames sequentially).
\* Cost: TLC runs in seconds (232 distinct states on the base cfg, under 5 s).

EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Cmds                  \* command executions, delivered in numeric order
CONSTANT Histories             \* admissible frame histories (set in the MC module)
CONSTANT FinalSink(_, _)       \* (transcript, finalFrame) -> [tr |-> ..., ret |-> ..., drop |-> ...]
CONSTANT RetireGuard(_, _)     \* (ts, retired): this frame's box was replaced
CONSTANT SeenFinalGuard(_, _)  \* (ts, seen): this final id already rendered

VARIABLES pending, history, delivered, transcript, seen, retired, replays, dropped

vars == <<pending, history, delivered, transcript, seen, retired, replays, dropped>>

PartialTs(c) == c
FinalTs(c, n) == IF n THEN c + 10 ELSE c

\* data payloads: a partial's data is a prefix of its own final's data.
PartialData(c) == <<c>>
FinalData(c, n) == <<c, IF n THEN 1 ELSE 0>>
DataDomain == UNION { {PartialData(c), FinalData(c, TRUE), FinalData(c, FALSE)} : c \in Cmds }

PartialFrame(c) == [cmd |-> c, kind |-> "partial", ts |-> PartialTs(c), data |-> PartialData(c)]
FinalFrame(c, n) == [cmd |-> c, kind |-> "final", ts |-> FinalTs(c, n), data |-> FinalData(c, n)]

TsValues == (UNION { {PartialTs(c), FinalTs(c, TRUE), FinalTs(c, FALSE)} : c \in Cmds })

Frame == [cmd: Cmds, kind: {"partial", "final"}, ts: TsValues, data: DataDomain]
DroppedPair == [boxData: DataDomain, finalData: DataDomain]

Prefix(s, t) == /\ Len(s) <= Len(t)
                /\ \A k \in 1..Len(s) : s[k] = t[k]

PartialIdxs(tr, c) == {i \in 1..Len(tr) : tr[i].cmd = c /\ tr[i].kind = "partial"}
LivePartialIdx(tr, c) ==
  IF PartialIdxs(tr, c) = {} THEN 0
  ELSE (CHOOSE i \in PartialIdxs(tr, c) : \A j \in PartialIdxs(tr, c) : j <= i)

\* The longest data-prefix match among live partial boxes; ties keep the
\* earliest box. 0 when no live partial data prefixes the final's data.
PrefixCandidates(tr, f) == {i \in 1..Len(tr) : tr[i].kind = "partial" /\ Prefix(tr[i].data, f.data)}
PrefixMatchIdx(tr, f) ==
  IF PrefixCandidates(tr, f) = {} THEN 0
  ELSE LET lens == {Len(tr[i].data) : i \in PrefixCandidates(tr, f)}
           best == (CHOOSE m \in lens : \A n \in lens : n <= m)
       IN (CHOOSE i \in {i \in PrefixCandidates(tr, f) : Len(tr[i].data) = best} :
            \A j \in {j \in PrefixCandidates(tr, f) : Len(tr[j].data) = best} : i <= j)

RemoveAt(tr, i) == [j \in 1..(Len(tr) - 1) |-> IF j < i THEN tr[j] ELSE tr[j + 1]]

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
  ELSE IF f.kind = "final" /\ SeenFinalGuard(f.ts, seen)
  THEN Noop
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
      \E j \in 1..Len(transcript) : transcript[j].cmd = delivered[i].cmd

NoForeignBoxDrop ==
  \A i \in 1..Len(dropped) : Prefix(dropped[i].boxData, dropped[i].finalData)

====
