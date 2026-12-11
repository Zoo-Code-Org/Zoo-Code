---- MODULE ToolRouterIndexScope ----
\* Models the alias-scope lifecycle of ToolRouter.search in
\* src/services/tools/ToolRouter.ts (issue 2338, PR 2669 round 7).
\* Source: search(query, scopedTools, k) builds the index, ranks it, and
\* records the ranked pairs under the router's ledger scope.
\* Sink: parseMcpToolName of a returned name (the ledger resolves it).
\* The ledger itself is the oracle, not the model: a record under an ended
\* scope is refused (CR 4728243023) and a scope end releases its records.
\* McpToolNameLedger.tla models that machinery; this spec models the caller.
\* Failure 1 (CR thread 4802034468, Major): the build records a pair for
\* every scopedTools entry before the dedup keeps the first tool per name.
\* Two entries that sanitize to one function name both record, so the
\* name the router still advertises carries two live pairs and refuses.
\* Failure 2 (CR thread 4802034468, Major): a changed content key replaces
\* the index but keeps the alias scope. Two generations record different
\* pairs under one live scope, so the new tool's name becomes ambiguous
\* until the next server-list change.
\* Failure 3 (CR thread 4802034480, Minor): search reads the current scope
\* after the rank await. An invalidate during the wait makes the old
\* results record under the replacement scope, where a later pair with
\* the same generated name becomes ambiguous.
\* Invariants: OneLivePair (one live pair per generated name; the
\* opposite of Failure 1's harm), OneKeyPerScope (the live scope was
\* built for one content key; the opposite of Failure 2), HoldInBuildScope
\* (a landed hold records under the scope that built its index; the
\* opposite of Failure 3), ReturnedNameResolves (a returned name resolves
\* to the returned pair, or the ledger lost it and the split answers).
\* Actions: Build (a search sees a content key; a key change rotates the
\* scope and the index; the same key keeps both), Invalidate (a
\* server-list change clears the index and rotates the scope; an
\* in-flight rank survives), StartRank (the rank starts and captures the
\* index's scope and its generation's pair for the shared name),
\* FinishRank (the rank lands its pair under the captured scope; the
\* ledger refuses an ended scope), Call (the model calls the last
\* returned name, once).
\* The dedup contract is a guard: StartRank offers the generation's
\* established pair for the shared name, or either pair when the
\* generation has none yet. One index maps one name to one pair, so a
\* generation never offers a second one.
\* Simplifications: one pending rank (the latest StartRank wins the slot;
\* an overwritten rank's results never land), one shared function name
\* (the two original pairs pa and pb both sanitize to it - that collision
\* is the premise of all three findings), no lifetime-pair history (a
\* released name answers SplitOnly; McpToolNameLedger models the collapse
\* rule), the router holds one live scope at a time (invalidate and
\* rotate end the previous one).
\* | Config                        | Variant                        | Verdict |
\* | ToolRouterIndexScope.cfg      | implemented behavior           | holds (276 distinct states) |
\* | ...PreDedup.cfg               | records before the dedup       | fails OneLivePair (2 states) |
\* | ...NoRotation.cfg             | a key change keeps the scope   | fails OneKeyPerScope (5 states) |
\* | ...WrongScope.cfg             | the rank records the current scope | fails HoldInBuildScope (47 states; only invariant checked) |
\* Cost (measured 2026-12-11 on this box: Temurin 21 user-space JRE,
\* tla2tools 1.7.4, -XX:+UseParallelGC, one JVM run per cfg): base 1.5 s
\* for 276 states, PreDedup 1.6 s for 2, NoRotation 1.7 s for 5,
\* WrongScope 1.6 s for 47. One full trial, all four cfgs, is about
\* 7 s of TLC runtime. Implementation footprint: one 251-line contract
\* module, one 61-line MC module, four cfgs, first written and verified
\* in PR 2669 round 7; round 8 changed cfg invariants and this header
\* only.
\* Expected before the fixes: PreDedup and NoRotation leave two live
\* pairs under one name, so a call refuses; WrongScope leaves the stale
\* hold in the replacement scope.
\* Review ratchet (PR 2669 round 7): 3 added (CR 4802034468 finding 1:
\* OneLivePair with PreDedup; CR 4802034468 finding 2: OneKeyPerScope
\* with NoRotation; CR 4802034480: HoldInBuildScope with WrongScope),
\* 1 covered (CR 4802034453: the fixture sharpens the record-only-
\* advertised contract that the modeled Advertise shape already
\* expresses; mcp_server.spec.ts pins it at the lowest layer), 1 gap
\* (CR 4802034435: the presenter's check-before-validate ordering sits
\* outside this spec's source and sink, and the resolution refusal it
\* surfaces is AmbiguousNamesRefuse in McpToolNameLedger; pinned by
\* Task.streaming-tool-calls.spec.ts and the presenter tests).
\* Review ratchet (PR 2669 round 8): 2 added (CR 4865735345: the
\* WrongScope sabotage now checks only HoldInBuildScope, so a competing
\* OneLivePair failure cannot mask a vacuous HoldInBuildScope; CR
\* 4865735332: this header records the measured runtime and cost), 1
\* covered (CR 4865735366: the scope-race test drives the real ranker
\* through the search await this spec's HoldInBuildScope models), 1 gap
\* (CR 4865735354: the presenter replays the refusal stored on the
\* placeholder, which sits outside this spec's source and sink; pinned
\* by Task.streaming-tool-calls.spec.ts). Totals over rounds 7-8:
\* covered 2, added 5, gap 2.

EXTENDS Naturals, FiniteSets

CONSTANTS Keys, Pairs, Scopes

VARIABLES
    \* The content key of the current index; None when no index exists.
    idxKey,
    \* The scope that built the current index; None when no index exists.
    idxScope,
    \* The router's one live ledger scope (the constructor's, then each rotate's).
    scope,
    \* Every scope token handed out; tokens never repeat.
    created,
    \* Tokens whose records the ledger released.
    ended,
    \* The content keys the live scope has built. A rotate resets it.
    scopeKeys,
    \* One rank slot: whether a rank is in flight, the scope it captured,
    \* and the pair its results carry.
    pending, pendScope, pendPair,
    \* The pair the current generation's shared name maps to (the dedup
    \* survivor), per scope token.
    genPairOf,
    \* The pair the last search returned.
    retPair,
    \* Live holds: <<recScope, buildScope, pair>>. recScope is the scope
    \* the record landed under; buildScope is the scope that built the
    \* index the rank ranked.
    holds,
    \* The probe: what a call of the returned name resolves to, and the
    \* pair the called name's search had returned.
    callRes, callRet

vars == <<idxKey, idxScope, scope, created, ended, scopeKeys, pending,
         pendScope, pendPair, genPairOf, retPair, holds, callRes, callRet>>

None == "NONE"
NullPair == "NULL"
SplitPair == "SPLIT"

AHold(r, b, p) == [rec |-> r, build |-> b, pair |-> p]

ScopePair == {AHold(r, b, p) : r \in Scopes, b \in Scopes, p \in Pairs}

Init ==
    /\ idxKey = None
    /\ idxScope = None
    /\ scope = "s1"
    /\ created = {"s1"}
    /\ ended = {}
    /\ scopeKeys = {}
    /\ pending = FALSE
    /\ pendScope = None
    /\ pendPair = None
    /\ genPairOf = [sc \in Scopes |-> None]
    /\ retPair = None
    /\ holds = {}
    /\ callRes = None
    /\ callRet = None

\* A fresh token: one the router never handed out. Tokens never repeat.
\* The rotate paths require one, so the CHOOSE never sees an empty set.
Fresh == CHOOSE sc \in Scopes \ created : TRUE

\* A search sees content key k. A key change (or no index) rotates: the
\* old scope ends, a fresh scope starts, the index rebuilds under it.
\* The same key keeps the scope and the index (Failure 2's requirement).
Build(k) ==
    IF idxKey = k
    THEN /\ UNCHANGED vars
    ELSE /\ created # Scopes
         /\ idxKey' = k
         /\ idxScope' = Fresh
         /\ scope' = Fresh
         /\ created' = created \cup {Fresh}
         /\ ended' = ended \cup {scope}
         /\ scopeKeys' = {k}
         /\ holds' = {h \in holds : h.rec # scope}
         /\ genPairOf' = [sc \in Scopes |-> None]
         /\ UNCHANGED <<pending, pendScope, pendPair, retPair, callRes, callRet>>

\* A server-list change: the index drops and the scope rotates. An
\* in-flight rank keeps its captured scope (Failure 3's race).
Invalidate ==
    /\ created # Scopes
    /\ idxKey' = None
    /\ idxScope' = None
    /\ scope' = Fresh
    /\ created' = created \cup {Fresh}
    /\ ended' = ended \cup {scope}
    /\ scopeKeys' = {}
    /\ holds' = {h \in holds : h.rec # scope}
    /\ genPairOf' = [sc \in Scopes |-> None]
    /\ UNCHANGED <<pending, pendScope, pendPair, retPair, callRes, callRet>>

\* The rank starts. It captures the scope that built the index (Failure
\* 3's requirement) and offers the generation's pair for the shared
\* name: the pair a generation established, or either pair when it has
\* none yet (the dedup contract behind Failure 1).
StartRank(p) ==
    /\ idxScope # None
    /\ genPairOf[idxScope] \in {None, p}
    /\ pending' = TRUE
    /\ pendScope' = idxScope
    /\ pendPair' = p
    /\ genPairOf' = [genPairOf EXCEPT ![idxScope] = p]
    /\ retPair' = p
    /\ UNCHANGED <<idxKey, idxScope, scope, created, ended, scopeKeys,
                  holds, callRes, callRet>>

\* The rank lands. The ledger refuses a record under an ended scope, so
\* a hold joins only when the captured scope is still live.
FinishRank ==
    /\ pending
    /\ pending' = FALSE
    /\ IF pendScope \notin ended
       THEN holds' = holds \cup {AHold(pendScope, pendScope, pendPair)}
       ELSE holds' = holds
    /\ pendScope' = None
    /\ pendPair' = None
    /\ UNCHANGED <<idxKey, idxScope, scope, created, ended, scopeKeys,
                  genPairOf, retPair, callRes, callRet>>

\* The model calls the last returned name, once. One live pair resolves
\* to it; no live pair answers the split; two live pairs refuse.
Call ==
    /\ callRes = None
    /\ retPair # None
    /\ LET livePairs == {h.pair : h \in holds}
       IN /\ callRes' = IF Cardinality(livePairs) = 1
                         THEN CHOOSE p \in livePairs : TRUE
                         ELSE IF livePairs = {} THEN SplitPair
                         ELSE NullPair
          /\ callRet' = retPair
    /\ UNCHANGED <<idxKey, idxScope, scope, created, ended, scopeKeys,
                  pending, pendScope, pendPair, genPairOf, retPair, holds>>

Next ==
    \/ \E k \in Keys : Build(k)
    \/ Invalidate
    \/ \E p \in Pairs : StartRank(p)
    \/ FinishRank
    \/ Call

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ idxKey \in Keys \cup {None}
    /\ idxScope \in Scopes \cup {None}
    /\ scope \in Scopes
    /\ created \subseteq Scopes
    /\ ended \subseteq Scopes
    /\ scopeKeys \subseteq Keys
    /\ pending \in BOOLEAN
    /\ pendScope \in Scopes \cup {None}
    /\ pendPair \in Pairs \cup {None}
    /\ genPairOf \in [Scopes -> Pairs \cup {None}]
    /\ retPair \in Pairs \cup {None}
    /\ holds \subseteq ScopePair
    /\ callRes \in Pairs \cup {None, NullPair, SplitPair}
    /\ callRet \in Pairs \cup {None}

\* Safety 1 (CR 4802034468 finding 1): the generated name carries at most
\* one live pair. A record for a tool the dedup dropped would put a
\* second pair under the name the router still advertises.
OneLivePair == Cardinality({h.pair : h \in holds}) <= 1

\* Safety 2 (CR 4802034468 finding 2): the live scope was built for one
\* content key. A scope that survives a key change carries two
\* generations' records.
OneKeyPerScope == Cardinality(scopeKeys) <= 1

\* Safety 3 (CR thread 4802034480): a landed hold records under the scope
\* that built the index the rank ranked. A record under the replacement
\* scope would outlive its generation inside the new one.
HoldInBuildScope == \A h \in holds : h.rec = h.build

\* Safety 4: a returned name resolves to the returned pair; the split
\* answers only a name the ledger no longer holds; a refusal needs two
\* live pairs, which the disciplines above forbid.
ReturnedNameResolves ==
    \/ callRes = None
    \/ callRes = SplitPair
    \/ callRes = callRet

====
