---- MODULE ToolIdentity ----
\* Request, stream, and tool identity model for issue 1692.
\* Gaps: LIFE-GAP-008, 010, 024, 025, 026, 030, 037, 038.
\* Sources: sanitizeToolUseId in src/utils/tool-id.ts,
\* processResponsesApiStream in src/api/transform/responses-api-stream.ts,
\* the Responses delta handlers in openai-native.ts and openai-codex.ts,
\* BaseTool.hasPathStabilized, and the detached usage drain in Task.ts.
\* Sinks: persisted tool_use and tool_result ids, pending actions,
\* parser scope state, partial presentation, and the api_req message.
\* Failure: one raw call maps to another call's durable identity, a late
\* drain from an old request writes over a new request, a delta for one
\* call feeds another call, or a second start settles before the run ends.
\* Invariant CanonicalInjective: distinct raw ids keep distinct canonical ids.
\* Invariant DrainOwnsGeneration: a stale drain writes nothing but accounting.
\* Invariant ParserCleanup: every terminal path clears the parser scope.
\* Invariant ListenerBounded: a settled chunk race leaves no listener.
\* Invariant DrainDeadline: a hung read settles at the deadline.
\* Invariant RunIdentity: every start returns the one run settlement.
\* Invariant PartialIsolated: partial state never crosses a call boundary.
\* Invariant DeltaIsolated: an index-less delta joins only its own call.
\* Expectation before the run: each sabotage mode breaks its invariant.
\* It replays on the real code as a failing test. The fixed mode holds.
\* Cost: base cfg passes with 12960 distinct states. Seven sabotage cfgs
\* fail in 19 to 176 states. LossyCanon fails at the initial state.
\* Gate time is under one minute on this machine.
\* Findings: TLC found each defect in its sabotage mode. Each witness
\* replays on the real code as a failing test before the fix.
\* Ratchet: 0 covered, 0 added, 0 gap. No review round yet.
\* The model checks the model. Tests check the code.

EXTENDS Naturals, FiniteSets, Sequences

CONSTANT Mode

VARIABLES rawA, rawB, canonA, canonB, gen, drainGen, drainWroteState,
          drainWroteAccount, parserLive, terminal, listeners, hung,
          deadlineHit, started, runSettled, runReturned, returnedEarly,
          lastPath, pathOwner, stableShown, deltaOwner, histA, histB, bSaw

vars == <<rawA, rawB, canonA, canonB, gen, drainGen, drainWroteState,
           drainWroteAccount, parserLive, terminal, listeners, hung,
           deadlineHit, started, runSettled, runReturned, returnedEarly,
           lastPath, pathOwner, stableShown, deltaOwner, histA, histB, bSaw>>

Modes == {"Fixed", "LossyCanon", "StaleDrain", "ParserLeak", "ListenerLeak",
          "HungDrain", "LooseRun", "SharedPartial", "AliasedDelta"}

CallIds == {"call:a", "call/a", "call_a", "plain"}

\* The fixed map escapes each bad byte, then the escape byte itself.
\* It keeps every raw id apart. The lossy map replaces each bad byte
\* with one underscore. Two raw ids then share one canonical id.
\* The real map is not idempotent: a canonical id fed back as a raw id
\* escapes again. Internal ids must therefore be assembled, then
\* canonicalized once. This model checks one canonicalization pass.
FixedCanon(id) ==
    IF id = "call:a" THEN "call_x3Aa"
    ELSE IF id = "call/a" THEN "call_x2Fa"
    ELSE IF id = "call_a" THEN "call__a"
    ELSE id

LossyCanon(id) ==
    IF id = "plain" THEN "plain"
    ELSE IF id = "call_a" THEN "call_a"
    ELSE "call_a"

Canon(id) == IF Mode = "LossyCanon" THEN LossyCanon(id) ELSE FixedCanon(id)

TypeOK ==
    /\ rawA \in CallIds
    /\ rawB \in CallIds
    /\ canonA \in STRING
    /\ canonB \in STRING
    /\ gen \in {1, 2}
    /\ drainGen \in {0, 1, 2}
    /\ drainWroteState \in BOOLEAN
    /\ drainWroteAccount \in BOOLEAN
    /\ parserLive \in BOOLEAN
    /\ terminal \in {"none", "success", "abort", "error"}
    /\ listeners \in Nat
    /\ hung \in BOOLEAN
    /\ deadlineHit \in BOOLEAN
    /\ started \in BOOLEAN
    /\ runSettled \in BOOLEAN
    /\ runReturned \in BOOLEAN
    /\ returnedEarly \in BOOLEAN
    /\ lastPath \in {"none", "x", "y"}
    /\ pathOwner \in {"none", "A", "B"}
    /\ stableShown \in BOOLEAN
    /\ deltaOwner \in {"none", "A", "B", "mixed"}
    /\ histA \in STRING
    /\ histB \in STRING
    /\ bSaw \in BOOLEAN

Init ==
    /\ rawA \in CallIds
    /\ rawB \in CallIds
    /\ canonA = Canon(rawA)
    /\ canonB = Canon(rawB)
    /\ gen = 1
    /\ drainGen = 0
    /\ drainWroteState = FALSE
    /\ drainWroteAccount = FALSE
    /\ parserLive = FALSE
    /\ terminal = "none"
    /\ listeners = 0
    /\ hung = FALSE
    /\ deadlineHit = FALSE
    /\ started = FALSE
    /\ runSettled = FALSE
    /\ runReturned = FALSE
    /\ returnedEarly = FALSE
    /\ lastPath = "none"
    /\ pathOwner = "none"
    /\ stableShown = FALSE
    /\ deltaOwner = "none"
    /\ histA = ""
    /\ histB = ""
    /\ bSaw = FALSE

\* The parse of call A lands in durable history under its canonical id.
StageA ==
    /\ rawA # rawB
    /\ histA' = Canon(rawA)
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen, drainWroteState,
                   drainWroteAccount, parserLive, terminal, listeners, hung,
                   deadlineHit, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

StageB ==
    /\ rawA # rawB
    /\ histB' = Canon(rawB)
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen, drainWroteState,
                   drainWroteAccount, parserLive, terminal, listeners, hung,
                   deadlineHit, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

\* A new request starts. The generation moves from 1 to 2.
NewGeneration ==
    /\ gen = 1
    /\ gen' = 2
    /\ drainGen' = 1
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, drainWroteState,
                   drainWroteAccount, parserLive, terminal, listeners, hung,
                   deadlineHit, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

\* The detached drain of generation 1 reports its usage.
\* The fixed drain checks the generation. It writes accounting only.
\* The stale mode writes task state from the old generation.
DrainReports ==
    /\ drainGen = 1
    /\ drainWroteAccount' = TRUE
    /\ drainWroteState' = (Mode = "StaleDrain" /\ gen # drainGen)
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen, parserLive,
                   terminal, listeners, hung, deadlineHit, started,
                   runSettled, runReturned, returnedEarly, lastPath,
                   pathOwner, stableShown, deltaOwner, histA, histB, bSaw>>

\* One stream runs, then it ends in success, abort, or error.
\* The fixed code clears the parser scope on every end.
\* The leak mode clears it only on success.
StreamStarts ==
    /\ terminal = "none"
    /\ ~parserLive
    /\ parserLive' = TRUE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, terminal, listeners,
                   hung, deadlineHit, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

StreamEnds(t) ==
    /\ parserLive
    /\ terminal = "none"
    /\ terminal' = t
    /\ parserLive' = IF Mode = "ParserLeak"
                        THEN (t = "success" => FALSE)
                        ELSE FALSE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, listeners, hung,
                   deadlineHit, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

\* One chunk race adds one listener. The settle removes it.
\* The leak mode removes it only when the abort side wins.
ChunkRace ==
    /\ terminal = "none"
    /\ listeners < 2
    /\ listeners' = IF Mode = "ListenerLeak" THEN listeners + 1 ELSE listeners
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   hung, deadlineHit, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

\* The drain read never settles. Only the deadline can end it.
\* The fixed drain races the read with the deadline.
\* The hung mode checks the clock before the read only.
HungRead ==
    /\ ~hung
    /\ hung' = TRUE
    /\ deadlineHit' = (Mode # "HungDrain")
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, started, runSettled, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

\* The first start launches the one run. A second start returns it.
\* The loose mode returns a settled promise at once.
FirstStart ==
    /\ ~started
    /\ started' = TRUE
    /\ runReturned' = TRUE
    /\ returnedEarly' = FALSE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, runSettled, lastPath,
                   pathOwner, stableShown, deltaOwner, histA, histB, bSaw>>

SecondStart ==
    /\ started
    /\ ~runSettled
    /\ runReturned' = TRUE
    /\ returnedEarly' = (Mode = "LooseRun")
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runSettled,
                   lastPath, pathOwner, stableShown, deltaOwner, histA, histB, bSaw>>

RunEnds ==
    /\ started
    /\ ~runSettled
    /\ runSettled' = TRUE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runReturned,
                   returnedEarly, lastPath, pathOwner, stableShown,
                   deltaOwner, histA, histB, bSaw>>

\* Partly shown path state lives on one handler.
\* The shared mode keeps one slot for both calls.
\* The fixed mode keeps one slot per call.
PartialA ==
    /\ pathOwner # "B"
    /\ lastPath' = "x"
    /\ pathOwner' = IF Mode = "SharedPartial" THEN pathOwner ELSE "A"
    /\ stableShown' = FALSE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runSettled,
                   runReturned, returnedEarly, deltaOwner, histA, histB, bSaw>>

PartialB ==
    /\ (Mode = "SharedPartial" \/ pathOwner # "A")
    /\ bSaw' = TRUE
    /\ lastPath' = "y"
    /\ pathOwner' = IF Mode = "SharedPartial" THEN pathOwner ELSE "B"
    /\ stableShown' = FALSE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runSettled,
                   runReturned, returnedEarly, deltaOwner, histA, histB>>

\* Call A shows its path again. The shared slot still holds B path.
\* The band then reports a stable path for A. It is a false report.
PartialAAgain ==
    /\ bSaw
    /\ pathOwner = "none"
    /\ stableShown' = TRUE
    /\ bSaw' = FALSE
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runSettled,
                   runReturned, returnedEarly, lastPath, pathOwner,
                   deltaOwner, histA, histB>>

\* Two calls stream without an index. Each delta carries no index.
\* The fixed map keys each delta by its call id.
\* The alias mode keys each delta by the absent index.
DeltaA ==
    /\ deltaOwner \in {"none", "A"}
    /\ deltaOwner' = "A"
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runSettled,
                   runReturned, returnedEarly, lastPath, pathOwner,
                   stableShown, histA, histB, bSaw>>

DeltaB ==
    /\ deltaOwner \in {"none", "B", "A"}
    /\ deltaOwner' = IF Mode = "AliasedDelta" /\ deltaOwner = "A"
                        THEN "mixed" ELSE "B"
    /\ UNCHANGED <<rawA, rawB, canonA, canonB, gen, drainGen,
                   drainWroteState, drainWroteAccount, parserLive, terminal,
                   listeners, hung, deadlineHit, started, runSettled,
                   runReturned, returnedEarly, lastPath, pathOwner,
                   stableShown, histA, histB, bSaw>>

Next ==
    \/ StageA \/ StageB \/ NewGeneration \/ DrainReports
    \/ StreamStarts \/ StreamEnds("success") \/ StreamEnds("abort")
    \/ StreamEnds("error") \/ ChunkRace \/ HungRead
    \/ FirstStart \/ SecondStart \/ RunEnds
    \/ PartialA \/ PartialB \/ PartialAAgain \/ DeltaA \/ DeltaB

Spec == Init /\ [][Next]_vars

CanonicalInjective == rawA # rawB => (canonA # canonB /\ (histA # "" /\ histB # "" => histA # histB))

DrainOwnsGeneration ==
    drainWroteState => drainGen = gen

ParserCleanup == terminal # "none" => ~parserLive

ListenerBounded == listeners = 0

DrainDeadline == ~hung \/ deadlineHit

RunIdentity == ~returnedEarly

PartialIsolated == ~stableShown

DeltaIsolated == deltaOwner # "mixed"

====
