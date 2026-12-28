---- MODULE McpToolSelectionLifecycle ----
\* Sources: McpToolSelection.select, McpToolSelection.reset, Task condensation paths, Task.initializeAttachedMcpTools.
\* Sink: the tool definitions advertised to the model.
\* Failure 1: a tool the user's latest message needs is unreachable because the selection was frozen at initialization.
\* Failure 2: condensation keeps every tool from earlier topics, so the selection grows across the whole task.
\* Failure 3: supplemental ranks continue after the search window, so the selection grows on every user message.
\* Failure 4: supplemental ranks grow the selection past the attach cap.
\* Invariant 1: TopicReachable — inside the window and below the cap, the model sees a tool for the current topic.
\* Invariant 2: PrunedSinceCondense — the selection holds at most one initial rank plus one supplement per turn
\*   since the last condensation.
\* Invariant 3: FrozenAfterWindow — after SearchTurns user turns since the last condensation, the selection does not grow.
\* Invariant 4: RollingCapped — supplemental ranks never grow the selection past MaxAttached.
\* Failure 5: a reader of the stored searchTurns value gets a value that differs from the other readers.
\* Invariant 5: SharedDefault. Each reader gets a valid stored value, 0 included, or else the shared default.
\* Source: the stored mcp.dynamicLoad.searchTurns. Sinks: ClineProvider.getState, getStateToPostToWebview,
\*   buildNativeToolsArrayWithRestrictions, and McpToolSelection.select. The first three use
\*   resolveMcpDynamicLoadSettings. select uses the value from buildNativeToolsArrayWithRestrictions.
\* Oracle: the schema. It rejects Unset and Invalid and accepts each natural number.
\* Expect (Failure 5): a null result. FalsyDefault, a reader that replaces 0 with the default, violates SharedDefault.
\* Oracle: the ranker returns relevant tools from scope, capped at k.
\* Scope: one task with up to MaxTurns user messages. The task message is turn 1. The catalog has two topic groups.
\* Expect: NoSupplement and TaskTextRerank violate TopicReachable. NoPrune violates PrunedSinceCondense.
\*   NoFreeze violates FrozenAfterWindow. NoCap violates RollingCapped.
\* Tests: mcpToolSelection.spec.ts covers the runtime behavior.
\* Finding: the history scan must run unconditionally. A pre-feature history item has no attachedMcpToolNames
\*   but has conversation history with tool_use blocks. Guarding the scan behind `initialized` loses those names.
\* Finding: TaskTextRerank shows the re-rank after condensation must use the latest user message.
\* Simplified: `initialized` equals phase # "idle". Resume was never enabled, so it and `persisted` are removed.
\*   PersistenceRetained held in every state by construction, so it and the SaveFail config are removed.
\*   SelectionBounded follows from PrunedSinceCondense.
\* Reload and identical-message rank deduplication are checked in McpSelectionEpoch.tla.
\* Review found that an absent snapshot did not clear the unioned disk names. Generation rules now clear them.
\* Finding: Condense first required model_ready. attemptApiRequest condenses between UserMessage and the tool build.
\* False alarm: FrozenAfterWindow first said selection' = selection. A Condense outside the window shrinks it.
\* Not modeled here: tool order. McpToolOrder.tla checks it. The claim of a fixed catalog order was false.
\* Baseline: Fixed holds. Each variant fails its invariant.
\* CI: PR 2323, job platform-unit-test, 0 covered, 1 added (SharedDefault), 0 gap.
\* The failure was a stale property test. It did not include searchTurns. The spec cannot express a stale test.
\* Findings (SharedDefault): no new defect (null result). The invariant is a static check of four readers.
\* Replay: a reader with `|| default` in resolveMcpDynamicLoadSettings fails mcp-dynamic-load.property.test.ts.
\* Cost: each config under 1 second.

\* Refactor expectation: null result. One history read derives query, message position, and window count.
\* Failures to prevent: a summary becomes the query, pre-summary turns close the window, or an empty first rank is not saved.
\* TopicReachable, FrozenAfterWindow, and MessageRanked in McpSelectionEpoch remain unchanged.
\* Refactor result: null result. Fixed and all six fault configs keep their verdicts. The fixed run has 43 states.
\* Replay: bypassing the summary guard fails three tests, including the new bounded-history property test.
\* A counter-guard mutation survives windows 1 and 2. Early stop limits its extra count to one older message.
\* Cost: 52 focused tests run in 1 second. No new model states or stored runtime variables were added.
\* Basis: https://refactoring.com/index.html recommends small steps with tests and unchanged observable behavior.
\* Review PR 2323 discussion_r4727986619: window 1 keeps only the initial selection, including legacy reloads.
\* Added input rule: supplements require SearchTurns > 1. The bounded-history property includes this contract.
\* Expect: null result for the existing domain, which uses SearchTurns = 2. All fault verdicts must stay unchanged.
\* Result: null result. Fixed holds in 43 states, and all six fault configs fail. The property passes windows 1 and 2.
\* Cost: the seven-config gate takes 11 seconds. Agent time was not measured.
\* Simplification expectation: null result. The runtime stages the union before ranking and commits after the epoch guard.
\* Failures to prevent: recovery exceeds ranking room, a stale rank commits, or a delayed save moves the cursor back.
\* Existing invariants and production properties remain the checks. No model transition changes are required.
\* Simplification result: null result. Fixed state counts stay 128 (epoch) and 43 (selection); all 13 fault configs fail.
\* Replay: all 158 focused selection and persistence tests pass, including bounded-history and snapshot-order properties.
\* Cost: focused tests take 4.6 seconds. Agent time and gate wall time were not measured.
\* Review ratchet: PR 2323 discussion_r4729239711 adds the window-1 input in McpToolSelectionWindowOneMC.
\* TopicReachable now requires an enabled supplemental window. Window 2 keeps its reachability check.
\* Review discussion_r4729239716 is a gap: a behavior model cannot check the strength of test assertions.
\* The disk reload test now checks the complete selected set after both builds. Round: 0 covered, 1 added, 1 gap.
\* Result: Fixed holds in 43 states. All six faults fail. The window-1 check holds in 36 states.
\* Scope refactor expectation: null result. Derive overlap directly from the catalog and selected names.
\* Failure to prevent: a live scope loses all selected tools without a full rank, or an empty selection reranks.
\* Source: McpToolSelection.select scope. Sink: fullRank. Existing scope-pair properties check both cases.
\* Keep initialized, epoch, and ranked cursor. Empty selections and delayed ranks need distinct state.
\* Scope refactor result: null result. All 20 TLC verdicts stay unchanged; all 175 focused tests pass.
\* The production scope model passes 530 states and 80 scenarios. All four selection fault injections fail.
\* Root tests pass all 14 tasks. Types and lint pass. Suppression counts are unchanged. Focused tests take 5.5 seconds.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.
\* Review ratchet: PR 2323 discussion_r4779685211. Tool output that holds the <user_message> text uses the window.
\* Source: tool_result content in readUserHistory. Sink: the window count and the rank query.
\* Gap in the earlier version: only user messages entered the history. Added action: ToolOutput. 0 covered, 1 added.
\* Expect: ToolOutputTurn, the code before this fix, fails TopicReachable. All other verdicts stay the same.
\* Result: Fixed holds in 43 states. ToolOutputTurn fails TopicReachable in 40 states. The finding reproduces.
\* Replay: the unfixed code skips the next user rank for 4 tool output shapes. A mention file block also hid the query.
\* Fix: only text blocks that start with the tag count. Follow-up answers also arrive as tagged text blocks.
\* Issue 579 adds mcp_load. Source: McpLoadTool.execute and McpToolSelection.load. Sink: the next tool build.
\* Failure 6: after the window closes or the cap fills, the model cannot get a tool for the current topic.
\* Invariant 6: LoadReachable. A load for the current topic attaches a tool for that topic.
\* Decision: a load ignores the window and the cap. Before issue 578, every scoped tool was attached.
\* So RollingCapped now limits supplements only. It is an action property.
\* Oracle: the ranker ranks the whole scope for the load query, capped at SearchK.
\* Load needs phase = "model_ready". McpToolSelection.load returns undefined until a build initializes it.
\* Not modeled here: scope. The next build intersects the selection with the current scope.
\*   McpLoadScope.tla checks that a load after an ungated build returns no hidden tool.
\* Expect: LoadCapped and LoadWindowed fail LoadReachable in McpToolSelectionLoadMC. Other verdicts stay.
\* Finding: the cap decision broke the RollingCapped state invariant. PrunedSinceCondense needed a load term.
\* Result: Fixed holds in 91 states and window 1 in 78. All eight earlier faults fail their earlier properties.
\* Replay: in production, a capped load fails 9 tests, a stale load 1, a moved cursor 12, and no queue 2.
\* Property test: mcpToolSelection.spec.ts "mcp_load" checks LoadReachable for 4 sizes and 3 window positions.
\* Cost: the 12-config gate for the three selection modules takes 10 seconds. Agent time was not measured.
\* Review round 1: 1 covered, 0 added, 2 gap. Covered: a load after a condensation. The Load precondition
\*   had it, and the code did not. Gap: telemetry names and result text are not state.
\* Simplification expectation: null result. select uses the limits that build-tools resolved. So WindowRead
\*   equals GateRead, and the readers drop from four to three. FalsyDefault must still fail SharedDefault.
\* Basis: https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/ checks input once at the boundary.
\* Not modeled: persist moves to the constructor. It is the same callback on each call, so no state changes.
\* Result: null result. Fixed holds in 91 states, window 1 and load in 78. FalsyDefault and all faults fail.
\* Replay: 407 focused tests pass. Without the load epoch guard, the resetDuringSave test fails.
\* Simplification expectation: null result. build-tools and loadMcpTools use the getState values as they are.
\*   GateRead becomes StateRead, so getState is the only parse. RawState, a getState without Resolve, must fail.
\* Failure to prevent: a condense path does not reset the selection. Task.onContextCondensed holds the reset.
\* Basis: Fowler, Introduce Parameter Object and Extract Function. King, parse at the boundary.
\* Result: null result. Fixed holds in 91 states. RawState, FalsyDefault and all faults fail.
\* Replay: a getState without Resolve fails 3 ClineProvider tests. No reset on condense fails 3 Task tests.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.
\* Review PR 2779 round 2: 2 covered, 0 added, 0 gap. The tooltip text was wrong, not the model.
\*   Covered: Condense sets selection to {} (thread 4733444686). Turn 1 is the task message (thread 4733444681).
\* Review PR 2779 round 3: 1 covered, 0 added, 0 gap. Catalog is the mode-scoped set (thread 4733662329).
\* Review PR 2779 round 4: 0 covered, 1 added, 0 gap. Spec finding: WebviewRead resolved again (thread 4735227272).
\*   Expect: Fixed holds and RawState fails. Result: as expected. Fixed holds in 141 states.
\* Manual test, task 01a22a0e: 1 added, 2 gap. Four mcp_load calls named jira_search_tickets and got none.
\* Failure 7: a load returns only attached tools, so an unattached relevant tool never comes.
\* Invariant 7: LoadAddsNew. If a relevant tool is not attached, a load attaches a new relevant tool.
\* Added: the load oracle may rank any relevant tools first. LoadAttached ranks the whole scope, as the code did.
\* Gap: an exact tool name in the query, and the name weight in Bm25Ranker. The spec treats the ranker as an oracle.
\* Expect: LoadAttached fails LoadAddsNew. Fixed, LoadCapped and LoadWindowed keep their verdicts.
\* Review PR 2777 round 2: 2 covered, 0 added, 5 gap. Expect: null result. All verdicts stay.
\*   Covered: a repeated query attaches the next match (thread 4735067963). LoadAddsNew requires it.
\*   Covered: a failed save (thread 4735067967). Each saveClineMessages writes the in-memory selection.
\*   Gap: a word such as "search" names a tool (thread 4735067978). The spec treats the ranker as an oracle.
\*   Gap: the doc ranking claim and three test assertions are not state (threads 4735067956,
\*   4735067959, 4735067971 and 4735067953).
\* Result: null result. All 13 verdicts stay. Without the identifier rule, 1 Bm25Ranker test fails.
\* Review PR 2777 round 3: 0 covered, 1 added, 3 gap.
\*   Added: a second load before condensation (thread 4735280401). One load could not check round 2's
\*   repeated query, so that verdict was wrong. loads counts to MaxLoads. LoadCached skips a repeat load.
\*   Gap: a qualified name such as mcp--slack--search or mcp__server__tool (threads 4735280407 and
\*   4735280413). The spec treats the ranker as an oracle. Gap: the doc ranking claim (thread 4735280393).
\* Expect: LoadCached fails LoadAddsNew on the second load. Fixed and the 13 earlier verdicts stay.
\* Result: as expected. 15 of 15 verdicts hold. Fixed has 141 states, load 120 and window 1 125.
\*   LoadCached uses SearchK = 1 and fails in 40 states. Fixed on that domain holds in 156.
\* Replay: a cache for a repeated query fails 13 mcpToolSelection tests. The old ranker fails 3 tests.
\* Cost: the 14-config gate takes 11 seconds. Agent time was not measured.
\* Simplification expectation: null result. Task has three condensation paths and one Condense action.
\*   Task.onContextCondensed keeps the reset in one place. load drops its empty-scope guard. The ranker
\*   returns no tools for an empty scope, as LoadResults does. All 14 verdicts must stay.
\* Basis: https://refactoring.guru/consolidate-duplicate-conditional-fragments moves code that each branch repeats.
\* Result: null result. 14 of 14 verdicts stay. 2384 focused tests and 3 e2e tests pass.
\* Replay: onContextCondensed without the reset fails 3 tests, for the manual and the emergency condense paths.
EXTENDS Integers, FiniteSets

CONSTANTS
    Catalog,         \* set of all tool names
    TopicA,          \* subset of Catalog: tools relevant to topic A
    TopicB,          \* subset of Catalog: tools relevant to topic B
    InitialK,        \* max tools from initial ranking
    SupplementalK,   \* max tools from supplemental ranking per turn
    SearchTurns,     \* user turns since the last condensation that still get a supplemental rank
    MaxAttached,     \* attach cap for supplemental ranks
    SearchK,         \* max tools from one load
    MaxLoads,        \* max loads between condensations. Two show a repeated query.
    MaxTurns,        \* max user turns to explore
    StoredValues,    \* stored searchTurns inputs. Negative numbers stand for rejected values.
    DefaultSearchTurns,
    Variant          \* "Fixed" or the name of one fault

VARIABLES
    selection,       \* set of tool names currently selected
    turn,            \* current user turn; the task message is turn 1
    topic,           \* current user topic: "A" or "B"
    phase,           \* "idle" (not initialized) | "needs_supplement" | "model_ready"
    condensedTurn,   \* turn of the last condensation (0 = never)
    toolTurns,       \* tool outputs since the last condensation that the code counted as user turns
    loads            \* loads since the last condensation

vars == <<selection, turn, topic, phase, condensedTurn, toolTurns, loads>>

TypeOK ==
    /\ selection \subseteq Catalog
    /\ turn \in 1..MaxTurns
    /\ topic \in {"A", "B"}
    /\ phase \in {"idle", "needs_supplement", "model_ready"}
    /\ condensedTurn \in 0..MaxTurns
    /\ toolTurns \in 0..MaxTurns
    /\ loads \in 0..MaxLoads

Max(a, b) == IF a > b THEN a ELSE b

RelevantTools == IF topic = "A" THEN TopicA ELSE TopicB

\* The code counts the user messages after the last summary. No counter is stored.
InWindow == turn - condensedTurn <= SearchTurns
CountedInWindow == turn + toolTurns - condensedTurn <= SearchTurns

\* The task text always describes the first topic. The latest user message describes the current one.
RankQueryTools == IF Variant = "TaskTextRerank" THEN TopicA ELSE RelevantTools

\* resolveMcpDynamicLoadSettings
Resolve(v) == IF v < 0 THEN DefaultSearchTurns ELSE v

\* Each reader gets the output of the reader before it. getState reads storage.
\* getStateToPostToWebview, build-tools and McpToolSelection.select use the getState value as it is.
StateRead(v) == IF Variant = "RawState" THEN v ELSE Resolve(v)
WebviewRead(v) == StateRead(v)
GateRead(v) == StateRead(v)
WindowRead(v) ==
    IF Variant = "FalsyDefault" /\ GateRead(v) = 0 THEN DefaultSearchTurns ELSE GateRead(v)

\* TLC and check.sh report a violation only for a state-level invariant, so it names a variable.
SharedDefault ==
    phase \in {"idle", "needs_supplement", "model_ready"} => \A v \in StoredValues :
        {StateRead(v), WebviewRead(v), GateRead(v), WindowRead(v)} = {IF v < 0 THEN DefaultSearchTurns ELSE v}

RankedResult(scope, k, topicTools) ==
    LET relevant == scope \cap topicTools
    IN  IF Cardinality(relevant) <= k THEN relevant
        ELSE CHOOSE s \in SUBSET relevant : Cardinality(s) = k

\* Room is negative when InitialK exceeds MaxAttached. The code must clamp it at 0.
CapTo(s, room) ==
    IF Cardinality(s) <= Max(room, 0) THEN s
    ELSE CHOOSE t \in SUBSET s : Cardinality(t) = Max(room, 0)

Supplement ==
    LET ranked == RankedResult(Catalog \ selection, SupplementalK, RelevantTools)
    IN  CASE Variant = "NoSupplement" -> {}
          [] Variant = "NoFreeze" -> CapTo(ranked, MaxAttached - Cardinality(selection))
          [] SearchTurns <= 1 \/ ~CountedInWindow -> {}
          [] Variant = "NoCap" -> ranked
          [] OTHER -> CapTo(ranked, MaxAttached - Cardinality(selection))

Init ==
    /\ selection = {}
    /\ turn = 1
    /\ topic = "A"
    /\ phase = "idle"
    /\ condensedTurn = 0
    /\ toolTurns = 0
    /\ loads = 0

\* The initial ranking runs at task start and again after each condensation.
InitialRank ==
    /\ phase = "idle"
    /\ selection' = RankedResult(Catalog, InitialK, RankQueryTools)
    /\ phase' = "model_ready"
    /\ UNCHANGED <<turn, topic, condensedTurn, toolTurns, loads>>

UserMessage ==
    /\ phase = "model_ready"
    /\ turn < MaxTurns
    /\ turn' = turn + 1
    /\ \E t \in {"A", "B"} : topic' = t
    /\ phase' = "needs_supplement"
    /\ UNCHANGED <<selection, condensedTurn, toolTurns, loads>>

\* A tool result holds the tag text, for example a file read. Only ToolOutputTurn counts it as a user turn.
ToolOutput ==
    /\ phase = "model_ready"
    /\ Variant = "ToolOutputTurn"
    /\ turn + toolTurns < MaxTurns
    /\ toolTurns' = toolTurns + 1
    /\ phase' = "needs_supplement"
    /\ UNCHANGED <<selection, turn, topic, condensedTurn, loads>>

\* Runs in buildNativeToolsArrayWithRestrictions before the model sees tools.
SupplementalRank ==
    /\ phase = "needs_supplement"
    /\ selection' = selection \cup Supplement
    /\ phase' = "model_ready"
    /\ UNCHANGED <<turn, topic, condensedTurn, toolTurns, loads>>

\* Condensation drops the selection. NoPrune leaves the selection as it is.
\* attemptApiRequest condenses after the user message and before the tool build, so needs_supplement is allowed.
Condense ==
    /\ phase \in {"model_ready", "needs_supplement"}
    /\ turn > condensedTurn
    /\ condensedTurn' = turn
    /\ toolTurns' = 0
    /\ loads' = 0
    /\ IF Variant = "NoPrune"
       THEN UNCHANGED <<selection, phase>>
       ELSE /\ selection' = {}
            /\ phase' = "idle"
    /\ UNCHANGED <<turn, topic>>

\* LoadAttached ranks the whole scope, so attached tools can take every SearchK slot.
LoadScope == IF Variant = "LoadAttached" THEN Catalog ELSE Catalog \ selection

\* Oracle: the ranker can put any relevant tools of the scope first.
LoadResults ==
    LET relevant == LoadScope \cap RelevantTools
        n == IF Cardinality(relevant) <= SearchK THEN Cardinality(relevant) ELSE SearchK
    IN  {r \in SUBSET relevant : Cardinality(r) = n}

\* LoadCached returns nothing for a repeat load, as an idempotency cache would.
LoadResult(ranked) ==
    CASE Variant = "LoadWindowed" /\ ~InWindow -> {}
      [] Variant = "LoadCached" /\ loads > 0 -> {}
      [] Variant = "LoadCapped" -> CapTo(ranked \ selection, MaxAttached - Cardinality(selection))
      [] OTHER -> ranked

\* The model calls mcp_load after a gated build. A load does not count as a user message.
Load ==
    /\ phase = "model_ready"
    /\ loads < MaxLoads
    /\ loads' = loads + 1
    /\ \E ranked \in LoadResults : selection' = selection \cup LoadResult(ranked)
    /\ UNCHANGED <<turn, topic, phase, condensedTurn, toolTurns>>

Next == InitialRank \/ UserMessage \/ ToolOutput \/ SupplementalRank \/ Condense \/ Load

Spec == Init /\ [][Next]_vars

TopicReachable ==
    (phase = "model_ready" /\ InWindow /\ SearchTurns > 1 /\ Cardinality(selection) < MaxAttached)
        => RelevantTools \cap selection # {}

PrunedSinceCondense ==
    Cardinality(selection) <= InitialK + SupplementalK * (turn - condensedTurn) + SearchK * loads

\* A load can pass the cap. A supplement never grows the selection past it.
RollingCapped == [][SupplementalRank => Cardinality(selection') <= Max(Cardinality(selection), MaxAttached)]_vars

LoadReachable == [][Load => RelevantTools \cap selection' # {}]_vars

LoadAddsNew == [][Load /\ RelevantTools \ selection # {} => (selection' \ selection) \cap RelevantTools # {}]_vars

FrozenAfterWindow == [][phase = "needs_supplement" /\ ~InWindow => selection' \subseteq selection]_vars

====
