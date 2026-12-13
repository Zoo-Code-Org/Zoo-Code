---- MODULE AbandonedSaveGuard ----
\* Purpose: model the abandoned-task save guard in Task.saveClineMessages (fixes #1021).
\* Source: Task.saveClineMessages (abandoned check after the write) and updateTaskHistory.

\* Sink: the history_item lineage fields and the first history row; abandonSubtask latches.
\* Failures this change must prevent, one sentence each:

\*  F1  A fire-and-forget save reattaches the severed lineage after abandonment cleared it.
\*  F2  The guard drops a pending first history row when eviction sets abandoned first.

\* Invariants (opposite of F1-F2): LineageStaysSevered, MessagesSavedImpliesRow.
\* EXPECTED before the run: base cfg passes clean; each variant fails exactly its named invariant.

\* Configs: AbandonedSaveGuard.cfg (Mode Fixed, must pass) plus one variant per mode:
\*   .ReattachLineage, .DropFirstRow.

\* Ratchet: 0 covered, 0 added, 0 gap. No review round has run on these spec files yet.
\* Adjacency: RunStateKernel.tla (latch vocabulary), StreamReadCancellation.tla (settlement).

\* Result: EXPECTED held. Base cfg passes clean at 4 distinct states; each variant fails
\*   exactly its named invariant.

\* Cost: the 3-config gate ran in about 2 s wall (TLC 2.19, direct java, metadir outside the repo).
Mode == "Fixed"

VARIABLES abandoned, messagesSaved, lineage, firstRow

vars == <<abandoned, messagesSaved, lineage, firstRow>>

TypeOK ==
  /\ abandoned \in BOOLEAN
  /\ messagesSaved \in BOOLEAN
  /\ lineage \in {"attached", "severed"}
  /\ firstRow \in BOOLEAN

Init ==
  /\ abandoned = FALSE
  /\ messagesSaved = FALSE
  /\ lineage = "attached"
  /\ firstRow = FALSE

\* Abandon: abandonSubtask evicts the task; atomicUpdatePair clears the lineage fields.
Abandon ==
  /\ ~abandoned
  /\ abandoned' = TRUE
  /\ lineage' = "severed"
  /\ UNCHANGED <<messagesSaved, firstRow>>

\* Save: saveClineMessages writes the messages first, then the guard checks this.abandoned.
\*   The fixed mode keeps the lineage severed and the first row; each variant drops one.

Save ==
  /\ messagesSaved' = TRUE
  /\ \/ (Mode = "Fixed"
       /\ UNCHANGED lineage
       /\ firstRow' = TRUE)
   \/ (Mode = "ReattachLineage"
       /\ lineage' = "attached"
       /\ firstRow' = TRUE)
   \/ (Mode = "DropFirstRow"
       /\ UNCHANGED lineage
       /\ firstRow' = IF abandoned THEN firstRow ELSE TRUE)
  /\ UNCHANGED <<abandoned>>

Next == Abandon \/ Save

Spec == Init /\ [][Next]_vars

LineageStaysSevered == abandoned => lineage = "severed"

MessagesSavedImpliesRow == messagesSaved => firstRow

====
