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
\*  F5  The file the caller's spelling resolves to moves while the write is queued or is
\*      waiting for the lock its key named, so the guard publishes a file that no longer sits
\*      behind the lock it holds, and a writer holding the other key overwrites it.
\* Invariants, each the opposite of one failure: PublishFollowsIssueOrder (F1),
\* CheckBeforeCommit (F2), RecheckUnderLockBeforeCommit (F3), QueuedOrSettled (F4), and
\* NoDriftedPublish (F5): no writer is ever recorded as published under a lock that does not
\* cover the file it published.
\*
\* Modes name the code, not the model: ReserveThenVerify is the fixed rule - guardedWrite
\* reserves the link synchronously and the target check runs inside the link. VerifyThenReserve
\* is the parent - the check was awaited before enqueue and the slot was taken afterwards.
\* CheckOff sabotages the check gate only; RecheckOff sabotages the under-lock recheck only;
\* PropagateRefusal sabotages the chain's rule that a rejected predecessor is skipped rather
\* than propagated. Each config changes one mechanism and nothing else, and each one below
\* violates exactly one invariant, named in the Configs paragraph.
\*
\* LockIdentityOff turns off one comparison and nothing else: the check the fixed primitive
\* performs before publishing, between the key it named and the file it is about to write. The
\* referent of the caller's spelling is free to move in every config (MoveAlias takes file A to
\* file B once), because without it the model cannot express "the file moved while we waited".
\* Files = {"a", "b"} is the set of referents. link is the referent the caller's spelling resolves
\* to NOW. authorized is the target the authorization returned, and lockKey is the key an
\* acquisition holds. LockKeySource names the model after the code, not after the model: the
\* fixed primitive authorizes in the same step that names the key, and names the key from what
\* the authorization returned (LockKeySource = "authorized"); the parent named it from the
\* referent the spelling resolves to at that moment and ran no authorization there
\* (LockKeySource = "spelling", the probe config .SpellingKey). Both inputs are model values,
\* so the probe asks what the code change turns on: does any guard decision notice WHICH input
\* the key was named from?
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
\* Expected before the run for the lock-identity extension (written before running TLC on the
\* extended model, and before the identity check was written into it): with the key named before
\* the acquisition and the referent free to move, the model should reach a commit whose held key
\* names a different file than the one it published, so .LockIdentityOff violates NoDriftedPublish
\* and nothing else; with the check on, no writer should ever enter drifted and the primary config
\* should stay clean. The older configs must go on violating exactly the invariants named in the
\* Configs paragraph - if one of them goes quiet, the new mechanism masked an older defect rather
\* than leaving it visible. Expected null results: no violation in the primary config, and no line
\* of the directory sweep changes for any other spec, because nothing outside this module was
\* touched. Counts are expected to grow in every config, since two state components and two
\* actions were added; growth by itself is not a finding.
\*
\* Expected before the run for the naming-input probe (written after extending the model and
\* before running TLC on it, and about the five failure-class invariants the probe inherits):
\* .SpellingKey PASSES, which would make it the first variant in this directory that fails no
\* invariant, and a pass would be a null result, not a green light. Reason stated in advance:
\* every guard decision here compares the held key with the referent the publish reads at commit,
\* and TakeLock reads its input from the same state one step earlier, so no reachable pair of
\* states differs in what a commit or a refusal requires; only the value authorized carries
\* differs, and no invariant reads it. That is the model-level counterpart of what the lane
\* measured in code: naming the key from the caller's spelling again, with authorize-then-name
\* kept, leaves both new rows green (2 passed, 0 failed) and all 240 consumer rows green (240,
\* 0). If .SpellingKey instead violated an invariant the reading would run the other way: the
\* model would show a difference the code hid, and the equivalence claim would have to be
\* re-argued against it. It did not.
\*
\* Actual after the run of that extension (./check.sh WriteChainReservation, six configs then,
\* exit 0, all of them behaving as assigned, run again after the Expected paragraphs above were
\* written). The null results held:
\* the primary config is clean, and no line of the directory sweep changed for any other spec.
\* Every expected counterexample appeared, each violating exactly the invariant the Configs
\* paragraph names for its config. The new one, .LockIdentityOff, is: issue w1, check w1, recheck
\* w1, take the lock - its key names file a; the alias moves, so the same spelling now resolves to
\* file b; commit. drifted = {w1}. With the identity check on that commit is not enabled, so no
\* writer ever enters drifted. Five corrections were needed; all five were modeling, not code:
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
\*  C3  Adding link, lockKey and drifted left the four older actions' UNCHANGED lists short, and
\*      TLC refused every config ("Successor state is not completely specified by action Issue ...
\*      not assigned: drifted, lockKey, link") until all three were listed there too.
\*  C4  A first attempt appended UNCHANGED <<checked, rechecked, refused, link>> to the end of the
\*      Next disjunction. /\ binds tighter than \/, so it conjoined only the last action and every
\*      config reported "unknown" instead of a verdict; [][Next]_vars already supplies stuttering.
\*  C5  The file also carried the F1 comment twice in a row. It is removed; it changed no
\*      behaviour and is recorded only so the line counts are not read as model changes.
\* Reachable-state counts, this cell before (the model as first committed) and after (now),
\* in distinct states with generated states and search depth: the primary config 73 (109,
\* depth 9) becomes 290 (650, depth 12) and stays clean; .VerifyThenReserve 110 (170, depth
\* 11) becomes 357 (732, depth 13) and still violates PublishFollowsIssueOrder; .CheckOff
\* 15 (depth 4) becomes 56 (92, depth 5), .RecheckOff 10 (depth 4) becomes 37 (55, depth
\* 5), .PropagateRefusal 22 (depth 5) becomes 81 (152, depth 6), each still violating only
\* the invariant its own config is assigned. The new .LockIdentityOff reaches 127 distinct
\* states (286, depth 7) and violates NoDriftedPublish: that is the guard-off behaviour, so
\* the pair to read is 127 states whose traces include a publish recorded in drifted,
\* against 290 clean states in which that commit is never enabled. Directory sweep: 261
\* configs before this spec existed, 266 after it (previous cell), 267 now; every line
\* outside WriteChainReservation is byte-identical between the two sweeps of this cell.
\*
\* Review ratchet (PR #1918), unchanged by the naming-input cell in coverage: 3 threads
\* covered, 1 added invariant, 0 gap. That cell added no thread and no invariant; it added a
\* state component, a mode constant and one probe config for thread 4508417303, read from the
\* side the fix changes - which input the key is named from - and its verdict is in the Actual
\* paragraph above. What that cell showed this model cannot state is recorded under Not
\* modeled rather than counted as a gap in what these threads ask for. Thread 4509011480
\* covers three invariants: it asks to "reserve each write's FIFO position before awaiting
\* asynchronous verification, so same-task writes execute in submission order" -
\* PublishFollowsIssueOrder - and in the same comment to "preserve the authorization checks and
\* the under-lock recheck", which is CheckBeforeCommit and RecheckUnderLockBeforeCommit made into
\* invariants so that "preserve" is a fact about the model rather than a promise about the diff.
\* Thread 4508417303 asks to "check the authorized target's lock identity in both guarded
\* primitives" so that an alias moving from A to B while a write waits for A's lock cannot publish
\* B under A's lock - NoDriftedPublish. Thread 4508420830 is the co-located finding at the
\* reservation site (its text is not in the review store this lane fetched, so nothing is claimed
\* about its wording beyond the citation); the two invariants it shares a location with are the
\* pair above. QueuedOrSettled remains the single added invariant: it comes from the rule already
\* documented on enqueue - a rejected link is skipped, not propagated - and is here so that the
\* reservation cannot be made safe by quietly cancelling whatever is queued behind it. No open
\* thread at either site asks for anything this model cannot express, so the gap count is 0.
\*
\* Not modeled: two writers only (a third multiplies interleavings without adding a failure
\* class); what a check returns - the model records that a check finished and, separately, which
\* file the spelling resolves to, so a link that moves is modeled but a check that read the wrong
\* side of a swap is not; proper-lockfile's own retry, steal and stale semantics - the lock is
\* modeled as the key an acquisition holds plus head-of-chain eligibility, and "under the lock"
\* is still "at the head of the chain"; two chains reaching one file (different cwds, or another
\* writer that names the key differently); version tokens and the compare, so a stale write and a
\* fresh one are the same step here; a check that fails for a writer that then commits anyway
\* (refusal is the only way a check ends in refusal here); scheduling and any probability that the
\* drift actually occurs - TLC enumerates the interleaving, it does not weigh it; a key derivation
\* that answers differently from the authorization about one stable path - every lookup here
\* answers with a referent, so the shape that turned the consumer lane red (a naming lookup that
\* returned the caller's literal spelling while the authorization returned the referent) has no
\* state to live in, and .SpellingKey is the nearest question this model can be asked about it; a
\* commit that fails after its guards hold, which is the same reachable shape as one that has not
\* run yet.
\*
\* Configs (seven): WriteChainReservation.cfg (ReserveThenVerify, all four mechanisms on, key
\* named from the authorization) must pass. Must fail, one invariant each: .VerifyThenReserve -
\* PublishFollowsIssueOrder (QueuedOrSettled is written mode-guarded and stays silent there, so
\* this cfg reports the ordering defect alone); .CheckOff - CheckBeforeCommit; .RecheckOff -
\* RecheckUnderLockBeforeCommit; .PropagateRefusal - QueuedOrSettled; .LockIdentityOff -
\* NoDriftedPublish. .SpellingKey is the naming-input probe: it changes which input TakeLock
\* names the key from and nothing else, and it is assigned KeyFromAuthorization - naming
\* provenance, not one of the five failure classes, because the probe runs with all five
\* mechanisms on and its five-invariant run passed, as the two paragraphs about it record.
\*
\* Cost, measured on this machine through ./check.sh (WSL, java cold start included):
\* ./check.sh WriteChainReservation over the primary config and the five variants took 6 s of wall
\* time end to end, exit 0. ./check.sh all over this directory took 292 s before this cell's
\* changes, listing 266 configs, and 290 s after them, listing 267; both exit 0, and the line diff
\* between the two runs is the six WriteChainReservation lines - five rewritten, one added - and
\* nothing else. One per-config log prints a "Finished in 59s" stamp while the six configs together
\* ran inside the 6 s above, so that stamp is clock skew inside the JVM and the outer measurement
\* is the one reported here.
\* Actual after the run for the naming-input probe. The prediction held where it was made:
\* run against the five failure-class invariants alone, .SpellingKey violates none of them and
\* enumerates 290 distinct states (650 states generated, search depth 12) - exactly the counts
\* the primary config had before this cell extended the model, because in that mode no action
\* ever writes authorized - while the primary reaches 338 (704, depth 12) and stays clean. On
\* behaviour, then, the two naming inputs are equivalent, which is the null result the lane
\* measured in code: name the key from the caller's spelling again, keep authorize-then-name,
\* and both new rows (2 passed, 0 failed) and all 240 consumer rows (240, 0) stay green. The
\* difference is visible only to a property that reads the two inputs against each other, and
\* no guard decision is such a property - which is the finding, not an oversight. Naming
\* provenance was then run explicitly: the primary with KeyFromAuthorization is clean at 338
\* distinct states, while .SpellingKey with it fails in 8 distinct states (depth 3) at issue
\* w1, take the lock - lockKey = "a" named from the referent while authorized = "none", the
\* authorization having never answered. That property is now listed by both configs, by the
\* primary because it holds there and by .SpellingKey as the invariant that config is assigned,
\* so the directory rule that every variant fails an invariant still holds. Final run:
\* ./check.sh WriteChainReservation over the seven configs took 7 s end to end and exits 0;
\* the seven per-config runs took 7 s together. Primary clean, 338 (704, depth 12).
\* .SpellingKey fails KeyFromAuthorization, 8 distinct (8, depth 3) - it stops at the first
\* violation, so the 290 above is the count its full enumeration reached in the five-invariant
\* run, not in this one. The five older variants go on violating exactly the invariant each is
\* assigned - CheckBeforeCommit, RecheckUnderLockBeforeCommit, QueuedOrSettled,
\* NoDriftedPublish, PublishFollowsIssueOrder - so the new mechanism masked nothing, and their
\* counts against this cell's starting point: .VerifyThenReserve 357 (732, depth 13) becomes
\* 417 (792, depth 13), .LockIdentityOff 127 (286, depth 7) becomes 130 (286, depth 7), and
\* .CheckOff 56 (92, depth 5), .RecheckOff 37 (55, depth 5) and .PropagateRefusal 81 (152,
\* depth 6) are unchanged. The directory now holds 270 config files for ./check.sh all to list:
\* 267 at the previous cell's sweep, the one added here, and two the paused cell left untracked
\* in the directory. That is a file count - the full sweep was not re-run in this cell, and its
\* line diff against the previous sweep is unmeasured here. One per-config log again prints a
\* "Finished in 59s" stamp inside a run the outer clock timed at under a second.

EXTENDS Naturals, Sequences

CONSTANTS Writers, Files, Mode, CheckOn, RecheckOn, PropagateRefusal, LockIdentityCheck, LockKeySource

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

\* Naming provenance: the key an acquisition holds is the answer the authorization returned.
\* This is the one property in the module that reads the two naming inputs against each other,
\* so it is what tells the fixed rule from the probe. The primary config lists it (it holds,
\* because TakeLock authorizes and names in the same step) and .SpellingKey lists it as the
\* invariant that config is assigned. It is not one of the five failure classes above: no
\* guard decision consults it, which is exactly what the probe was for.
KeyFromAuthorization == lockKey = NoLock \/ lockKey = authorized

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
\* (authorized' = link, then lockKey' = authorized'); in the parent, and under .SpellingKey, it
\* names the key from the referent the caller's spelling resolves to at that moment and runs no
\* authorization there, so authorized keeps the value an earlier check left in it. The two
\* inputs are separate variables so the probe can ask which one the key came from. The head of
\* the chain is the link that acquires, because the lock is taken inside the dequeued link.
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

\* F2. Every commit was authorized by the target check.
CheckBeforeCommit == \A w \in Elements(commitOrder) : w \in checked

\* F3. Every commit re-ran that check under the lock.
RecheckUnderLockBeforeCommit == \A w \in Elements(commitOrder) : w \in rechecked

\* F5. No write is published under a lock that does not cover it: drifted collects exactly the
\* commits whose held key and the key of the file actually published disagree, so no writer ever
\* entering drifted states that every publish was covered by the lock it believed in.
NoDriftedPublish == drifted = {}

\* F4. A write is never simply lost: while it is outstanding it still holds its place on the
\* chain. Mode-guarded, because in VerifyThenReserve being outside the chain while the check is
\* outstanding is what that mode does, and this invariant is here to catch dropping a queued
\* write, not to restate the ordering defect that PublishFollowsIssueOrder already reports.
QueuedOrSettled ==
  \A w \in Writers : (Mode = "ReserveThenVerify") => (Outstanding(w) => w \in Elements(chain))

====

