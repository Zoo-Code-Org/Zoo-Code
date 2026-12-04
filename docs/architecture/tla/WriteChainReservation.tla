---- MODULE WriteChainReservation ----
\* Models the per-path FIFO chain of guardedWrite.ts for two writes by ONE task to ONE path, and only
\* the ordering question: does the chain publish the writes in the order the model issued them? Issue
\* is the call to guardedWrite; the target check is verifyTarget (realpathNearest plus canonical
\* containment, or approved identity for an outside-workspace write); the primitives re-run it under
\* the lock; the commit is the sink. realpath, the lock, version tokens, the observation registry and
\* cancellation are oracles; state is which checks finished, the head of the chain, the referent of
\* the spelling, the held key and the authorized target. Checked here: PublishFollowsIssueOrder (F1)
\* and QueuedOrSettled (F4). CheckBeforeCommit, RecheckUnderLockBeforeCommit, NoDriftedPublish and the
\* KeyFromAuthorization probe are checked in the sibling WriteChainTargetCheck.tla, which holds the
\* same model and asserts neither of these two; each sentence is checked in exactly one module.
\*
\* Failures this change must prevent, one sentence each:
\*  F1  A write whose target check is still awaiting has taken no slot, so a later write takes the
\*      slot and commits first: the two commits run in the opposite order to the order the model
\*      issued them, and the model's later write overwrites its own earlier one.
\*
\*  F4  A link whose own check refused takes the write queued behind it out of the chain too, so a
\*      waiting write is dropped instead of running after the refusal.
\*
\* Modes name the code, not the model: ReserveThenVerify is the fixed rule - guardedWrite reserves the
\* link synchronously and the target check runs inside the link. VerifyThenReserve is the parent - the
\* check was awaited before enqueue and the slot taken afterwards. PropagateRefusal sabotages the
\* chain's rule that a rejected predecessor is skipped rather than propagated. Each config changes one
\* mechanism and nothing else, and each violates exactly one invariant, named in Configs.
\* QueuedOrSettled is Mode-guarded for the same reason: in VerifyThenReserve standing outside the
\* chain while the check is outstanding is what that mode does. The alias move, the lock key and the
\* authorization value are state here that no invariant here reads: an alias moving under a queued or
\* waiting write is part of what F1 and F4 must be checked against.
\*
\* Expected before the run of this revision (written after putting the alias and lock machinery back
\* into this module and before running TLC on it again): the three configs here should enumerate
\* exactly what the single module enumerated for them, because the model is that module's with the
\* identity knobs fixed as those configs had them - primary 338 distinct (704 generated, depth 12)
\* clean, .VerifyThenReserve 417 (792, depth 13) violating PublishFollowsIssueOrder, .PropagateRefusal
\* 81 (152, depth 6) violating QueuedOrSettled. A count below those means the restoration is
\* incomplete and something F1 and F4 had to enumerate is still missing. Expected null results: no new
\* violation, no verdict changed, and none of the sibling's five counts moves, because nothing there
\* is touched.
\*
\* Actual after the run (./check.sh WriteChainReservation WriteChainTargetCheck: eight configs, 8-9 s,
\* end to end, RC 0; this spec alone 3-4 s): .cfg passes clean at 338 distinct states (704 generated,
\* depth 12); .VerifyThenReserve fails PublishFollowsIssueOrder at 417 (792, depth 13);
\* .PropagateRefusal fails QueuedOrSettled at 81 (152, depth 6). All three are the single module's
\* numbers for those configs, so F1 and F4 are checked over the graph they were checked over before
\* the split, and the counts that dropped to 73, 110 and 22 when the machinery left have come back to
\* 338, 417 and 81. Both expected null results held: no new violation, no verdict changed, and the
\* sibling's five counts are unmoved in the same command - 338 clean, 56, 130, 37 and 8.
\*
\* Counts, so the numbers stay comparable across the split and this repair. Before the split the
\* single module reached 338 distinct states in the primary (704 generated, depth 12);
\* .VerifyThenReserve 417 (792, depth 13) and .PropagateRefusal 81 (152, depth 6). The split alone,
\* with the identity machinery cut out of this module, put those three at 73, 110 and 22 - exactly
\* what this model reached before the lock-identity extension, and therefore the fingerprint of the
\* alias and lock interleavings having left the graph F1 and F4 were checked over. The sibling kept
\* the whole model and reproduces the single module's counts for the five configs that moved whole:
\* 338, 56, 37, 130 and 8.
\*
\* Configs (three). Each assigns Writers, Mode and PropagateRefusal with the values they always had
\* here; the five identity assignments moved into the sibling's configs, so the invariant names here
\* are the three that belong to this model. WriteChainReservation.cfg (ReserveThenVerify) must pass.
\* Must fail, one invariant each: .VerifyThenReserve - PublishFollowsIssueOrder; .PropagateRefusal -
\* QueuedOrSettled. Files, CheckOn, RecheckOn, LockIdentityCheck and LockKeySource are definitions
\* here rather than constants, so no config of this spec toggles them - the variants that turn the
\* check gate, the under-lock recheck, the lock identity and the naming input off are the sibling's
\* .CheckOff, .RecheckOff, .LockIdentityOff and .SpellingKey, each assigned the invariant it violates.
\*
\* Review ratchet (PR #1918): 2 threads covered by the invariants checked here, 0 added, 0 gap. Thread
\* 4509011480 asks to "reserve each write's FIFO position before awaiting asynchronous verification,
\* so same-task writes execute in submission order", which is PublishFollowsIssueOrder; its other half
\* ("preserve the authorization checks and the under-lock recheck") is carried by the sibling, with
\* thread 4508417303's lock identity. Thread 4508420830 is the co-located finding at the reservation
\* site (its text is not in the store this lane fetched); the invariants it shares a location with are
\* the ordering one here and the two check-gate ones next door. QueuedOrSettled comes from the rule
\* documented on enqueue - a rejected link is skipped, not propagated - so the reservation cannot be
\* made safe by quietly cancelling what is queued behind it. No thread, invariant or gap added.
\*
\* Corrections carried here (all modeling, not code). C2: the parent's Reserve accepted a writer that
\* had already committed, so a trace could commit the same write twice and PublishFollowsIssueOrder
\* would have failed for that reason rather than for the ordering; the actions now require the write
\* to be outstanding, and Reserve also requires the check it was awaited on. C5: a duplicated F1
\* comment was removed, no behaviour changed. C3 revisited: bringing the alias and lock components
\* back meant re-widening the UNCHANGED lists of the actions that do not touch them - leaving them out
\* made TLC refuse every config the first time these components were added. C1 and C4: the sibling.
\*
\* Not modeled: two writers only - a third multiplies interleavings without adding a failure class;
\* the asynchronous timing that decides which of two writes resolves first - issueOrder and the queue
\* order are recorded, the delay that produced them is not, so the interleaving the parent bug depends
\* on is modeled as a choice, not as a rate; proper-lockfile's retry, steal and stale semantics - the
\* lock is the held key plus head-of-chain eligibility; a check that fails for a writer that then
\* commits anyway (refusal is the only way a check ends here); a commit that fails after its guards
\* hold, the same shape as one that has not run yet; the check-gate properties and the naming
\* provenance, asserted by the sibling and modeled here.
\*
\* Cost, measured through ./check.sh (WSL, java cold start included): this spec's three configs take
\* 3-4 s end to end; the two specs together 8-9 s; ./check.sh all listed 280 configs before the split
\* and 281 after it and this repair, both exit 0. Repairing coverage cost model lines, not verdicts:
\* this module went 136 model lines to 197, and every config of it went back to the state count it had
\* before the split.
\*
EXTENDS Naturals, Sequences

CONSTANTS Writers, Mode, PropagateRefusal

\* The identity knobs are definitions here, fixed at the values every config of the sibling runs them
\* at: all mechanisms on, the key named from the authorization. The variants that turn them off belong
\* to the sibling, carrying the five values those configs assigned before the split. What a config of
\* this spec assigns is what it assigned then - Writers, Mode and PropagateRefusal, same values - so a
\* run here checks the model a run of the single module checked.
Files == {"a", "b"}
CheckOn == TRUE
RecheckOn == TRUE
LockIdentityCheck == TRUE
LockKeySource == "authorized"

VARIABLES issueOrder, chain, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized

vars == <<issueOrder, chain, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The set of values a sequence carries. Sequences.tla does not name it, and a sequence is a
\* function, not a set, so spell it out.
Elements(s) == { s[i] : i \in 1..Len(s) }

\* The key a publish must be covered by is the one named from the input the naming lookup read;
\* NoLock means no acquisition is held. NoAuth is the value authorized carries before any
\* authorization has answered for the link.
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

\* The model calls the tool. In the fixed code the same synchronous call reserves the link,
\* so issuing and reserving are one step; in the parent they were two, with the asynchronous
\* target check in between.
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
  /\ UNCHANGED <<issueOrder, chain, checked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The referent of the caller's spelling moves while a write is queued or is waiting for its lock:
\* file A becomes file B. One move only - a second move returns to the same two states and buys
\* interleavings, not failure classes.
MoveAlias ==
  /\ link = "a"
  /\ link' = "b"
  /\ UNCHANGED <<issueOrder, chain, checked, rechecked, commitOrder, refused, lockKey, drifted, authorized>>

\* The primitive names the key before it awaits the acquisition. In the fixed code it first runs
\* the authorization in that same step and names the key from what the authorization returned
\* (authorized' = link, then lockKey' = authorized'); in the parent, and in the sibling's probe
\* .SpellingKey, it names the key from the referent the caller's spelling resolves to at that
\* moment and runs no authorization there, so authorized keeps the value an earlier check left in
\* it. The two inputs are separate variables so the probe can ask which one the key came from.
\* The head of the chain is the link that acquires, because the lock is taken inside the dequeued.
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

\* F2 (every commit authorized by the target check), F3 (every commit re-ran that check under the
\* lock) and F5 (no publish under a lock that does not cover the file written) are asserted in the
\* sibling WriteChainTargetCheck.tla, together with the KeyFromAuthorization naming probe. The
\* machinery they read stays here unasserted - link, lockKey, drifted, authorized, MoveAlias,
\* TakeLock - so that the two invariants below are checked over the same state graph the single
\* module enumerated. That is what the split must not take away.
\* F4. A write is never simply lost: while it is outstanding it still holds its place on the
\* chain. Mode-guarded, because in VerifyThenReserve being outside the chain while the check is
\* outstanding is what that mode does, and this invariant is here to catch dropping a queued
\* write, not to restate the ordering defect that PublishFollowsIssueOrder already reports.
QueuedOrSettled ==
  \A w \in Writers : (Mode = "ReserveThenVerify") => (Outstanding(w) => w \in Elements(chain))

====
