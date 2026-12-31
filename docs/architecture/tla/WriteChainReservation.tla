---- MODULE WriteChainReservation ----
\* Functions: the per-path FIFO chain of guardedWrite.ts (proposed design, not on main; added by
\* PR #1917 and PR #1405), for two writes by ONE task to ONE path, and only the ordering question.

\* Issue is the call to guardedWrite; the target check is verifyTarget; the primitives re-run it under
\* the lock; the commit is the sink. realpath, the lock, version tokens, the registry and cancellation are oracles.

\* State is which checks finished, the head of the chain, the referent of the spelling, the held key
\* and the authorized target. Checked here: PublishFollowsIssueOrder (F1) and QueuedOrSettled (F4).

\* The four sibling properties are checked in WriteChainTargetCheck.tla, which holds the same model and
\* asserts neither of these two; each sentence is checked in exactly one module.

\* Failures this change must prevent, one sentence each:

\*  F1  A write whose target check is still awaiting has taken no slot, so a later write takes the slot
\*      and commits first: the two commits run in the opposite order to the order the model issued them.

\*  F4  A link whose own check refused takes the write queued behind it out of the chain too, so a
\*      waiting write is dropped instead of running after the refusal.

\* Modes name the code, not the model. ReserveThenVerify is the fixed rule: guardedWrite reserves the
\* link synchronously and the target check runs inside the link.

\* VerifyThenReserve is the parent: the check was awaited before enqueue and the slot taken after.
\* PropagateRefusal sabotages the rule that a rejected predecessor is skipped rather than propagated.

\* Each config changes one mechanism and nothing else, and each violates exactly one invariant, named
\* in Configs. QueuedOrSettled is Mode-guarded: standing outside the chain is what VerifyThenReserve does.

\* The alias move, the lock key and the authorization value are state here that no invariant here reads:
\* an alias moving under a queued or waiting write is part of what F1 and F4 must be checked against.

\* Result: base 278 distinct states (514 generated, depth 12) clean; .VerifyThenReserve 353 (629, 13)
\* violates PublishFollowsIssueOrder; .PropagateRefusal 63 (104, 6) violates QueuedOrSettled.

\* Configs: WriteChainReservation.cfg (ReserveThenVerify) must pass. Must fail: .VerifyThenReserve
\* (PublishFollowsIssueOrder), .PropagateRefusal (QueuedOrSettled). The identity knobs are CONSTANTS the cfgs assign.

\* Review ratchet (PR #1918): 2 threads covered, 0 added, 0 gap. Thread 4509011480 is PublishFollowsIssueOrder
\* (its other half is carried by the sibling); 4508420830 is the co-located finding at the reservation site.

\* Ratchet (PR #2958): threads 4904337157 and 4904337164 fixed - the check knobs are CONSTANTS the
\* cfgs assign, and the under-lock recheck now requires the lock. Gap: thread 4904337171, below.

\* Not modeled: two writers only; the asynchronous timing - the interleaving is a choice, not a rate;
\* proper-lockfile's retry, steal and stale; a check that fails for a writer that commits anyway.

\* Gap (thread 4904337171): both write-chain modules repeat the same transition rules; a shared INSTANCE
\* is deferred as a heavy lift, so the recheck guard must land in both specs. The lock requirement on
\* RecheckUnderLock is verified by WriteChainTargetCheck.RecheckNoLock.cfg (RecheckHoldsLock).

\* Cost: three configs take 3-4 s end to end through ./check.sh; the two specs together 8-9 s; the
\* sweep lists 281 configs and exits 0.
EXTENDS Naturals, Sequences

Mode == "ReserveThenVerify"

CONSTANTS Writers, Files, CheckOn, RecheckOn, PropagateRefusal, LockIdentityCheck, LockKeySource

VARIABLES issueOrder, chain, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized

vars == <<issueOrder, chain, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The set of values a sequence carries. Sequences.tla does not name it, and a sequence is a
\* function, not a set, so spell it out.
Elements(s) == { s[i] : i \in 1..Len(s) }

\* NoLock means no acquisition is held; NoAuth is the value authorized carries before any authorization
\* has answered for the link.
NoLock == "none"

NoAuth == NoLock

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
  /\ link \in Files
  /\ lockKey \in Files \cup {NoLock}
  /\ authorized \in Files \cup {NoAuth}
  /\ drifted \subseteq Writers

Init ==
  /\ issueOrder = <<>>
  /\ chain = <<>>
  /\ checked = {}
  /\ rechecked = {}
  /\ commitOrder = <<>>
  /\ refused = {}
  /\ link = "a"
  /\ lockKey = NoLock
  /\ drifted = {}
  /\ authorized = NoAuth

\* The model calls the tool. In the fixed code the same synchronous call reserves the link, so issuing
\* and reserving are one step; in the parent they were two, with the target check in between.
Issue(w) ==
  /\ w \notin Elements(issueOrder)
  /\ issueOrder' = Append(issueOrder, w)
  /\ IF Mode = "ReserveThenVerify"
       THEN chain' = Append(chain, w)
       ELSE UNCHANGED chain
  /\ UNCHANGED <<checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The parent's second half: the slot was taken only once the asynchronous check had been
\* awaited, so a write that was issued first can still be queued second.
Reserve(w) ==
  /\ Outstanding(w)
  /\ Mode = "VerifyThenReserve"
  /\ w \in checked
  /\ w \in Elements(issueOrder)
  /\ w \notin Elements(chain)
  /\ chain' = Append(chain, w)
  /\ UNCHANGED <<issueOrder, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The asynchronous target check. Reserved first is what the fixed rule means by a
\* reservation: a write cannot be checked before it holds its place on the chain.
TargetCheck(w) ==
  /\ Outstanding(w)
  /\ w \in Elements(issueOrder)
  /\ w \notin checked
  /\ (Mode = "VerifyThenReserve") \/ w \in Elements(chain)
  /\ checked' = checked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The recheck the primitives run while the file lock is held: modeled as the head of the chain, because
\* that is the link the lock covers. It is a fresh resolution of the target, not a cached verdict.
RecheckUnderLock(w) ==
  /\ Outstanding(w)
  /\ RecheckOn
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ lockKey # NoLock
  /\ w \notin rechecked
  /\ rechecked' = rechecked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, checked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The referent of the caller's spelling moves while a write is queued or is waiting for its lock: file A
\* becomes file B. One move only - a second move buys interleavings, not failure classes.
MoveAlias ==
  /\ link = "a"
  /\ link' = "b"
  /\ UNCHANGED <<issueOrder, chain, checked, rechecked, commitOrder, refused, lockKey, drifted, authorized>>

\* The primitive names the key before it awaits the acquisition: authorized in the same step that names
\* it in the fixed code, from the spelling's referent in the parent. The head of the chain acquires.
TakeLock(w) ==
  /\ Outstanding(w)
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ lockKey = NoLock
  /\ IF LockKeySource = "authorized"
       THEN /\ authorized' = link
       /\ lockKey' = authorized'
       ELSE /\ UNCHANGED authorized
       /\ lockKey' = link
  /\ UNCHANGED <<issueOrder, chain, checked, rechecked, commitOrder, refused, link, drifted>>

Commit(w) ==
  /\ Outstanding(w)
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ (~CheckOn \/ w \in checked)
  /\ (~RecheckOn \/ w \in rechecked)
  /\ lockKey # NoLock
  /\ (~LockIdentityCheck \/ lockKey = link)
  /\ commitOrder' = Append(commitOrder, w)
  /\ chain' = Tail(chain)
  /\ lockKey' = NoLock
  /\ drifted' = drifted \cup IF lockKey # link THEN {w} ELSE {}
  /\ UNCHANGED <<issueOrder, checked, rechecked, refused, link, authorized>>

\* The write's own check refused it: the link leaves the chain. enqueue skips a rejected
\* predecessor rather than propagating it, so the link behind it still runs.
Refusal(w) ==
  /\ Outstanding(w)
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ w \in checked
  /\ lockKey # NoLock
  /\ refused' = refused \cup {w}
  /\ chain' = IF ~PropagateRefusal
                 THEN Tail(chain)
                 ELSE IF Len(chain) <= 1
                      THEN <<>>
                      ELSE Tail(Tail(chain))
  /\ lockKey' = NoLock
  /\ UNCHANGED <<issueOrder, checked, rechecked, commitOrder, link, drifted, authorized>>

Next ==
  \/ \E w \in Writers : Issue(w)
  \/ \E w \in Writers : Reserve(w)
  \/ \E w \in Writers : TargetCheck(w)
  \/ \E w \in Writers : RecheckUnderLock(w)
  \/ \E w \in Writers : TakeLock(w)
  \/ MoveAlias
  \/ \E w \in Writers : Commit(w)
  \/ \E w \in Writers : Refusal(w)

Spec == Init /\ [][Next]_vars
\* F1. Nothing commits out of the order the model issued the writes in.
PublishFollowsIssueOrder == IsSubseq(commitOrder, issueOrder, 1, 1)

\* F2, F3, F5 and the KeyFromAuthorization probe are asserted in the sibling WriteChainTargetCheck.tla;
\* their machinery stays here unasserted, so F1 and F4 run on the same state graph the single module did.

\* F4. A write is never simply lost: while it is outstanding it still holds its place on the chain,
\* mode-guarded, because standing outside the chain is what VerifyThenReserve does.
QueuedOrSettled ==
  \A w \in Writers : (Mode = "ReserveThenVerify") => (Outstanding(w) => w \in Elements(chain))

====
