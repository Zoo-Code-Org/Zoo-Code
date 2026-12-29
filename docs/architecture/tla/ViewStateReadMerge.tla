---- MODULE ViewStateReadMerge ----
\* Subsystem: getState read-merge for per-view overrides (webview state). Owner PR: #1550 (F1b of the F1 split).
\*

\* Source, branch-only (NOT on main): vps2/f1b-getstate-merge @ dca91cbd09a -- ClineProvider getState, mergedStateValues, the viewBufferSnapshot
\*   copied once at entry, and the overlay rounds (the buffer overlay served in place with the apiProvider fallback; the raw apiConfiguration key is a partial patch, never spread).

\*
\* Sink: getStateToPostToWebview, the state message.

\*
\* F1: a view with a per-view override reads getState() and receives the shared global value, or an undefined shared key leaks into the served apiConfiguration.

\* F2: a mid-read buffer rewrite splits the served state, so the merge serves this snapshot profile name paired with another view settings.

\* F3: the served overlay result does not match the apiProvider presence captured at read entry.
\*

\* Invariants (opposite of the failures): F1 ViewStateReadsOwnMerge; F2 SnapshotNeverSplits; F3 ServedApiMatchesEntryPresence.
\*

\* EXPECTED: base cfg passes clean; SharedWinsOverBuffer and UnsetFieldHidesDefault violate ViewStateReadsOwnMerge through the mode clause;
\*   ApiConfigSpreadOverlayOnShared violates it through the apiConfiguration clause; MidReadBufferRewrite violates SnapshotNeverSplits;
\*   LiveOverlayPresence violates ServedApiMatchesEntryPresence on its own.

\*
\* Configs (carrier pattern, operator Mode default, MC module): ViewStateReadMerge.cfg (Mode=Fixed, must pass) plus .SharedWinsOverBuffer,

\*   .ApiConfigSpreadOverlayOnShared, .UnsetFieldHidesDefault, .MidReadBufferRewrite and .LiveOverlayPresence.
\*

\* Ratchet: 0 covered, 2 added, 2 gap (two unresolved #1550 threads, write-path profile races, routed to ProfileRecordRevision / #1919).

\*   Round 5 (2026-12-22): MC layout and entry presence capture are added; all five cfgs re-run on the fix commit.
\*   Base state count moved 144 to 294 with the new servedProv variable; the sabotage check violated the new invariant.

\*

\* Result: base cfg passed clean (294 distinct states); SharedWinsOverBuffer, ApiConfigSpreadOverlayOnShared and UnsetFieldHidesDefault violated
\*   ViewStateReadsOwnMerge; MidReadBufferRewrite violated SnapshotNeverSplits; LiveOverlayPresence violated ServedApiMatchesEntryPresence. Cost: 6 TLC runs (1 base + 5 variants), each under a minute.

\*
\* Adjacency: ProfileSelectionSettings.tla (PR 2959, open) is the write side, this module the read side; ViewStateRegistration.tla (PR 2959, open) models launch registration.

EXTENDS Integers, FiniteSets

Mode == "Fixed"

Bufs == {"B0", "B1", "B2"}
OwnedBufs == {"B1", "B2"}
Shared == "s1"

VARIABLES buf, snap, snapProv, servedProv, inGet, servedMode, servedCur, servedApi, apiOwner, apiSrc,
          snapAtRead, overlayApiProv

vars == <<buf, snap, snapProv, servedProv, inGet, servedMode, servedCur, servedApi, apiOwner, apiSrc,
         snapAtRead, overlayApiProv>>

Init ==
  /\ buf = "B1"
  /\ snap = "none"
  /\ snapProv = "absent"
  /\ servedProv = "absent"
  /\ inGet = "none"
  /\ servedMode = "none"
  /\ servedCur = "none"
  /\ servedApi = "none"
  /\ apiOwner = "none"
  /\ apiSrc = "none"
  /\ snapAtRead = "none"
  /\ overlayApiProv = "absent"

\* B1 and B2 are complete buffer snapshots (mode, profile name, overlay); B0 is
\* the empty buffer. The overlay owner is the buffer that holds it.

HasOverlay(b) == b \in OwnedBufs
ModeOf(b) == IF b = "B1" THEN "m1" ELSE "m2"
CurOf(b) == IF b = "B1" THEN "p1" ELSE "p2"

\* Another view rewrites the buffer; this may land mid-read.
RewriteBuffer(b) ==
  /\ b \in Bufs
  /\ buf' = b
  /\ UNCHANGED <<snap, snapProv, servedProv, inGet, servedMode, servedCur, servedApi, apiOwner, apiSrc,
                snapAtRead, overlayApiProv>>

\* The overlay carries apiProvider or not (the fallback dimension).
SetOverlayApiProv(p) ==
  /\ p \in {"absent", "present"}
  /\ overlayApiProv' = p
  /\ UNCHANGED <<buf, snap, snapProv, servedProv, inGet, servedMode, servedCur, servedApi, apiOwner,
                apiSrc, snapAtRead>>

\* Entry: the buffer is copied once (viewBufferSnapshot). The generic fields merge
\* from this snapshot at entry; the overlay round reads the buffer snapshot.

EnterGet ==
  /\ inGet = "none"
  /\ snap' = buf
  /\ snapProv' = overlayApiProv
  /\ inGet' = "reading"
  /\ UNCHANGED <<buf, servedProv, servedMode, servedCur, servedApi, apiOwner, apiSrc,
                snapAtRead, overlayApiProv>>

\* Finish: serve the merged values. MidReadBufferRewrite re-reads the live buffer
\* for the overlay after the awaits, which can split the served pair.
\* LiveOverlayPresence reads the live overlayApiProv instead of snapProv.

FinishGet ==
  /\ inGet = "reading"
  /\ LET src == IF Mode = "MidReadBufferRewrite" THEN buf ELSE snap
         prov == IF Mode = "LiveOverlayPresence" THEN overlayApiProv ELSE snapProv
     IN /\ servedMode' =
          IF Mode = "SharedWinsOverBuffer" THEN Shared
          ELSE IF snap \in OwnedBufs THEN ModeOf(snap)
          ELSE IF Mode = "UnsetFieldHidesDefault" THEN "masked" ELSE Shared
        /\ servedCur' =
          IF Mode = "SharedWinsOverBuffer" THEN Shared
          ELSE IF snap \in OwnedBufs THEN CurOf(snap)
          ELSE IF Mode = "UnsetFieldHidesDefault" THEN "masked" ELSE Shared
        /\ servedApi' =
          IF HasOverlay(src)
          THEN IF Mode = "ApiConfigSpreadOverlayOnShared" THEN "leaked"
               ELSE IF prov = "present" THEN "inplace"
                    ELSE "inplace-fb"
          ELSE "shared-settings"
        /\ apiOwner' = IF HasOverlay(src) THEN src ELSE "none"
        /\ apiSrc' = src
        /\ snapAtRead' = snap
        /\ servedProv' = snapProv
        /\ inGet' = "none"
        /\ UNCHANGED <<buf, snap, snapProv, overlayApiProv>>

Next ==
  (\E b \in Bufs : RewriteBuffer(b))
  \/ (\E p \in {"absent", "present"} : SetOverlayApiProv(p))
  \/ EnterGet \/ FinishGet

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ buf \in Bufs
  /\ snap \in Bufs \cup {"none"}
  /\ snapProv \in {"absent", "present"}
  /\ servedProv \in {"absent", "present"}
  /\ inGet \in {"none", "reading"}
  /\ servedMode \in {"none", "s1", "m1", "m2", "masked"}
  /\ servedCur \in {"none", "s1", "p1", "p2", "masked"}
  /\ servedApi \in {"none", "shared-settings", "inplace", "inplace-fb", "leaked"}
  /\ apiOwner \in OwnedBufs \cup {"none"}
  /\ apiSrc \in Bufs \cup {"none"}
  /\ snapAtRead \in Bufs \cup {"none"}
  /\ overlayApiProv \in {"absent", "present"}

\* F1: the served mode and profile name are the buffer value when the buffer holds them, the shared value
\*   when unset; the served apiConfiguration is the overlay in place when the read source holds it, else shared settings.

ViewStateReadsOwnMerge ==
  /\ (servedMode = "none"
      \/ servedMode = IF snapAtRead \in OwnedBufs THEN ModeOf(snapAtRead) ELSE Shared)
  /\ (servedCur = "none"
      \/ servedCur = IF snapAtRead \in OwnedBufs THEN CurOf(snapAtRead) ELSE Shared)
  /\ (servedApi = "none"
      \/ IF HasOverlay(apiSrc) THEN servedApi \in {"inplace", "inplace-fb"}
         ELSE servedApi = "shared-settings")

\* F2: the served overlay comes from the entry snapshot, so a mid-read rewrite
\* cannot pair this snapshot profile name with another view settings.

SnapOwner == IF snapAtRead \in OwnedBufs THEN snapAtRead ELSE "none"

SnapshotNeverSplits == apiOwner = SnapOwner

\* F3 (ratchet, PR #2968 threads 4905723444 and 5015432603): the served overlay
\*   result matches the presence captured at read entry.

ServedApiMatchesEntryPresence ==
  servedApi = "none"
  \/ (~HasOverlay(apiSrc) /\ servedApi = "shared-settings")
  \/ (HasOverlay(apiSrc) /\ servedProv = "present" /\ servedApi = "inplace")
  \/ (HasOverlay(apiSrc) /\ servedProv = "absent" /\ servedApi = "inplace-fb")

====
