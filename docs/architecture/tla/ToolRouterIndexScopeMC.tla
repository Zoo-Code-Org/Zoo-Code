---- MODULE ToolRouterIndexScopeMC ----
\* Model-checking settings for ToolRouterIndexScope.
EXTENDS ToolRouterIndexScope

\* Sabotage (CR thread 4802034468, finding 1): the build records a hold
\* for every scopedTools entry before the dedup keeps the first tool per
\* name. Both original pairs land under the fresh scope, so the name the
\* router still advertises carries two live pairs and refuses. This must
\* fail OneLivePair.
BuildPreDedup(k) ==
    /\ created # Scopes
    /\ idxKey' = k
    /\ idxScope' = Fresh
    /\ scope' = Fresh
    /\ created' = created \cup {Fresh}
    /\ ended' = ended \cup {scope}
    /\ scopeKeys' = {k}
    /\ holds' = {h \in holds : h.rec # scope}
        \cup {AHold(Fresh, Fresh, p) : p \in Pairs}
    /\ genPairOf' = [sc \in Scopes |-> None]
    /\ UNCHANGED <<pending, pendScope, pendPair, retPair, callRes, callRet>>

\* Sabotage (CR thread 4802034468, finding 2): a changed content key
\* replaces the index but keeps the alias scope. Two generations record
\* under one live scope. This must fail OneKeyPerScope.
BuildNoRotation(k) ==
    /\ idxKey' = k
    /\ idxScope' = scope
    /\ scopeKeys' = scopeKeys \cup {k}
    /\ UNCHANGED <<scope, created, ended, holds, genPairOf, pending,
                  pendScope, pendPair, retPair, callRes, callRet>>

\* The StartRank companion for the NoRotation run: the reused scope has
\* a survivor from the old generation, so the fixed guard would block
\* the second generation's pair. The sabotage drops the guard and the
\* survivor write, which is the discipline the missing rotation breaks.
StartRankAnyPair(p) ==
    /\ idxScope # None
    /\ pending' = TRUE
    /\ pendScope' = idxScope
    /\ pendPair' = p
    /\ retPair' = p
    /\ UNCHANGED <<idxKey, idxScope, scope, created, ended, scopeKeys,
                  genPairOf, holds, callRes, callRet>>

\* Sabotage (CR thread 4802034480): the rank records under the CURRENT
\* scope, not the scope it captured. An invalidate during the wait makes
\* the old generation's pair land inside the replacement scope. This
\* must fail HoldInBuildScope.
FinishRankWrongScope ==
    /\ pending
    /\ pending' = FALSE
    /\ IF scope \notin ended
       THEN holds' = holds \cup {AHold(scope, pendScope, pendPair)}
       ELSE holds' = holds
    /\ pendScope' = None
    /\ pendPair' = None
    /\ UNCHANGED <<idxKey, idxScope, scope, created, ended, scopeKeys,
                  genPairOf, retPair, callRes, callRet>>

====
