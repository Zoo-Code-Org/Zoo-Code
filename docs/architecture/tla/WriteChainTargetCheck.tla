---- MODULE WriteChainTargetCheck ----
\* Models the target check of guardedWrite.ts and the recheck its guard primitives run while the file
\* lock is held, for two writes by ONE task to ONE path: what has to be true before a commit is
\* enabled, and which file that commit is covered by. The chain is here because it decides who is
\* under the lock - the link at the head acquires and re-resolves. Source: the check that authorized a
\* write and the input its key was named from; sink: the commit. realpath, the lock, version tokens,
\* the observation registry and cancellation are oracles; whether a check or recheck finished, the
\* head of the chain, the referent of the spelling, the held key and the authorized target are the
\* state. The ordering of the two writes is checked in the sibling WriteChainReservation.tla, which
\* carries PublishFollowsIssueOrder and QueuedOrSettled and none of the four properties here; the
\* split added no invariant and dropped none, each sentence being checked in exactly one of the two
\* modules.
\*
\* Failures this change must prevent, one sentence each:
\*  F2  A commit happens without the target check that authorized it.
\*  F3  A commit happens without the recheck of that check under the lock.
\*  F5  The file the caller's spelling resolves to moves while the write is queued or is waiting for
\*       the lock its key named, so the guard publishes a file that no longer sits behind the lock it
\*       holds, and a writer holding the other key overwrites it.
\*
\* Invariants, each the opposite of one failure: CheckBeforeCommit (F2), RecheckUnderLockBeforeCommit
\* (F3) and NoDriftedPublish (F5). The fourth property here, KeyFromAuthorization, is not a failure
\* class: it is the naming-provenance probe recorded below, and the only property in either module
\* that reads the two naming inputs against each other. Modes name the code, not the model: CheckOff
\* sabotages the check gate only; RecheckOff the under-lock recheck only; LockIdentityOff turns off
\* one comparison and nothing else - the check the fixed primitive runs before publishing, between the
\* key it named and the file it writes. Each config changes one mechanism and nothing else, and each
\* violates exactly the invariant named in Configs.
\*
\* Files = {"a", "b"} is the set of referents; link is the referent the caller's spelling resolves to
\* NOW; authorized is the target the authorization returned; lockKey is the key an acquisition holds.
\* The two naming inputs are separate variables so the probe can ask which one the key came from. The
\* referent is free to move in every config (MoveAlias takes file A to file B once), because without
\* it the model cannot express "the file moved while we waited". LockKeySource names the model after
\* the code: the fixed primitive authorizes in the same step that names the key and names the key from
\* what the authorization returned ("authorized"); the parent named it from the referent the spelling
\* resolved to at that moment and ran no authorization there ("spelling", .SpellingKey).
\*
\* Expected before the run for the lock-identity extension (written before running TLC on the extended
\* model and before the identity check was written into it): with the key named before the acquisition
\* and the referent free to move, the model should reach a commit whose held key names a different
\* file than the one it published, so .LockIdentityOff violates NoDriftedPublish and nothing else;
\* with the check on, no writer should ever enter drifted and the primary should stay clean. Expected
\* null result: no violation in the primary. Counts were expected to grow in every config, since two
\* state components and two actions were added.
\*
\* Expected before the run for the naming-input probe (written after extending the model and before
\* running TLC on it, and about the five failure-class invariants the probe inherited in the single
\* module): .SpellingKey passes them, a null result and not a green light. Every guard decision
\* compares the held key with the referent the publish reads at commit, and TakeLock reads its input
\* from the same state one step earlier, so no reachable pair of states differs in what a commit or a
\* refusal requires; only the value authorized carries differs, and no failure-class invariant reads
\* it. That is the model counterpart of the lane's code measurement: naming the key from the caller's
\* spelling again, with authorize-then-name kept, leaves both new rows green (2 passed, 0 failed) and
\* all 240 consumer rows green (240, 0). Had it violated an invariant instead, the equivalence claim
\* would have to be reexamined against it.
\*
\* Expected before the run of this split (written after cutting the module in two, before running TLC
\* on either half): this module keeps the model as it was - same state, same eight actions, same
\* constants - so every count here is expected to match the single module's count for the same config,
\* and each of the four configs here is expected to go on violating exactly the invariant named in the
\* Configs paragraph. The two invariants that moved to the sibling are not re-stated here: if either
\* was doing work in one of these four configs, that config would now pass and the split would have
\* hidden a finding rather than moved it. Expected null result: the directory sweep changes on these
\* two specs and nowhere else.
\*
\* Actual after the run of this split (./check.sh WriteChainReservation WriteChainTargetCheck: eight
\* configs, 9 s end to end, RC 0): primary clean at 338 distinct states (704 generated, depth 12);
\* .CheckOff 56 (92, 5) violates CheckBeforeCommit; .RecheckOff 37 (55, 5)
\* RecheckUnderLockBeforeCommit; .LockIdentityOff 130 (286, 7) NoDriftedPublish; .SpellingKey 8 (8, 3)
\* KeyFromAuthorization. Every count equals what the single module produced for the same config, so
\* nothing was lost or gained by the cut. The null result held: the sweep lists 280 configs before the
\* split and 281 after, both exit 0, and every line outside these two specs is byte-identical between
\* the two sweeps.
\*
\* Corrections carried here (all modeling, not code). C1: CheckOff first PASSED, because the recheck
\* step required the earlier check, so a commit that skipped the check still had to pass through a
\* recheck that implied it, and the missing gate was masked; the recheck is a fresh resolution in the
\* code - the primitives call verifyTarget() again rather than consulting a cached verdict - so the
\* requirement was wrong as well as masking, and it went with the TypeOK clause rechecked \subseteq
\* checked (replaced by rechecked \subseteq Writers). C3: the new link, lockKey and drifted were left
\* out of the older actions' UNCHANGED lists, so TLC refused every config. C4: appending an UNCHANGED
\* list to the end of Next conjoined only the last action, /\ binding tighter than \/; [][Next]_vars
\* already supplies stuttering. C2 and C5 belong to the ordering module.
\*
\* Counts before the split, so the numbers stay comparable across it: the five per-config counts are
\* recorded in the Actual paragraph below, and each matches. Three facts there do not carry over. That
\* config, run against the five failure-class invariants alone, enumerated 290 (650 states, depth 12)
\* - what the primary reached before the identity extension, since no action writes authorized in that
\* mode, against 261 clean states in which the drifted commit is never enabled. The identity extension
\* took the primary 73 to 290, .VerifyThenReserve 110 to 357 (later 417), and .CheckOff and
\* .RecheckOff from 15 and 10 to 56 and 37, each violating only its own invariant; .LockIdentityOff
\* first reached 127 (286, depth 7) and 130 once the probe's constant arrived. Its counterexample:
\* issue w1, check w1, recheck w1, take the lock - its key names file a; the alias moves, the spelling
\* resolves to file b; commit; drifted = {w1}.
\*
\* Configs (five): WriteChainTargetCheck.cfg (ReserveThenVerify, all mechanisms on, key named from the
\* authorization) must pass. Must fail, one invariant each: .CheckOff - CheckBeforeCommit; .RecheckOff
\* - RecheckUnderLockBeforeCommit; .LockIdentityOff - NoDriftedPublish; .SpellingKey -
\* KeyFromAuthorization, naming provenance rather than a failure class, because the probe runs with
\* every mechanism on and its failure-class run passed, as the paragraph above records.
\*
\* Review ratchet (PR #1918): 2 threads covered by the invariants checked here, 0 added by the split,
\* 0 gap. Thread 4509011480 asks in the same comment to "preserve the authorization checks and the
\* under-lock recheck", which is CheckBeforeCommit and RecheckUnderLockBeforeCommit made invariants so
\* that "preserve" is a fact about the model rather than a promise about the diff; its other half, the
\* FIFO reservation, is carried by the sibling. Thread 4508417303 asks to "check the authorized
\* target's lock identity in both guarded primitives" so an alias moving from A to B while a write
\* waits for A's lock cannot publish B under A's lock - NoDriftedPublish; the naming probe added a
\* state component, a mode constant and a config for that thread, not an invariant. No open thread at
\* either site asks for anything these modules cannot express, so the gap is 0 in both. Thread
\* 4508420830, the co-located finding at the reservation site (its text is not in the review store
\* this lane fetched), shares that location with invariants in both modules.
\*
\* Not modeled: two writers only - a third multiplies interleavings without adding a failure class;
\* what a check returns - a finished check is recorded and, separately, which file the spelling
\* resolves to, so a link that moves is modeled but a check that read the wrong side of a swap is not;
\* proper-lockfile's retry, steal and stale semantics - the lock is the key an acquisition holds plus
\* head-of-chain eligibility; a check that fails for a writer that then commits anyway (refusal is the
\* only way a check ends in refusal here); scheduling and any probability that the drift occurs - TLC
\* enumerates, it does not weigh; a key derivation answering differently from the authorization about
\* one stable path, the shape that turned the consumer lane red, which has no state here, so
\* .SpellingKey is the nearest question this model can be asked.
\*
\* Cost, measured through ./check.sh (WSL, java cold start included): the five configs here take 5 s
\* end to end and the two specs together 8-9 s; ./check.sh all listed 280 configs before the split and
\* 281 now, both exit 0. The split first put the ordering pair in a sibling that dropped the alias and
\* lock machinery, shrinking the graph F1 and F4 were checked over; that machinery is back, and the
\* five counts here are the single module's for the same configs, so neither spec checks any invariant
\* on a smaller model than before the split.
EXTENDS Naturals, Sequences

CONSTANTS Writers, Files, Mode, CheckOn, RecheckOn, PropagateRefusal, LockIdentityCheck, LockKeySource

VARIABLES issueOrder, chain, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized

vars == <<issueOrder, chain, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The set of values a sequence carries. Sequences.tla does not name it, and a sequence is a
\* function, not a set, so spell it out.
Elements(s) == { s[i] : i \in 1..Len(s) }

\* The key a publish must be covered by is the one named from the input the naming lookup read;
\* NoLock means no acquisition is held; NoAuth is what authorized carries before an answer.
NoLock == "none"

NoAuth == NoLock

\* Naming provenance: the key an acquisition holds is the answer the authorization returned - the
\* only property here that reads the two naming inputs against each other. No guard reads it.
KeyFromAuthorization == lockKey = NoLock \/ lockKey = authorized

\* Issued and neither committed nor refused yet.
Outstanding(w) == w \in Elements(issueOrder) /\ w \notin Elements(commitOrder) /\ w \notin refused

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

\* The model calls the tool. In the fixed code the same synchronous call reserves the link, so
\* issuing and reserving are one step; in the parent they were two, the check in between.
Issue(w) ==
  /\ w \notin Elements(issueOrder)
  /\ issueOrder' = Append(issueOrder, w)
  /\ IF Mode = "ReserveThenVerify"
       THEN chain' = Append(chain, w)
       ELSE UNCHANGED chain
  /\ UNCHANGED <<checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The parent's half: the slot came after the check, so a write issued first can queue second.
Reserve(w) ==
  /\ Outstanding(w)
  /\ Mode = "VerifyThenReserve"
  /\ w \in checked
  /\ w \in Elements(issueOrder)
  /\ w \notin Elements(chain)
  /\ chain' = Append(chain, w)
  /\ UNCHANGED <<issueOrder, checked, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The asynchronous target check: a write cannot be checked before it holds its chain place.
TargetCheck(w) ==
  /\ Outstanding(w)
  /\ w \in Elements(issueOrder)
  /\ w \notin checked
  /\ (Mode = "VerifyThenReserve") \/ w \in Elements(chain)
  /\ checked' = checked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, rechecked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The recheck the primitives run while the lock is held: the head of the chain, because that is
\* the link the lock covers. A fresh resolution of the target, not a lookup of an earlier
\* verdict - the code calls verifyTarget() again rather than consulting something it cached.
RecheckUnderLock(w) ==
  /\ Outstanding(w)
  /\ RecheckOn
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ w \notin rechecked
  /\ rechecked' = rechecked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, checked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The referent moves while a write is queued or waiting for its lock: file A becomes file B. One
\* move only - a second returns to the same two states and buys interleavings, not classes.
MoveAlias ==
  /\ link = "a"
  /\ link' = "b"
  /\ UNCHANGED <<issueOrder, chain, checked, rechecked, commitOrder, refused, lockKey, drifted, authorized>>

\* The primitive names the key before awaiting the acquisition: the fixed code authorizes in that
\* step and names from the answer (authorized' = link, then lockKey' = authorized'); the parent,
\* and .SpellingKey, name it from the referent and authorize nothing, leaving authorized what an
\* earlier check left. The head of the chain acquires: the lock is taken inside the dequeued link.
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

\* F2. Every commit was authorized by the target check.
CheckBeforeCommit == \A w \in Elements(commitOrder) : w \in checked

\* F3. Every commit re-ran that check under the lock.
RecheckUnderLockBeforeCommit == \A w \in Elements(commitOrder) : w \in rechecked

\* F5. No write is published under a lock that does not cover it: drifted collects exactly the
\* commits whose held key and the key of the file actually published disagree, so no writer ever
\* entering drifted states that every publish was covered by the lock it believed in.
NoDriftedPublish == drifted = {}
====
