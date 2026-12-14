\* Models QdrantVectorStore.deletePointsByMultipleFilePaths and FileWatcher.
\* Expect a failed lookup or deletion to preserve the prior cache entry.
\* TLC found five states. The failure config violated UnknownPointsKeepCache.
\* PR #2753: vector-store and watcher tests replay missing and failed calls.
---- MODULE IndexPointRemoval ----

CONSTANT IgnoreFailure
VARIABLES result, hashPresent
vars == <<result, hashPresent>>

Init == /\ result = "pending" /\ hashPresent = TRUE

Finish(outcome) ==
    /\ result = "pending"
    /\ result' = outcome
    /\ hashPresent' = ((outcome \in {"lookupFailed", "deleteFailed"}) /\ ~IgnoreFailure)

Next == \E outcome \in {"missing", "deleted", "lookupFailed", "deleteFailed"} : Finish(outcome)
Spec == Init /\ [][Next]_vars

UnknownPointsKeepCache == result \in {"lookupFailed", "deleteFailed"} => hashPresent
====
