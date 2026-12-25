---- MODULE ApprovedWriteSnapshot ----
\* Source: WriteToFileTool.execute creates the approval preview from the file or editor document.
\* Sink: DiffViewProvider.open, update and saveDirectly change the destination after approval.
\* Failure: a partial call or denial writes, a stale preview overwrites edits, or direct save writes past a dirty buffer.
\* Invariants: NoEarlyWrite, NoStaleWrite and NoDirtyDirectWrite. The source version is an oracle.
\* Expectation before the run: each fault config violates its named invariant; the safe config passes.
\* Result: safe config passes (32 states); four fault configs violate their named invariants.
\* Cost: five TLC runs under five seconds each; parametrized snapshot cases in writeToFileTool.spec.ts under two seconds.
\* Review ratchet: 1 covered (stale approval), 1 added (#3019 comment 5052208109 discard), 1 gap (no atomic sink check).
\* Gap: VS Code does not supply an atomic compare-and-swap across a text document and disk.

EXTENDS Naturals

CONSTANTS GuardSnapshot, BlockDirtyDirect, AllowEarlyWrite, IgnoreCleanChanges

VARIABLES phase, mode, version, approvedVersion, approved, dirty, wroteAt, wroteDirty
vars == <<phase, mode, version, approvedVersion, approved, dirty, wroteAt, wroteDirty>>

Init == /\ phase = "idle"
        /\ mode \in {"editor", "direct"}
        /\ version = 0
        /\ approvedVersion = 2
        /\ approved = FALSE
        /\ dirty \in BOOLEAN
        /\ wroteAt = 2
        /\ wroteDirty = FALSE

Preview == /\ phase = "idle"
           /\ phase' = "preview"
           /\ approvedVersion' = version
           /\ UNCHANGED <<mode, version, approved, dirty, wroteAt, wroteDirty>>

Approve == /\ phase = "preview"
           /\ phase' = "approved"
           /\ approved' = TRUE
           /\ UNCHANGED <<mode, version, approvedVersion, dirty, wroteAt, wroteDirty>>

Deny == /\ phase = "preview"
        /\ phase' = "refused"
        /\ UNCHANGED <<mode, version, approvedVersion, approved, dirty, wroteAt, wroteDirty>>

Change == /\ phase \in {"preview", "approved"}
          /\ version = 0
          /\ version' = 1
          /\ dirty' = TRUE
          /\ UNCHANGED <<phase, mode, approvedVersion, approved, wroteAt, wroteDirty>>

\* Discarding an unsaved preview restores the disk baseline, even if the disk bytes have not changed.
Discard == /\ phase \in {"preview", "approved"}
           /\ mode = "editor"
           /\ version = 0
           /\ dirty = TRUE
           /\ version' = 1
           /\ dirty' = FALSE
           /\ UNCHANGED <<phase, mode, approvedVersion, approved, wroteAt, wroteDirty>>

Commit == /\ phase = "approved"
          /\ IF (~GuardSnapshot \/ version = approvedVersion \/ (IgnoreCleanChanges /\ ~dirty))
                  /\ (~BlockDirtyDirect \/ mode # "direct" \/ ~dirty)
             THEN /\ phase' = "saved"
                  /\ wroteAt' = version
                  /\ wroteDirty' = dirty
             ELSE /\ phase' = "refused"
                  /\ UNCHANGED <<wroteAt, wroteDirty>>
          /\ UNCHANGED <<mode, version, approvedVersion, approved, dirty>>

EarlyWrite == /\ AllowEarlyWrite
              /\ phase = "preview"
              /\ phase' = "saved"
              /\ wroteAt' = version
              /\ wroteDirty' = dirty
              /\ UNCHANGED <<mode, version, approvedVersion, approved, dirty>>

Next == Preview \/ Approve \/ Deny \/ Change \/ Discard \/ Commit \/ EarlyWrite
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"idle", "preview", "approved", "saved", "refused"}
          /\ mode \in {"editor", "direct"}
          /\ version \in 0..1
          /\ approvedVersion \in 0..2
          /\ approved \in BOOLEAN
          /\ dirty \in BOOLEAN
          /\ wroteAt \in 0..2
          /\ wroteDirty \in BOOLEAN

NoEarlyWrite == phase = "saved" => approved
NoStaleWrite == phase = "saved" => wroteAt = approvedVersion
NoDirtyDirectWrite == phase = "saved" /\ mode = "direct" => ~wroteDirty

====
