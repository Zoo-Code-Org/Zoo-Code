(* Subsystem: ProviderSettingsManager writer queue -- ordering of a profile read
   (getProfile) against earlier and later saveConfig writes.
   Source: getProfile({name} | {id}) in src/core/config/ProviderSettingsManager.ts.
   Sink: lock(), the _lock promise chain, and load() in the same file.
   Failure 1 (issue #3080): a parked storage read in the writer queue blocks a
   later saveConfig write.
   Failure 2: a read that does not wait for the queue tail returns stale data
   before an earlier write finishes.
   Invariant NoBlockedWrite: no reachable state has a later write submitted
   while a parked read holds the writer queue.
   Invariant ReadSeesEarlierWrite: a completed read observed the earlier write.
   Model: one earlier write (W1), one read (R), one later write (W2).
   readQueued records that R occupies the writer queue while it runs.
   R's storage read parks and returns in separate steps.
   Constants: ReadOccupiesQueue models the pre-fix lock() read; ReadWaitsForTail
   models the await this._lock step the read needs.
   Expected before the run: ReadInQueue fails NoBlockedWrite. NoTailWait fails
   ReadSeesEarlierWrite. Base holds.
   Result: ProviderProfileReadQueue.cfg passes (14 distinct states).
   ReadInQueue.cfg fails NoBlockedWrite (10 distinct states).
   NoTailWait.cfg fails ReadSeesEarlierWrite (12 distinct states).
   TLC direct runs confirmed the named invariant for each cfg.
   Not modeled: profile parsing, lookup results and error text, lock failures.
   Review ratchet: 0 covered, 0 added, 0 gap.
   Cost: 3 cfgs, under 10 seconds total.
*)
---- MODULE ProviderProfileReadQueue ----
EXTENDS Naturals

CONSTANTS ReadOccupiesQueue, ReadWaitsForTail

VARIABLES w1, r, w2, readQueued, readSawW1

vars == <<w1, r, w2, readQueued, readSawW1>>

TypeOK ==
    /\ w1 \in {0, 1}
    /\ r \in {0, 1, 2, 3}
    /\ w2 \in {0, 1, 2}
    /\ readQueued \in BOOLEAN
    /\ readSawW1 \in BOOLEAN

Init ==
    /\ w1 \in {0, 1}
    /\ r = 0
    /\ w2 = 0
    /\ readQueued = FALSE
    /\ readSawW1 = FALSE

CompleteW1 ==
    /\ w1 = 0
    /\ w1' = 1
    /\ UNCHANGED <<r, w2, readQueued, readSawW1>>

SubmitRead ==
    /\ r = 0
    /\ (w1 = 1 \/ ~ReadWaitsForTail)
    /\ readQueued' = ReadOccupiesQueue
    /\ r' = 1
    /\ UNCHANGED <<w1, w2, readSawW1>>

ParkRead ==
    /\ r = 1
    /\ r' = 2
    /\ UNCHANGED <<w1, w2, readQueued, readSawW1>>

FinishRead ==
    /\ r = 2
    /\ r' = 3
    /\ readQueued' = FALSE
    /\ readSawW1' = (w1 = 1)
    /\ UNCHANGED <<w1, w2>>

SubmitW2 ==
    /\ w2 = 0
    /\ w2' = 1
    /\ UNCHANGED <<w1, r, readQueued, readSawW1>>

CompleteW2 ==
    /\ w2 = 1
    /\ w1 = 1
    /\ ~readQueued
    /\ w2' = 2
    /\ UNCHANGED <<w1, r, readQueued, readSawW1>>

Next ==
    \/ CompleteW1
    \/ SubmitRead
    \/ ParkRead
    \/ FinishRead
    \/ SubmitW2
    \/ CompleteW2

Spec == Init /\ [][Next]_vars

NoBlockedWrite ==
    ~(w2 = 1 /\ r = 2 /\ readQueued)

ReadSeesEarlierWrite ==
    r = 3 => readSawW1
====
