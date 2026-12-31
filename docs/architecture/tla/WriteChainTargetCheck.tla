---- MODULE WriteChainTargetCheck ----
\* Functions: the target check of guardedWrite.ts (proposed design, not on main; added by PR #1917
\* and PR #1405) and the recheck its guard primitives run while the file lock is held, for two writes.

\* Source: the check that authorized a write and the input its key was named from; sink: the commit.
\* The chain is here because it decides who is under the lock - the link at the head acquires and re-resolves.

\* Oracles: realpath, the lock, version tokens, the observation registry and cancellation. State: whether
\* a check or recheck finished, the chain head, the spelling's referent, the held key, the authorized target.

\* The ordering is checked in the sibling WriteChainReservation.tla, which carries PublishFollowsIssueOrder
\* and QueuedOrSettled; each sentence is checked in exactly one of the two modules.

\* Failures this change must prevent, one sentence each:

\*  F2  A commit happens without the target check that authorized it.
\*  F3  A commit happens without the recheck of that check under the lock.

\*  F5  The file the caller's spelling resolves to moves while the write is queued or waiting for its
\*      lock, so the guard publishes a file that no longer sits behind the lock it holds.

\* Invariants, each the opposite of one failure: CheckBeforeCommit (F2), RecheckUnderLockBeforeCommit
\* (F3) and NoDriftedPublish (F5). KeyFromAuthorization is the naming-provenance probe, not a failure class.

\* Modes name the code, not the model: CheckOff sabotages the check gate only; RecheckOff the under-lock
\* recheck only; LockIdentityOff turns off one comparison and nothing else.

\* Each config changes one mechanism and nothing else, and each violates exactly the invariant named in Configs.

\* Files = {"a", "b"} is the set of referents; link is the referent the caller's spelling resolves to NOW;
\* authorized is the target the authorization returned; lockKey is the key an acquisition holds.

\* The referent is free to move in every config (MoveAlias takes file A to file B once), because without
\* it the model cannot express "the file moved while we waited". The two naming inputs are separate variables.

\* LockKeySource names the model after the code: "authorized" is the fixed primitive naming the key from
\* what the authorization returned; "spelling" is the parent naming it from the referent, no authorization.

\* Result: primary clean at 278 distinct states (514 generated, depth 12); .CheckOff 44 (65, 5), .RecheckOff
\* 37 (55, 5), .LockIdentityOff 106 (206, 7), .SpellingKey 7 (7, 3), .RecheckNoLock 7 (7, 3).

\* Configs: WriteChainTargetCheck.cfg (ReserveThenVerify, all mechanisms on) must pass. Must fail: .CheckOff
\* (CheckBeforeCommit), .RecheckOff (RecheckUnderLockBeforeCommit), .LockIdentityOff (NoDriftedPublish),
\* .SpellingKey (KeyFromAuthorization), .RecheckNoLock (RecheckHoldsLock).

\* Review ratchet (PR #1918): 2 threads covered, 0 added, 0 gap. Thread 4509011480 is CheckBeforeCommit and
\* RecheckUnderLockBeforeCommit; 4508417303 is NoDriftedPublish; 4508420830 shares the reservation site.

\* Ratchet (PR #2958): thread 4904337179 fixed - the under-lock recheck now requires the lock.
\* Gap: thread 4904337171 in the sibling; a shared INSTANCE is deferred as a heavy lift.

\* Not modeled: two writers only; what a check returns (a finished check is recorded, a link that moves
\* is modeled, a check that read the wrong side of a swap is not); proper-lockfile's retry, steal and stale.

\* Cost: the five configs take 5 s end to end through ./check.sh; the two specs together 8-9 s; the
\* sweep lists 281 configs and exits 0.
EXTENDS Naturals, Sequences

Mode == "ReserveThenVerify"

CONSTANTS Writers, Files, CheckOn, RecheckOn, RecheckLockGuard, PropagateRefusal, LockIdentityCheck, LockKeySource

VARIABLES issueOrder, chain, checked, rechecked, recheckedUnlocked, commitOrder, refused, link, lockKey, drifted, authorized

vars == <<issueOrder, chain, checked, rechecked, recheckedUnlocked, commitOrder, refused, link, lockKey, drifted, authorized>>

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
  /\ recheckedUnlocked \subseteq Writers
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
  /\ recheckedUnlocked = {}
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
  /\ UNCHANGED <<checked, rechecked, recheckedUnlocked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The parent's half: the slot came after the check, so a write issued first can queue second.
Reserve(w) ==
  /\ Outstanding(w)
  /\ Mode = "VerifyThenReserve"
  /\ w \in checked
  /\ w \in Elements(issueOrder)
  /\ w \notin Elements(chain)
  /\ chain' = Append(chain, w)
  /\ UNCHANGED <<issueOrder, checked, rechecked, recheckedUnlocked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The asynchronous target check: a write cannot be checked before it holds its chain place.
TargetCheck(w) ==
  /\ Outstanding(w)
  /\ w \in Elements(issueOrder)
  /\ w \notin checked
  /\ (Mode = "VerifyThenReserve") \/ w \in Elements(chain)
  /\ checked' = checked \cup {w}
  /\ UNCHANGED <<issueOrder, chain, rechecked, recheckedUnlocked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The recheck the primitives run while the lock is held: the head of the chain, because that is the
\* link the lock covers. A fresh resolution of the target, not a lookup of an earlier verdict.
RecheckUnderLock(w) ==
  /\ Outstanding(w)
  /\ RecheckOn
  /\ Len(chain) > 0
  /\ w = Head(chain)
  /\ (~RecheckLockGuard \/ lockKey # NoLock)
  /\ w \notin rechecked
  /\ rechecked' = rechecked \cup {w}
  /\ recheckedUnlocked' = recheckedUnlocked \cup IF lockKey = NoLock THEN {w} ELSE {}
  /\ UNCHANGED <<issueOrder, chain, checked, commitOrder, refused, link, lockKey, drifted, authorized>>

\* The referent moves while a write is queued or waiting for its lock: file A becomes file B. One
\* move only - a second returns to the same two states and buys interleavings, not classes.
MoveAlias ==
  /\ link = "a"
  /\ link' = "b"
  /\ UNCHANGED <<issueOrder, chain, checked, rechecked, recheckedUnlocked, commitOrder, refused, lockKey, drifted, authorized>>

\* The primitive names the key before awaiting the acquisition: the fixed code authorizes in that step
\* and names from the answer; the parent names it from the referent. The head of the chain acquires.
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
  /\ UNCHANGED <<issueOrder, chain, checked, rechecked, recheckedUnlocked, commitOrder, refused, link, drifted>>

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
  /\ UNCHANGED <<issueOrder, checked, rechecked, recheckedUnlocked, refused, link, authorized>>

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
  /\ UNCHANGED <<issueOrder, checked, rechecked, recheckedUnlocked, commitOrder, link, drifted, authorized>>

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

\* F5. No write is published under a lock that does not cover it.
NoDriftedPublish == drifted = {}

\* Under-lock recheck never runs while no lock is held.
RecheckHoldsLock == recheckedUnlocked = {}
====
