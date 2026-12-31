---- MODULE ReadIdentityBinding ----
\* Functions: the version a read reports - the identity a read takes from the file it actually
\* opened, and the observation the tool records so a later guarded publish can compare against it.

\* Source: the bytes and the identity behind one open handle. Sink: the observation the registry
\* keeps for the path.

\* Named code, proposed: readThroughHandle would carry the identity for ReadFileTool.execute's two read
\* paths, ApplyDiffTool.execute's hunk read, and ApplyPatchTool.handleUpdateFile's hunk loop.

\* A link naming one file for a lookup and another for the open is the whole hazard, so link, open,
\* identity lookup, delivery and record are five actions with room between them.

\* Everything else is an oracle: what a token means, the lock, the publish's compare, the registry.

\* Failures this change must prevent, one sentence each:

\* F1 A version taken from a lookup of the path is recorded while the bytes came from another file,
\* so a later write matching that version overwrites the path's file with content no reading named.

\* F2 A version is recorded for a file the path no longer names, so the publish's version check
\* compares against something other than the file it will replace.

\* F3 The recorded version does not name the file the tool read even though both are known,
\* because the record answered a different question than the read did.

\* F4 The handle is left open when its identity lookup fails, so the read trades a file descriptor
\* for a token it never uses.

\* F5 Bytes are delivered from wherever the path points at read time instead of from the file the
\* open landed on, so no later check can tell which file they came from.

\* Invariants, each the opposite of one failure: AuthorityNamesBytesSource (F1, F3), AuthorityNamesPathFile
\* (F2), AuthorityIsHandleIdentity (F3), HandleReleasedAfterDelivery (F4), ReadDeliversWhatItOpened (F5).

\* A failed identity lookup still delivers bytes: delivery is not gated on lookup success
\* (identitySeen = 0). Deliver waits for HandleLookUp to return so the lookup precedes delivery;
\* deliveredVer records the version delivered so AuthorityNamesBytesSource catches stale authority.

\* Modes name the design, not shipped code: the guarded write is unmerged. Bound is the proposed rule:
\* the identity comes through the open that supplies the bytes; the record needs the lookup to agree.

\* Parent is the rule the proposal would replace: the path is looked up before the read, the bytes come
\* from the path, and the record stands when two lookups of the path agree.

\* PathToken is the tempting half-fix: the open supplies the bytes, but the recorded version is still the
\* one a lookup named. NoAgreementCheck sabotages the agreement check only; NoCloseOnStatFailure the release.

\* Result: primary passes with 144 distinct states (364 generated, depth 7). .Parent violates
\* AuthorityNamesBytesSource (117, 202, 5); .PathToken AuthorityIsHandleIdentity (447, 997, 7);
\* .NoAgreementCheck AuthorityNamesPathFile (120, 252, 6); .NoCloseOnStatFailure HandleReleasedAfterDelivery (43, 73, 4).

\* The .Parent trace: DeliverByPath takes A's bytes, LinkMoves the path to B, PathLookUp names B, and
\* Record records B's version against bytes that came from A.

\* Real-code replay, with the parent production in place: 113 passing and 2 red (readFileTool), 12 and 1
\* (applyDiff guardedWrite), 78 and 1 (applyPatch execute).

\* Two model corrections, neither a change of prediction: HandleReleasedAfterDelivery is about the read
\* having returned, the only part a caller can observe; and the release rides with the delivery.

\* Each variant failed the check its config selects; no run recorded an observation before the bytes.
\* .Parent selects AuthorityNamesBytesSource only, so its delivery-side failures stay unchecked there.

\* Findings, PR #1918 thread 4558320078: 0 covered, 3 added, 3 gaps. Added: AuthorityNamesBytesSource,
\* AuthorityIsHandleIdentity and ReadDeliversWhatItOpened; PathToken exists because the thread asks for binding.

\* Ratchet (PR #2958): 2 fixed - NoCloseOnStatFailure keeps recording in the Bound branch, and the
\* handle identity invariant compares only known identities.

\* Ratchet (PR #2958, round 2): threads 5016111682 and 5016111690 fixed - Bound and the Record comment
\* name proposed behavior; the Result line states each variant failed its selected check; 2 fixed.

\* Gaps: the publish-time compare is a consequence this model stops short of; the four call sites share
\* one read cycle; and whether an open follows a link at all, on which filesystem, is assumed.

\* Not modeled: one read cycle only; a one-slot registry; a link move and a write are the same event here;
\* the publish, its lock, its compare and its report are outside, so the wrong authority is inferred.

\* Configs: ReadIdentityBinding.cfg (Bound) must pass. Must fail: .Parent (AuthorityNamesBytesSource),
\* .PathToken (AuthorityIsHandleIdentity), .NoAgreementCheck (AuthorityNamesPathFile), .NoCloseOnStatFailure (HandleReleasedAfterDelivery).

\* Cost, measured here: five configs in one ./check.sh batch, three times, in 7 s, 5 s and 5 s end to end
\* with java cold start each time; the folder sweep ./check.sh all was not run in this cell.

EXTENDS Naturals

Mode == "Bound"

CONSTANTS Files, MaxGen

\* An identity is a file and a generation together: id 2*(g-1)+1 names ("A",g), id 2*(g-1)+2 ("B",g);
\* two lookups agree only at the same generation. 0 means "no identity": a failed lookup, or nothing.
Ids == 1..(2 * MaxGen)
\* The two answers a lookup can give that are not an identity: NOTASKED before it is asked, 0 after
\* it threw. 0 - 1 rather than -1: unary minus needs Integers, and this spec extends Naturals.
NOTASKED == 0 - 1
ord[f \in Files] == IF f = "A" THEN 1 ELSE 2
idOf[f \in Files, g \in 1..MaxGen] == 2 * (g - 1) + ord[f]
nameOf[i \in Ids] == IF i % 2 = 1 THEN "A" ELSE "B"

\* link is what the path names now, gen what each file holds now, openTarget the file the open landed on, identitySeen what
\* that handle answered, delivered the file whose bytes reached the tool, pathToken the identity a lookup named.

VARIABLES link, gen, openTarget, identitySeen, delivered, deliveredVer, authority, pathToken,
          pathAtRecord, closed, recorded

vars == <<link, gen, openTarget, identitySeen, delivered, deliveredVer, authority, pathToken,
          pathAtRecord, closed, recorded>>

ver[f \in Files] == idOf[f, gen[f]]

Init ==
  /\ link \in Files
  /\ gen \in [Files -> 1..MaxGen]
  /\ openTarget = "none"
  /\ identitySeen = NOTASKED
  /\ delivered = "none"
  /\ deliveredVer = 0
  /\ authority = 0
  /\ pathToken = 0
  /\ pathAtRecord = 0
  /\ closed = FALSE
  /\ recorded = FALSE

\* Somebody else changes a file: a new generation, so the identity of that file changes.
Write ==
  \E f \in Files: /\ gen[f] < MaxGen
                     /\ gen' = [gen EXCEPT ![f] = @ + 1]
                     /\ UNCHANGED <<link, openTarget, identitySeen, delivered, deliveredVer, authority,
                                    pathToken, pathAtRecord, closed, recorded>>

\* The link moves: the path starts naming another file. Nothing else notices.
LinkMoves ==
  /\ link' \in Files \ {link}
  /\ UNCHANGED <<gen, openTarget, identitySeen, delivered, deliveredVer, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* A lookup of the path, taken before the read: it answers the file the path names now.
\* The Bound rule has no reason to take one; Parent and PathToken do.
PathLookUp ==
  /\ Mode \in {"Parent", "PathToken"}
  /\ pathToken = 0
  /\ pathToken' = ver[link]
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, delivered, deliveredVer, authority,
               pathAtRecord, closed, recorded>>

\* The open. It lands on the file the path names at that moment, which a link move can
\* have changed since any earlier lookup and can change again before anything reads it.
Open ==
  /\ Mode # "Parent"
  /\ openTarget = "none"
  /\ openTarget' = link
  /\ UNCHANGED <<link, gen, identitySeen, delivered, deliveredVer, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* The handle's own identity lookup, or its failure. It reads through the handle, so a
\* later link move cannot change its answer.
HandleLookUp ==
  /\ openTarget # "none"
  /\ identitySeen = NOTASKED
  /\ identitySeen' \in {0, ver[openTarget]}
  /\ UNCHANGED <<link, gen, openTarget, delivered, deliveredVer, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* The bytes, and the release that comes back with them. The Bound rule takes the bytes through the handle, so they belong
\* to the file the open landed on; Parent reads by path. Delivery does not wait on the identity lookup.
Deliver ==
  /\ openTarget # "none"
  /\ identitySeen # NOTASKED
  /\ delivered = "none"
  /\ delivered' = openTarget
  /\ deliveredVer' = ver[openTarget]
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
  /\ deliveredVer' = ver[link]
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, authority, pathToken,
               pathAtRecord, closed, recorded>>

\* The record. Bound is the proposed rule: the path is looked up again and only an answer that matches the
\* handle's own identity earns an observation. PathToken and Parent record the token a lookup named.
Record ==
  /\ delivered # "none"
  /\ recorded = FALSE
  /\ IF Mode \in {"Bound", "NoCloseOnStatFailure"}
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
  /\ UNCHANGED <<link, gen, openTarget, identitySeen, delivered, deliveredVer, pathToken, closed>>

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
  /\ deliveredVer \in Ids \cup {0}
  /\ authority \in Ids \cup {0}
  /\ pathToken \in Ids \cup {0}
  /\ pathAtRecord \in Ids \cup {0}
  /\ closed \in BOOLEAN
  /\ recorded \in BOOLEAN

\* F1 and F3: the version the tool records names the file and version its bytes came from - an
\* authority over one file or version may not be bought by a read of another.
AuthorityNamesBytesSource ==
  authority # 0 => nameOf[authority] = delivered /\ authority = deliveredVer

\* F2: at the moment it is recorded, the version names the file the path names, so the
\* publish that compares against it is comparing against the file it will replace.
AuthorityNamesPathFile ==
  authority # 0 => authority = pathAtRecord

\* F3: the recorded version is the identity the open reported, not the one a lookup of the
\* path happened to name. Vacuous where no handle identity was ever taken, which is Parent.
AuthorityIsHandleIdentity ==
  (authority # 0 /\ identitySeen \in Ids) => authority = identitySeen

\* F4: bytes that reached the tool came from a handle that was released, whatever its lookup answered.
\* It is about the read having returned: the code releases inside the block the read returns through.
HandleReleasedAfterDelivery ==
  delivered # "none" => closed

\* F5: bytes that reached the tool came from the file an open landed on.
ReadDeliversWhatItOpened ==
  delivered # "none" => delivered = openTarget

====
