---- MODULE WriteChainReservation ----
\* Models the per-path FIFO chain of guardedWrite.ts for two writes by ONE task to ONE path.
\* A write is issued (the model called guardedWrite), it reserves its slot on the chain, its
\* asynchronous target check runs (verifyTarget: realpathNearest plus the canonical containment
\* decision, or the approved-identity comparison of an outside-workspace write), and
\* immediately before the commit the guard primitives re-run that same check under the file
\* lock (the boundTarget each primitive publishes to). The commit is the sink. Source: the
\* order the model issued the writes in. Sink: the order the commits land in. realpath, the
\* lock itself, version tokens, the observation registry and cancellation are oracles: only
\* "this write's check has finished" and "which link is at the head" are state.
\*
\* Failures this change must prevent, one sentence each:
\*  F1  A write whose target check is still awaiting has taken no slot, so a later write takes
\*      the slot and commits first: the two commits run in the opposite order to the order the
\*      model issued them, and the model's later write overwrites its own earlier one.
\*  F2  A commit happens without the target check that authorized it.
\*  F3  A commit happens without the recheck of that check under the lock.
\*  F4  A link whose own check refused takes the write queued behind it out of the chain too,
\*      so a waiting write is dropped instead of running after the refusal.
\* Invariants, each the opposite of one failure: PublishFollowsIssueOrder (F1),
\* CheckBeforeCommit (F2), RecheckUnderLockBeforeCommit (F3), QueuedOrSettled (F4).
\*
\* Modes name the code, not the model: ReserveThenVerify is the fixed rule - guardedWrite
\* reserves the link synchronously and the target check runs inside the link. VerifyThenReserve
\* is the parent - the check was awaited before enqueue and the slot was taken afterwards.
\* CheckOff sabotages the check gate only; RecheckOff sabotages the under-lock recheck only;
\* PropagateRefusal sabotages the chain's rule that a rejected predecessor is skipped rather
\* than propagated. Each config changes one mechanism and nothing else, and each one below
\* violates exactly one invariant, named in the Configs paragraph.
\*
\* Expected before the run (written before running TLC, and before the fix was written into the
\* model): in VerifyThenReserve an execution with commitOrder = <<w2, w1>> while
\* issueOrder = <<w1, w2>>, violating PublishFollowsIssueOrder; with CheckOff a commit whose
\* writer is not in checked; with RecheckOff a commit whose writer is not in rechecked; with
\* PropagateRefusal a state in which w1 is refused while w2 is issued, has neither committed nor
\* been refused, and is no longer in the chain. Expected null results: no violation in the
\* primary config, and no violation of QueuedOrSettled there either, because the slot is taken
\* at issue time so a write is never outside the chain while it is outstanding.
\*
\* Actual after the run (./check.sh WriteChainReservation, exit 0, all five configs behaving as
\* assigned). Null results held: the primary config is clean. All four expected counterexamples
\* appeared. Two things had to be corrected before they could appear, and both are worth
\* recording because each was a modeling error, not a code finding:
\*  C1  CheckOff first PASSED. The recheck step required the earlier check (w \in checked), so a
\*      commit that skipped the check still had to pass through a recheck that implied it, and
\*      the missing gate was masked. The recheck is a fresh resolution of the target in the code
\*      - the primitives call verifyTarget() again rather than consulting a cached verdict - so
\*      the requirement was wrong as well as masking: it was dropped, and with it the TypeOK
\*      clause rechecked \subseteq checked (replaced by rechecked \subseteq Writers). CheckOff then
\*      failed CheckBeforeCommit, and only that invariant.
\*  C2  The parent's Reserve step accepted a writer that had already committed, so a trace could
\*      commit the same write twice and PublishFollowsIssueOrder would have failed for that
\*      reason rather than for the ordering. Reserve, TargetCheck, RecheckUnderLock, Commit and
\*      Refusal now all require the write to be outstanding, and Reserve now also requires the
\*      check it was awaited on: the counterexample TLC returns for the parent is issue w1, issue
\*      w2, check w1, check w2, reserve w2, reserve w1 - the shape the code actually produces
\*      when the second write's resolution finishes first.
\* Reachable-state counts, which are also the before/after of this code change: the fixed
\* ordering (primary config) reaches 73 distinct states (109 generated, depth 9) and no
\* violation; the parent ordering reaches 110 distinct states (170 generated, depth 11) and
\* violates PublishFollowsIssueOrder. The three mechanism sabotages stop at their first
\* violation: CheckOff 15 distinct states (depth 4), RecheckOff 10 (depth 4), PropagateRefusal
\* 22 (depth 5). Before this spec existed the directory's full sweep listed 261 configs; after
\* adding it the sweep lists 266 and every other line is unchanged.
\*
\* Review ratchet (PR #1918): 2 covered, 1 added, 0 gap. Thread 4509011480 covers three
\* invariants: it asks to "reserve each write's FIFO position before awaiting asynchronous
\* verification, so same-task writes execute in submission order" - PublishFollowsIssueOrder -
\* and in the same comment to "preserve the authorization checks and the under-lock recheck",
\* which is CheckBeforeCommit and RecheckUnderLockBeforeCommit made into invariants so that
\* "preserve" is a fact about the model rather than a promise about the diff. Thread 4508420830
\* is the co-located finding at the same site (its text is not in the review store this lane
\* fetched, so nothing is claimed about its wording beyond the citation); the two invariants it
\* shares a location with are the pair above. QueuedOrSettled is the single added invariant: it
\* comes from the rule already documented on enqueue - a rejected link is skipped, not
\* propagated - and is here so that the reservation cannot be made safe by quietly cancelling
\* whatever is queued behind it. No open thread at this site asks for anything this model
\* cannot express, so the gap count is 0.
\*
\* Not modeled: two writers only (a third multiplies interleavings without adding a failure
\* class); realpath and what it returns, including a link swapped between the check and the
\* recheck - the model records whether a check finished, not what it saw; the file lock, so
\* "under the lock" is modeled as "at the head of the chain", which is the link the lock covers;
\* version tokens and the compare, so a stale write and a fresh one are the same step here;
\* a check that fails for a writer that then commits anyway (refusal is the only way a check
\* ends in refusal in this model); scheduling and any probability that the inversion actually
\* occurs - TLC enumerates the interleaving, it does not weigh it; a commit that fails after its
\* guards hold, which is the same reachable shape as one that has not run yet.
\*
\* Configs: WriteChainReservation.cfg (ReserveThenVerify, all three mechanisms on) must pass.
\* Must fail, one invariant each: .VerifyThenReserve - the parent ordering - PublishFollows
\* IssueOrder (QueuedOrSettled is written mode-guarded and stays silent there, so this cfg
\* reports the ordering defect alone); .CheckOff - CheckBeforeCommit; .RecheckOff -
\* RecheckUnderLockBeforeCommit; .PropagateRefusal - QueuedOrSettled.
\*
\* Cost, measured on this machine: ./check.sh WriteChainReservation over the primary config and
\* the four variants took 4 s of wall time end to end, java cold start included, exit 0.
\* ./check.sh all over this directory lists 261 configs without these five and 266 with them, all ok,
\* exit 0, in 280 s of wall time; the line diff between the two runs is these five cfg lines and
\* nothing else. (The run without them was launched in the background and its wall time was not
\* captured; the 280 s is the run with them.)
\* through ./check.sh, not from an estimate.

EXTENDS Naturals, Sequences

CONSTANTS Writers, Mode, CheckOn, RecheckOn, PropagateRefusal

VARIABLES issueOrder, chain, checked, rechecked, commitOrder, refused

vars == <<issueOrder, chain, checked, rechecked, commitOrder, refused>>

\* The set of values a sequence carries. Sequences.tla does not name it, and a sequence is a
\* function, not a set, so spell it out.
Elements(s) == { s[i] : i \in 1..Len(s) }

\* Issued and neither committed nor refused yet.
Outstanding(w) == w \in Elements(issueOrder) /\ w \notin Elements(commitOrder) /\ w \notin refused

\* Index recursion: a sequence is a tuple, so slicing it with a set (s[2..Len(s)] is 2..1 = {}
\* for a one-element sequence) applies the tuple to a non-integer. Walk indices instead.
RECURSIVE IsSubseq(_, _, _, _)
IsSubseq(s, t, i, j) ==
  IF i > Len(s) THEN TRUE
  ELSE IF j > Len(t) THEN FALSE
  ELSE IF s[i] = t[j] THEN IsSubseq(s, t, i + 1, j + 1)
  ELSE IsSubseq(s, t, i, j + 1)

TypeOK ==
  /\ issueOrder \in Seq(Writers)
  /\ chain \in Seq(Writers)
  /\ \A i \in 1..Len(chain) : chain[i] \notin { chain[j] : j \in 1..(i - 1) }
  /\ commitOrder \in Seq(Writers)
  /\ checked \subseteq Writers
  /\ rechecked \subseteq Writers
  /\ refused \subseteq Writers

Init ==
  /\ issueOrder = <<>>
  /\ chain = <<>>
  /\ checked = {}
  /\ rechecked = {}
  /\ commitOrder = <<>>
  /\ refused = {}

\* The model calls the tool. In the fixed code the same synchronous call reserves the link,
\* so issuing and reserving are one step; in the parent they were two, with the asynchronous
\* target check in between.
Issue(w) ==
  /\ w \notin Elements(issueOrder)
  /\ issueOrder' = Append(issueOrder, w)
  /\ IF Mode = "ReserveThenVerify"
       THEN chain' = Append(chain, w)
       ELSE UNCHANGED chain
  /\ UNCHANGED <<checked, rechecked, commitOrder, refused>>

\* The parent's second half: the slot was taken only once the asynchronous check had been
\* awaited, so a write that was issued first can still be queued second.
Reserve(w) ==
  /\ Outstanding(w)
  /\ Mode = "VerifyThenReserve"
  /\ w \in checked
  /\ w \in Elements(issueOrder)
  /\ w \notin Elements(chain)
  /\ chain' = Append(chain, w)
  /\ UNCHANGED <<issueOrder, checked, rechecked, commitOrder, refused>>

\* The asynchronous target check. Reserved first is what the fixed rule means by a
\* reservation: a write cannot be checked before it holds its place on the chain.
TargetCheck(w) ==
  /\ Outstanding(w)
  /\ w \in Elements(issueOrder)
  /\ w \notin checked
  /\ (Mode = "VerifyThenReserve") \/ w \in Elements(chain)
  /\ checked' = checked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, rechecked, commitOrder, refused>>

\* The recheck the primitives run while the file lock is held: modeled as the head of the
\* chain, because that is the link the lock covers. It is a fresh resolution of the target,
\* not a lookup of an earlier verdict, so it is not conditional on an earlier check - the
\* code calls verifyTarget() again rather than consulting something it cached.
RecheckUnderLock(w) ==
  /\ Outstanding(w)
  /\ RecheckOn
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ w \notin rechecked
  /\ rechecked' = rechecked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, checked, commitOrder, refused>>

Commit(w) ==
  /\ Outstanding(w)
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ (~CheckOn \/ w \in checked)
  /\ (~RecheckOn \/ w \in rechecked)
  /\ commitOrder' = Append(commitOrder, w)
  /\ chain' = Tail(chain)
  /\ UNCHANGED <<issueOrder, checked, rechecked, refused>>

\* The write's own check refused it: the link leaves the chain. enqueue skips a rejected
\* predecessor rather than propagating it, so the link behind it still runs.
Refusal(w) ==
  /\ Outstanding(w)
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ w \in checked
  /\ w \notin refused
  /\ refused' = refused \cup {w}
  /\ chain' = IF ~PropagateRefusal
                 THEN Tail(chain)
                 ELSE IF Len(chain) <= 1
                      THEN <<>>
                      ELSE Tail(Tail(chain))
  /\ UNCHANGED <<issueOrder, checked, rechecked, commitOrder>>

Next ==
  \/ \E w \in Writers : Issue(w)
  \/ \E w \in Writers : Reserve(w)
  \/ \E w \in Writers : TargetCheck(w)
  \/ \E w \in Writers : RecheckUnderLock(w)
  \/ \E w \in Writers : Commit(w)
  \/ \E w \in Writers : Refusal(w)

Spec == Init /\ [][Next]_vars
\* F1. Nothing commits out of the order the model issued the writes in.
\* F1. Nothing commits out of the order the model issued the writes in.
PublishFollowsIssueOrder == IsSubseq(commitOrder, issueOrder, 1, 1)

\* F2. Every commit was authorized by the target check.
CheckBeforeCommit == \A w \in Elements(commitOrder) : w \in checked

\* F3. Every commit re-ran that check under the lock.
RecheckUnderLockBeforeCommit == \A w \in Elements(commitOrder) : w \in rechecked

\* F4. A write is never simply lost: while it is outstanding it still holds its place on the
\* chain. Mode-guarded, because in VerifyThenReserve being outside the chain while the check is
\* outstanding is what that mode does, and this invariant is here to catch dropping a queued
\* write, not to restate the ordering defect that PublishFollowsIssueOrder already reports.
QueuedOrSettled ==
  \A w \in Writers : (Mode = "ReserveThenVerify") => (Outstanding(w) => w \in Elements(chain))

====

