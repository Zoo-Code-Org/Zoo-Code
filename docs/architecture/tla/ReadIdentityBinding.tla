---- MODULE ReadIdentityBinding ----
\* Models the version a tool read reports: the identity a read takes from the file it
\* actually opened, and the observation the tool records so a later guarded publish can
\* compare against it. Source: the bytes and the identity behind one open handle
\* (readThroughHandle, called by ReadFileTool.execute for the native and the legacy shape,
\* by ApplyDiffTool.execute for its hunk read, and by the hunk loop in
\* ApplyPatchTool.handleUpdateFile). Sink: the observation the registry keeps for the path.
\* A link naming one file for a lookup and another for the open is the whole hazard, so
\* link, open, identity lookup, delivery and record are five actions with room between them.
\* Everything else is an oracle: what a token means, the lock, the publish's compare, the
\* registry.

\* Failures this change must prevent, one sentence each:
\*   F1 A version taken from a lookup of the path is recorded while the bytes came from
\*      another file, so a later write that matches that version overwrites the file the
\*      path names with content built from bytes no reading of it named.
\*   F2 A version is recorded for a file the path no longer names, so the publish's version
\*      check compares against something other than the file it will replace.
\*   F3 The recorded version does not name the file the tool read even though both are known,
\*      because the record answered a different question than the read did.
\*   F4 The handle is left open when its identity lookup fails, so the read trades a file
\*      descriptor for a token it never uses.
\*   F5 Bytes are delivered from wherever the path points at read time instead of from the
\*      file the open landed on, so no later check can tell which file they came from.

\* Invariants, each the opposite of one failure: AuthorityNamesBytesSource (F1, F3),
\* AuthorityNamesPathFile (F2), AuthorityIsHandleIdentity (F3), HandleReleasedAfterDelivery
\* (F4), ReadDeliversWhatItOpened (F5). A failed identity lookup still delivers bytes here
\* because the delivery action is not gated on it at all, which is how the code reads; the
\* unit spec asserts the same against a real handle.

\* Modes name the code, not the model: Bound is the shipped rule - the identity is taken
\* through the open that supplies the bytes, and the observation is recorded only when the
\* post-read lookup of the path answers the same identity, which answers a different
\* question, whether the path still names that file. Parent is the rule this change
\* replaces: the path is looked up before the read, the bytes come from the path, and the
\* record stands when two lookups of the path agree. PathToken is the tempting half-fix -
\* the open supplies the bytes, but the recorded version is still the one a lookup of the
\* path named. NoAgreementCheck sabotages the agreement check only, keeping the handle's
\* own identity. NoCloseOnStatFailure sabotages the release only, where the lookup failed.

\* Expected before the run (written before running any config, and after reading the review
\* comment that asked for this binding): the primary is clean, because the record action
\* compares the handle's identity against the path's answer and refuses otherwise, so
\* AuthorityNamesBytesSource, AuthorityNamesPathFile and AuthorityIsHandleIdentity hold by
\* the shape of that action rather than by luck - their non-vacuity comes from the variants.
\* Expected for Parent: it violates AuthorityNamesBytesSource where the path names one file
\* for the read and another for the record, and ReadDeliversWhatItOpened too, because it has
\* no open at all. Expected for PathToken: it violates AuthorityIsHandleIdentity, and a
\* clean run there would mean the model cannot tell the half-fix from the fix. Expected for
\* NoAgreementCheck: it violates AuthorityNamesPathFile and nothing else, because the token
\* still names the file the bytes came from. Expected for NoCloseOnStatFailure: it violates
\* HandleReleasedAfterDelivery and nothing else. Expected null result: no variant violates
\* two invariants, and the primary reaches no state where an observation is recorded before
\* the bytes are delivered.
\*
\* Actual after the run (./check.sh ReadIdentityBinding over the primary and the four
\* variants; three timings, 7 s, 5 s and 5 s end to end, java cold start each time, exit 0
\* all three). The primary is clean at 128 distinct states (340 generated, depth 7). Each
\* variant violated exactly the invariant its Configs sentence assigns it and no other:
\* .Parent - AuthorityNamesBytesSource - 98 distinct (188 generated, depth 5); .PathToken -
\* AuthorityIsHandleIdentity - 281 (602, depth 6); .NoAgreementCheck - AuthorityNamesPathFile
\* - 110 (252, depth 6); .NoCloseOnStatFailure - HandleReleasedAfterDelivery - 43 (73, 4).
\* The .Parent trace as TLC returns it: DeliverByPath (the read takes A's bytes), LinkMoves
\* (the path starts naming B), PathLookUp (the lookup names B), Record (the two path answers
\* agree, so B's version is recorded against bytes that came from A). PathLookUp is not
\* ordered against the read, which mirrors the code, where the pre-read lookup and the read
\* are separate calls; the harm is the same whichever runs first. The replay on the real
\* code is the rows added to the three tool specs: with the link moved at the open this
\* production records nothing and the parent production records the version the path named -
\* 113 passing and 2 red (readFileTool), 12 and 1 (applyDiff guardedWrite), 78 and 1
\* (applyPatch execute), measured with the parent production in place. Two corrections to
\* the model, neither a change of prediction: HandleReleasedAfterDelivery first read as an
\* open handle is closed, a state property, and the primary violated it right after the open,
\* because the release had been modelled as its own action where the code releases inside the
\* block the read returns through; the release now rides with the delivery and the invariant
\* is about the read having returned, the only part a caller can observe, and the sabotage
\* still violates it. As predicted, a clean primary is not evidence about the link move: it
\* says only that the record refuses. The null results held - no variant violated two
\* invariants, and no run recorded an observation before the bytes arrived.

\* Review ratchet (PR #1918 thread 4558320078): 0 covered, 3 added, 3 gaps. Added:
\* AuthorityNamesBytesSource, AuthorityIsHandleIdentity and ReadDeliversWhatItOpened turn
\* that thread's sentence into invariants, and PathToken exists because the thread asks for
\* the binding rather than for a re-check. Covered: nothing - no spec here modelled the
\* version a read reports before this one. Gaps: the publish-time compare the thread names
\* as the harm is a consequence this model stops short of, so the wrong authority is shown
\* rather than the overwrite it authorizes; the four call sites the thread names share one
\* read cycle here, so the model cannot tell a tool that reads text from one that reads
\* bytes; and whether an open follows a link at all, on which filesystem, is assumed.

\* Not modeled, and what each costs the reading above: one read cycle only, so a second read
\* of the same path after a mutation is out of reach; the registry is one slot, so an
\* observation replaced by a later read is not modeled; a link move and a write are the same
\* event here (a change of what the path answers) and different ones to a reader; the
\* publish, its lock, its version compare and its report are outside, so an authority that
\* authorizes a wrong overwrite is inferred from the invariant rather than shown.

\* Configs: ReadIdentityBinding.cfg (Bound) must pass. Must fail: .Parent
\* (AuthorityNamesBytesSource, ReadDeliversWhatItOpened), .PathToken
\* (AuthorityIsHandleIdentity), .NoAgreementCheck (AuthorityNamesPathFile),
\* .NoCloseOnStatFailure (HandleReleasedAfterDelivery).

\* Cost, measured here: five configs (primary plus four variants) in one ./check.sh batch,
\* three times, in 7 s, 5 s and 5 s end to end with java cold start each time; the
\* per-config runs quoted above were a separate pass, one config at a time, one or two
\* seconds each. Some TLC logs carry a finish time that does not match the outer
\* measurement, which is JVM and WSL clock skew; the outer measurement is what is reported.
\* Under 300 lines by both counts (split on newlines, and wc -l). The folder sweep
\* ./check.sh all was not run in this cell.

EXTENDS Naturals

CONSTANTS Mode, Files, MaxGen

\* An identity is a file and a generation together: id 2*(g-1)+1 names ("A",g) and
\* id 2*(g-1)+2 names ("B",g), so two lookups agree only if they saw the same file at the
\* same generation, which is what a version token does in the code (device, inode, size,
\* times). 0 means "no identity": a lookup that failed, or nothing recorded yet.
Ids == 1..(2 * MaxGen)
\* The two answers an identity lookup can give that are not an identity: NOTASKED before
\* it is asked, 0 after it was asked and threw. Integers throughout, so no comparison in
\* this spec crosses types.
\* 0 - 1 rather than -1: unary minus needs the Integers module and this spec extends Naturals.
NOTASKED == 0 - 1
ord[f \in Files] == IF f = "A" THEN 1 ELSE 2
idOf[f \in Files, g \in 1..MaxGen] == 2 * (g - 1) + ord[f]
nameOf[i \in Ids] == IF i % 2 = 1 THEN "A" ELSE "B"

\* link is what the path names now, gen what each file holds now, openTarget the file the
\* open landed on, identitySeen what that handle answered (NOTASKED = not asked yet, 0 = it
\* threw), delivered the file whose bytes reached the tool, pathToken the identity a
\* lookup of the path named when it was taken, and pathAtRecord what the path answered at
\* the moment the record ran.

VARIABLES link, gen, openTarget, identitySeen, delivered, authority, pathToken,
          pathAtRecord, closed, recorded

vars == <<link, gen, openTarget, identitySeen, delivered, authority, pathToken,
          pathAtRecord, closed, recorded>>

ver[f \in Files] == idOf[f, gen[f]]

Init ==
  /\ link \in Files
  /\ gen \in [Files -> 1..MaxGen]
  /\ openTarget = "none"
  /\ identitySeen = NOTASKED
  /\ delivered = "none"
  /\ authority = 0
  /\ pathToken = 0
  /\ pathAtRecord = 0
  /\ closed = FALSE
  /\ recorded = FALSE

\* Somebody else changes a file: a new generation, so the identity of that file changes.
Write ==
  \E f \in Files: /\ gen[f] < MaxGen
                     /\ gen' = [gen EXCEPT ![f] = @ + 1]
                     /\ UNCHANGED <<link, openTarget, identitySeen, delivered, authority,
                                    pathToken, pathAtRecord, closed, recorded>>

\* The link moves: the path starts naming another file. Nothing else notices.
LinkMoves ==
  /\ link' \in Files \ {link}
  /\ UNCHANGED <<gen, openTarget, identitySeen, delivered, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* A lookup of the path, taken before the read: it answers the file the path names now.
\* The shipped rule has no reason to take one; Parent and PathToken do.
PathLookUp ==
  /\ Mode \in {"Parent", "PathToken"}
  /\ pathToken = 0
  /\ pathToken' = ver[link]
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, delivered, authority,
               pathAtRecord, closed, recorded>>

\* The open. It lands on the file the path names at that moment, which a link move can
\* have changed since any earlier lookup and can change again before anything reads it.
Open ==
  /\ Mode # "Parent"
  /\ openTarget = "none"
  /\ openTarget' = link
  /\ UNCHANGED <<link, gen, identitySeen, delivered, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* The handle's own identity lookup, or its failure. It reads through the handle, so a
\* later link move cannot change its answer.
HandleLookUp ==
  /\ openTarget # "none"
  /\ identitySeen = NOTASKED
  /\ identitySeen' \in {0, ver[openTarget]}
  /\ UNCHANGED <<link, gen, openTarget, delivered, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* The bytes, and the release that comes back with them. The shipped rule takes the bytes
\* through the handle, so they belong to the file the open landed on whatever the path does
\* next; Parent reads by path. The delivery does not wait on the identity lookup: a handle
\* whose lookup threw still delivers, which is why this action reads identitySeen without
\* requiring it to have succeeded. The release rides along with the delivery because the
\* code releases the handle in the same block the read returns through, so there is no
\* moment a caller can see an open handle and a returned read at once.
\* NoCloseOnStatFailure skips the release on the branch where the lookup failed.
Deliver ==
  /\ openTarget # "none"
  /\ identitySeen # NOTASKED
  /\ delivered = "none"
  /\ delivered' = openTarget
  /\ closed' = IF identitySeen = 0 /\ Mode = "NoCloseOnStatFailure"
                 THEN FALSE ELSE TRUE
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, authority, pathToken,
               pathAtRecord, recorded>>

\* The same read by the rule Parent spells: the path is opened and read at read time, so
\* the bytes come from wherever the path points then and no handle identity is ever known.
DeliverByPath ==
  /\ Mode = "Parent"
  /\ delivered = "none"
  /\ delivered' = link
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* The record. Bound is the shipped rule: the path is looked up again and only an answer
\* that matches the handle's own identity earns an observation, so a read whose path moved
\* out and back records nothing and a read that stayed put records the version of the file
\* it read. PathToken and Parent record the token a lookup of the path named, after
\* checking it against the path's answer now - the same question twice. NoAgreementCheck
\* records the handle's identity without asking the path anything.
Record ==
  /\ delivered # "none"
  /\ recorded = FALSE
  /\ IF Mode = "Bound"
       THEN /\ identitySeen \in Ids
             /\ identitySeen = ver[link]
             /\ authority' = identitySeen
       ELSE IF Mode = "NoAgreementCheck"
         THEN /\ identitySeen \in Ids
               /\ authority' = identitySeen
         ELSE IF Mode = "Parent" \/ Mode = "PathToken"
           THEN /\ pathToken # 0
                 /\ pathToken = ver[link]
                 /\ authority' = pathToken
           ELSE FALSE
  /\ pathAtRecord' = ver[link]
  /\ recorded' = TRUE
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, delivered, pathToken, closed>>

Next ==
  \/ Write
  \/ LinkMoves
  \/ PathLookUp
  \/ Open
  \/ HandleLookUp
  \/ Deliver
  \/ DeliverByPath
  \/ Record

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ link \in Files
  /\ gen \in [Files -> 1..MaxGen]
  /\ openTarget \in Files \cup {"none"}
  /\ identitySeen \in (Ids \cup {0}) \cup {NOTASKED}
  /\ delivered \in Files \cup {"none"}
  /\ authority \in Ids \cup {0}
  /\ pathToken \in Ids \cup {0}
  /\ pathAtRecord \in Ids \cup {0}
  /\ closed \in BOOLEAN
  /\ recorded \in BOOLEAN

\* F1 and F3: the version the tool records names the file its bytes came from. This is
\* the finding's sentence: an authority over one file may not be bought by a read of
\* another.
AuthorityNamesBytesSource ==
  authority # 0 => nameOf[authority] = delivered

\* F2: at the moment it is recorded, the version names the file the path names, so the
\* publish that compares against it is comparing against the file it will replace.
AuthorityNamesPathFile ==
  authority # 0 => authority = pathAtRecord

\* F3: the recorded version is the identity the open reported, not the one a lookup of the
\* path happened to name. Vacuous where no handle identity was ever taken, which is Parent.
AuthorityIsHandleIdentity ==
  (authority # 0 /\ identitySeen # NOTASKED) => authority = identitySeen

\* F4: bytes that reached the tool came from a handle that was released, whatever its
\* identity lookup answered. It is about the read having returned rather than the handle
\* having been opened, because the code releases inside the block the read returns through.
HandleReleasedAfterDelivery ==
  delivered # "none" => closed

\* F5: bytes that reached the tool came from the file an open landed on.
ReadDeliversWhatItOpened ==
  delivered # "none" => delivered = openTarget

====

