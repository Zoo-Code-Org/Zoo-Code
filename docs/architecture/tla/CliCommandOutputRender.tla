---- MODULE CliCommandOutputRender ----
\* Models the CLI transcript sink for command_output frames:
\* apps/cli/src/ui/hooks/useMessageHandlers.ts handleSayMessage -> useCLIStore addMessage.
\* Source: say frames from the extension host. A command streams one or more
\* partial frames, then one finalized frame. Task#say folds the final into the
\* tail partial only, so when another message moved the tail the final arrives
\* under a NEW ts and the two frame ids differ. A state snapshot replays the
\* full history later.
\* Sink: the rendered box list in the store transcript.
\* Failure: a command's output renders twice - the partial streaming frame and
\* the final frame both display - so the transcript shows duplicated blocks.
\* Fixed sink: a final frame drops the live partial box of its command, retires
\* that box id (a retired id never renders again), and appends the final box
\* once; a seen final id never renders again; a partial frame whose id already
\* has a box updates it in place (content is an oracle).
\* Invariants:
\*   NoPartialFinalPair   - no command shows both a partial box and a final box.
\*   DeliveredFinalHasBox - every delivered final frame leaves a box for its
\*                          command (the fix must not swallow finals).
\* Variants (operators in CliCommandOutputRenderMC.tla):
\*   NoDrop     - the final appends without dropping the live partial box. The
\*                code before the fix. Fails NoPartialFinalPair (live trace).
\*   NoRetire   - the retirement guard is off, so a state replay re-adds the
\*                replaced partial box. Fails NoPartialFinalPair (replay trace).
\*   NoFinalBox - the final box append is suppressed; the drop stays. An
\*                over-aggressive fix. Fails DeliveredFinalHasBox.
\* Expect before the run: base holds; each variant fails exactly its named
\* invariant.
\* Result: base holds in 176 distinct states. NoDrop fails NoPartialFinalPair
\* on the live trace (partial ts=1, final ts=11 appended, pair kept). NoRetire
\* fails NoPartialFinalPair on the replay trace. NoFinalBox fails
\* DeliveredFinalHasBox. Null result: no invariant found a defect in the fixed
\* sink design; the spec pins the two guards the fix adds.
\* Tests: apps/cli/src/ui/hooks/__tests__/useMessageHandlers.test.tsx - the
\* property sweep mirrors both invariants over all 16 histories (7 fail on the
\* unfixed code), plus targeted new-ts, same-ts fold, replay and no-final
\* cases (14 pre-fix failures total across hook and store suites).
\* The code's same-ts fold refreshes the rendered box in place; the model sees
\* only the box count, so it stays a Noop.
\* Not modeled: frame text, other say kinds, the webview, the JSON emitter
\* path, aborts without a final, delivery-order interleaving across commands
\* (the extension serializes command frames sequentially).
\* Cost: TLC runs in seconds (176 distinct states on the base cfg, under 5 s).

EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Cmds                  \* command executions, delivered in numeric order
CONSTANT Histories             \* admissible frame histories (set in the MC module)
CONSTANT FinalSink(_, _)       \* (transcript, finalFrame) -> [tr |-> ..., ret |-> ...]
CONSTANT RetireGuard(_, _)     \* (ts, retired): this frame's box was replaced
CONSTANT SeenFinalGuard(_, _)  \* (ts, seen): this final id already rendered

VARIABLES pending, history, delivered, transcript, seen, retired, replays

vars == <<pending, history, delivered, transcript, seen, retired, replays>>

PartialTs(c) == c
FinalTs(c, n) == IF n THEN c + 10 ELSE c

PartialFrame(c) == [cmd |-> c, kind |-> "partial", ts |-> PartialTs(c)]
FinalFrame(c, n) == [cmd |-> c, kind |-> "final", ts |-> FinalTs(c, n)]

TsValues == UNION { {PartialTs(c), FinalTs(c, TRUE), FinalTs(c, FALSE)} : c \in Cmds }

Frame == [cmd: Cmds, kind: {"partial", "final"}, ts: TsValues]

PartialIdxs(tr, c) == {i \in 1..Len(tr) : tr[i].cmd = c /\ tr[i].kind = "partial"}
LivePartialIdx(tr, c) ==
  IF PartialIdxs(tr, c) = {} THEN 0
  ELSE (CHOOSE i \in PartialIdxs(tr, c) : \A j \in PartialIdxs(tr, c) : j <= i)

RemoveAt(tr, i) == [j \in 1..(Len(tr) - 1) |-> IF j < i THEN tr[j] ELSE tr[j + 1]]

TypeOK ==
  /\ history \in Histories
  /\ pending \in Seq(Frame)
  /\ delivered \in Seq(Frame)
  /\ transcript \in Seq(Frame)
  /\ seen \subseteq TsValues
  /\ retired \subseteq TsValues
  /\ replays \in {0, 1}

Init ==
  /\ history \in Histories
  /\ pending = history
  /\ delivered = <<>>
  /\ transcript = <<>>
  /\ seen = {}
  /\ retired = {}
  /\ replays = 0

Noop == [tr |-> transcript, seen |-> seen, ret |-> retired]

StepFor(f) ==
  IF RetireGuard(f.ts, retired)
  THEN Noop
  ELSE IF f.kind = "final" /\ SeenFinalGuard(f.ts, seen)
  THEN Noop
  ELSE IF f.kind = "final"
  THEN LET s == FinalSink(transcript, f)
       IN [tr |-> s.tr, seen |-> seen \cup {f.ts}, ret |-> retired \cup s.ret]
  ELSE IF \E i \in 1..Len(transcript) : transcript[i].ts = f.ts
  THEN Noop
  ELSE [tr |-> Append(transcript, f), seen |-> seen \cup {f.ts}, ret |-> retired]

Deliver ==
  /\ pending # <<>>
  /\ LET f == Head(pending)
         u == StepFor(f)
     IN
       /\ transcript' = u.tr
       /\ seen' = u.seen
       /\ retired' = u.ret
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

====
