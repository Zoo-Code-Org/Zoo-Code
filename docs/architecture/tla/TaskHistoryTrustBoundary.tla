---- MODULE TaskHistoryTrustBoundary ----
\* Sources: historyItemSchema, TaskHistoryStore.readTaskFile, the shared
\* safe-ID boundary (packages/types/taskId), and
\* ClineProvider.deleteTaskWithId childIds traversal.
\* Failures: a malformed record enters the cache as a valid item; an unsafe
\* task ID builds a path outside the tasks root; cascade deletion loops on a
\* cyclic graph or deletes one task twice.
\* Invariants: CacheOnlyValid, PathInsideRoot, CascadeTerminates.
\* Expectation: the unfixed code leaks all three. The fixed code rejects
\* malformed records, rejects unsafe IDs, and visits each task once.
\* Modes: Guarded applies the schema, the safe-ID check, and the visited set.
\* Cast skips the schema. RawPath skips the safe-ID check. Loop skips the
\* visited set. Each variant must fail its named invariant.
\* Review ratchet: initial version; 0 covered, 0 added, 0 gap.
\* Gate on unfixed code: Guarded model failed CascadeTerminates on a cyclic
\* graph. That counterexample replays the real unbounded recursion.
\* Gate after fix: cfg pass 672 states; Cast fail 109; Loop fail 631;
\* RawPath fail 169. The model checks the model. Tests check the code.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Mode

VARIABLES record, cache, taskId, pathKind, graph, collected, phase
vars == <<record, cache, taskId, pathKind, graph, collected, phase>>

Records == {"valid", "legacyNoStatus", "badStatus", "wrongId", "noId", "junk", "missing"}
TaskIds == {"safe", "unsafe", "empty"}

\* The schema oracle accepts valid and legacy records. It rejects the rest.
SchemaAccepts(r) == r \in {"valid", "legacyNoStatus"}

\* The cast reader accepts any parsed value that has an id field.
CastAccepts(r) == r \in {"valid", "legacyNoStatus", "badStatus", "wrongId"}

\* One graph node per task slot. childIds is an oracle input.
Init ==
    /\ record \in Records
    /\ cache = "empty"
    /\ taskId \in TaskIds
    /\ pathKind = "none"
    /\ graph \in [first: {"none", "second"}, second: {"none", "first"}]
    /\ collected = <<>>
    /\ phase = "start"

\* Ordinary read. Guarded applies the schema. Cast trusts the parsed value.
\* A rejected record leaves the cache empty. Nothing enters the cache.
ReadRecord ==
    /\ phase = "start"
    /\ LET accepted == IF Mode = "Cast" THEN CastAccepts(record)
                        ELSE SchemaAccepts(record)
       IN /\ cache' = IF accepted THEN "item" ELSE "empty"
          /\ phase' = "readDone"
    /\ UNCHANGED <<record, taskId, pathKind, graph, collected>>

\* Path construction. Guarded applies the safe-ID check before path.join.
BuildPath ==
    /\ phase = "readDone"
    /\ IF Mode = "RawPath"
          THEN /\ pathKind' = IF taskId = "empty" THEN "none" ELSE "joined"
               /\ phase' = "pathDone"
          ELSE IF taskId = "safe"
               THEN /\ pathKind' = "inside"
                    /\ phase' = "pathDone"
               ELSE /\ pathKind' = "rejected"
                    /\ phase' = "pathDone"
    /\ UNCHANGED <<record, cache, taskId, graph, collected>>

\* Cascade collection. Guarded visits each task once. Loop revisits freely.
\* The step bound keeps the model finite. The fault is a repeated visit.
Collect ==
    /\ phase = "pathDone"
    /\ Len(collected) < 5
    /\ LET current == IF collected = <<>> THEN "first"
                      ELSE graph[collected[Len(collected)]]
        IN /\ current # "none"
           /\ (Mode = "Loop" \/ ~(current \in {collected[i] : i \in 1..Len(collected)}))
           /\ collected' = collected \o <<current>>
           /\ phase' = "pathDone"
    /\ UNCHANGED <<record, cache, taskId, pathKind, graph>>

Finish == /\ phase \in {"pathDone", "readDone"}
          /\ phase' = "done"
          /\ UNCHANGED <<record, cache, taskId, pathKind, graph, collected>>

Next == ReadRecord \/ BuildPath \/ Collect \/ Finish

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ record \in Records
    /\ cache \in {"empty", "item"}
    /\ taskId \in TaskIds
    /\ pathKind \in {"none", "inside", "joined", "rejected"}
    /\ graph \in [first: {"none", "second"}, second: {"none", "first"}]
    /\ collected \in Seq({"first", "second"})
    /\ phase \in {"start", "readDone", "pathDone", "done"}

\* Only a schema-valid record may enter the cache.
CacheOnlyValid == cache = "item" => SchemaAccepts(record)

\* A built filesystem path must stay inside the tasks root.
PathInsideRoot == pathKind # "joined"

\* Cascade collection must not visit one task twice.
CascadeTerminates == LET seen == {collected[i] : i \in 1..Len(collected)}
                     IN Len(collected) = Cardinality(seen)
====
