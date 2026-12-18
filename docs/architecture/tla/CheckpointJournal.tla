---- MODULE CheckpointJournal ----
\* Purpose: model the checkpoint change journal (append write path and load path).
\* Source: appendChanges with withTaskLock and journalQueueDepth. Sink: the append-only

\*   journal file; loadChanges with torn-tail repair.
\* Failures this change must prevent, one sentence each:

\*  F1  Concurrent or retrying appends commit a task's entries out of issue order.
\*  F2  A failed append damages the journal without a crash.

\*  F3  A blank or torn final record hides valid history, or a blank-only journal is not empty.
\* Invariants (opposite of F1-F3): PerTaskCommitOrder, TornOnlyAfterCrash, LoadKeepsHistory.

\* EXPECTED before the run: base cfg passes clean; each variant fails exactly its named invariant.
\* Configs: CheckpointJournal.cfg (Mode Fixed, must pass) plus one variant per mode:

\*   .ConcurrentAppend, .FailedAppendMutates, .BlankTail.
\* Oracles: fs rename and copy results, withTaskLock internals, directory sync, the caller

\*   batch snapshot, and the TS entry shape check.
\* Ratchet: 0 covered, 0 added, 0 gap. No review round has run on these spec files yet.

\* Adjacency: WriteToFileStreamState.tla and DiffViewTeardown.tla share the carrier pattern.
\* Result: EXPECTED held. Base cfg passes clean at 12511 distinct states; each variant fails

\*   exactly its named invariant. Null result: no failure beyond F1-F3.
\* Cost: the 4-config gate ran in about 10 s wall (TLC 2.19, direct java, metadir outside the repo).

EXTENDS Integers, Sequences
Mode == "Fixed"

Tasks == {"t1", "t2"}
MaxIssued == 2
QDepth == 2
MaxLen == 6

\* JD holds task ids plus the junk marks: TORN is a partial record, B is a blank line.
JD == Tasks \cup {"TORN", "B"}

VARIABLES issued, pending, cseq, journal, loaded, lastLoaded, crashed

vars == <<issued, pending, cseq, journal, loaded, lastLoaded, crashed>>

TypeOK ==
  /\ issued \in [Tasks -> 0..MaxIssued]
  /\ pending \in [Tasks -> Seq(0..(MaxIssued - 1))]
  /\ cseq \in [Tasks -> Seq(Nat)]
  /\ journal \in Seq(JD)
  /\ loaded \in Seq(JD)
  /\ lastLoaded \in Seq(JD)
  /\ crashed \in BOOLEAN

Init ==
  /\ issued = [t \in Tasks |-> 0]
  /\ pending = [t \in Tasks |-> <<>>]
  /\ cseq = [t \in Tasks |-> <<>>]
  /\ journal = <<>>
  /\ loaded = <<>>
  /\ lastLoaded = <<>>
  /\ crashed = FALSE

Torn(j) == \E i \in 1..Len(j) : j[i] = "TORN"

\* LastGood: the largest prefix of j that ends with a complete entry; every record
\* after it is junk (a torn record or a blank line). The choice is unique.

LastGood(j) ==
  CHOOSE i \in 0..Len(j) :
    /\ \A k \in i + 1..Len(j) : j[k] \in {"TORN", "B"}
    /\ i = 0 \/ j[i] \in Tasks

\* Enqueue: withTaskLock admits a change; journalQueueDepth caps the pending queue.
Enqueue(t) ==
  /\ issued[t] < MaxIssued
  /\ Len(pending[t]) < QDepth
  /\ ~Torn(journal)
  /\ Len(journal) < MaxLen
  /\ pending' = [pending EXCEPT ![t] = Append(pending[t], issued[t])]
  /\ issued' = [issued EXCEPT ![t] = issued[t] + 1]
  /\ UNCHANGED <<cseq, journal, loaded, lastLoaded, crashed>>

\* Commit: the fixed mode commits the queue head (issue order). The concurrent mode lets a
\* retry commit any queued entry, which can reorder a task's entries.

Commit(t) ==
  /\ pending[t] # <<>>
  /\ ~Torn(journal)
  /\ Len(journal) < MaxLen
  /\ \/ (Mode # "ConcurrentAppend"
       /\ journal' = Append(journal, t)
       /\ cseq' = [cseq EXCEPT ![t] = Append(cseq[t], Head(pending[t]))]
       /\ pending' = [pending EXCEPT ![t] = Tail(pending[t])])
   \/ (Mode = "ConcurrentAppend"
       /\ \E j \in 1..Len(pending[t]) :
            /\ journal' = Append(journal, t)
            /\ cseq' = [cseq EXCEPT ![t] = Append(cseq[t], pending[t][j])]
            /\ pending' = [pending EXCEPT ![t] =
                 SubSeq(pending[t], 1, j - 1) \o SubSeq(pending[t], j + 1, Len(pending[t]))])
  /\ UNCHANGED <<issued, loaded, lastLoaded, crashed>>

\* Crash: an append crashes mid-write and leaves a partial record. Only a crash may do this.
Crash ==
  /\ ~crashed
  /\ ~Torn(journal)
  /\ Len(journal) < MaxLen
  /\ crashed' = TRUE
  /\ journal' = Append(journal, "TORN")
  /\ UNCHANGED <<issued, pending, cseq, loaded, lastLoaded>>

\* FailAppend: a rename fails. The fixed mode leaves the journal unchanged (retry later).
\* The sabotage mode appends a torn record without a crash.

FailAppend(t) ==
  /\ Mode = "FailedAppendMutates"
  /\ ~crashed
  /\ ~Torn(journal)
  /\ Len(journal) < MaxLen
  /\ pending[t] # <<>>
  /\ journal' = Append(journal, "TORN")
  /\ UNCHANGED <<issued, pending, cseq, loaded, lastLoaded, crashed>>

\* AppendBlank: a write leaves a blank final line.
AppendBlank ==
  /\ ~crashed
  /\ ~Torn(journal)
  /\ Len(journal) < MaxLen
  /\ journal' = Append(journal, "B")
  /\ UNCHANGED <<issued, pending, cseq, loaded, lastLoaded, crashed>>

\* LoadChanges: torn-tail repair and blank-tail handling. The fixed mode keeps every
\*   complete record before a torn or blank tail; the sabotage mode rejects a bad tail.

LoadChanges ==
  /\ loaded' =
      IF Mode = "BlankTailRejects" /\ Len(journal) > 0 /\ journal[Len(journal)] \in {"TORN", "B"}
      THEN <<>>
      ELSE SubSeq(journal, 1, LastGood(journal))
  /\ lastLoaded' = journal
  /\ UNCHANGED <<issued, pending, cseq, journal, crashed>>

Next == \E t \in Tasks : (Enqueue(t) \/ Commit(t) \/ FailAppend(t))
        \/ Crash \/ AppendBlank \/ LoadChanges

Spec == Init /\ [][Next]_vars

PerTaskCommitOrder ==
  \A t \in Tasks : \A i \in 1..Len(cseq[t]) : i = 1 \/ cseq[t][i] > cseq[t][i - 1]

TornOnlyAfterCrash ==
  (Len(journal) > 0 /\ journal[Len(journal)] = "TORN") => crashed

LoadKeepsHistory ==
  loaded = SubSeq(lastLoaded, 1, LastGood(lastLoaded))

====
