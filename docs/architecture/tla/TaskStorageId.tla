---- MODULE TaskStorageId ----
\* Models the task ID boundary in resolveTaskStoragePath and TaskHistoryStore.readTaskFile.
\* Failure: an unsafe ID selects another directory or a mismatched record enters the cache.
\* Invariants: NoOutsideWrite and MatchedHistory. The fault configs remove each guard.
\* Cost: Safe passes in 19 states; NoGuard fails in 3 and NoRecordMatch fails in 11 states.
\* The model has three ID classes and one action. It does not model filesystem paths or symlink races.
\* Review #3053: 0 covered, 2 added (store guard and record match), 1 gap (portable name clauses are tested in TypeScript).
\* Real-code replay: TaskHistoryStore.spec.ts tests four store methods and mismatched records.

EXTENDS TLC

CONSTANT Variant

IDs == {"valid", "traversal", "device"}
Valid(id) == id = "valid"
Actions == {"write", "load"}

VARIABLES phase, selected, action, record, outsideWrite, cachedMismatch

vars == <<phase, selected, action, record, outsideWrite, cachedMismatch>>

Init ==
    /\ phase = "start"
    /\ selected = "none"
    /\ action = "none"
    /\ record = "none"
    /\ outsideWrite = FALSE
    /\ cachedMismatch = FALSE

Choose(id, op, rec) ==
    /\ phase = "start"
    /\ id \in IDs
    /\ op \in Actions
    /\ rec \in IDs
    /\ phase' = "done"
    /\ selected' = id
    /\ action' = op
    /\ record' = rec
    /\ outsideWrite' = (op = "write" /\ ~Valid(id) /\ Variant = "NoGuard")
    /\ cachedMismatch' = (op = "load" /\ Valid(id) /\ id # rec /\ Variant = "NoRecordMatch")

Next == \E id \in IDs, op \in Actions, rec \in IDs : Choose(id, op, rec)
Spec == Init /\ [][Next]_vars

NoOutsideWrite == ~outsideWrite
MatchedHistory == ~cachedMismatch
====
