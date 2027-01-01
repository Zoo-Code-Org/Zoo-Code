---- MODULE DiffViewTransaction ----
\* Models DiffViewProvider transaction ownership across open, saveChanges,
\* saveDirectly, restorePreviewTabs, reset, revertChanges, and pushToolWriteResult.
\*
\* Failure to prevent: a stale save finishes after reset and open, then mutates
\* commit state, path state, listeners, or preview snapshots of the newer edit.
\*
\* Invariants: NoStaleWriteCommit, NoStaleRelPath, NoStaleCleanup,
\* NoStalePreviewClear, ReportUsesSavedPath, and CommitPreserved.
\*
\* Before run: expect DiffViewTransaction.cfg to pass and each sabotage config
\* to fail its target invariant.
\* After run (TLC 2026.12.27.014309):
\* - DiffViewTransaction.cfg: PASS (75 states generated, 50 distinct, depth 10).
\* - DiffViewTransaction.NoWriteCommitGuard.cfg: FAIL NoStaleWriteCommit (22 generated, 21 distinct, depth 5).
\* - DiffViewTransaction.NoLateStateGuard.cfg: FAIL NoStaleRelPath (41 generated, 33 distinct, depth 6).
\* - DiffViewTransaction.NoCleanupGuard.cfg: FAIL NoStaleCleanup (34 generated, 28 distinct, depth 6).
\* - DiffViewTransaction.NoRestorePreviewGuard.cfg: FAIL NoStalePreviewClear (46 generated, 35 distinct, depth 7).
\* - DiffViewTransaction.NoSavedPath.cfg: FAIL ReportUsesSavedPath (37 generated, 29 distinct, depth 6).
\*
\* Review ratchet (PR #1931): covered 0, added 6, gap 0.
\* - PRRT_kwDOSK-bwM7JfuhK (stale saveDirectly sets writeCommitted): added.
\* - PRRT_kwDOSK-bwM7JggCN (stale saveDirectly overwrites relPath): added.
\* - PRRT_kwDOSK-bwM7JggCE (stale saveChanges runs post-save cleanup): added.
\* - PRRT_kwDOSK-bwM7JggCH (pushToolWriteResult reads shared relPath): added.
\* - PRRT_kwDOSK-bwM7JhFKK (stale restorePreviewTabs clears snapshot): added.
\* - PRRT_kwDOSK-bwM7JhFKF (missing transaction model): added.
\*
\* Command:
\*   java -cp C:\work\ZooCode\temp_scripts\tla2tools.jar tlc2.TLC -deadlock \
\*     -metadir C:\work\ZooCode\temp_scripts\tlc-meta-1931\<cfg> -config <cfg> DiffViewTransaction.tla

EXTENDS Naturals

CONSTANTS
	GuardWriteCommitted,
	GuardLateState,
	GuardPostSaveCleanup,
	GuardRestorePreview,
	CarrySavedPath

MaxGen == 3
Files == {"f1", "f2"}

VARIABLES
	gen,
	activeGen,
	relPath,
	editKind,
	isEditing,
	writeCommitted,
	listenersLive,
	previewSnap,
	aPhase,
	aKind,
	aPath,
	aSavedGen,
	aSnapRef,
	aCommitted,
	dirtyStaleCommit,
	dirtyStaleState,
	dirtyStaleCleanup,
	dirtyStalePreview,
	dirtyReportMismatch

vars == <<
	gen, activeGen, relPath, editKind, isEditing, writeCommitted,
	listenersLive, previewSnap, aPhase, aKind, aPath, aSavedGen,
	aSnapRef, aCommitted, dirtyStaleCommit, dirtyStaleState,
	dirtyStaleCleanup, dirtyStalePreview, dirtyReportMismatch
>>

TypeOK ==
	/\ gen \in 0..MaxGen
	/\ activeGen \in 0..MaxGen
	/\ relPath \in Files \cup {"none"}
	/\ editKind \in {"none", "create", "modify"}
	/\ isEditing \in BOOLEAN
	/\ writeCommitted \in BOOLEAN
	/\ listenersLive \in BOOLEAN
	/\ previewSnap \in 0..MaxGen
	/\ aPhase \in {"idle", "saving", "postSave", "restoring", "storing", "directWriting", "directStoring", "saved", "reported"}
	/\ aKind \in {"none", "changes", "direct"}
	/\ aPath \in Files \cup {"none"}
	/\ aSavedGen \in 0..MaxGen
	/\ aSnapRef \in 0..MaxGen
	/\ aCommitted \in BOOLEAN
	/\ dirtyStaleCommit \in BOOLEAN
	/\ dirtyStaleState \in BOOLEAN
	/\ dirtyStaleCleanup \in BOOLEAN
	/\ dirtyStalePreview \in BOOLEAN
	/\ dirtyReportMismatch \in BOOLEAN

Init ==
	/\ gen = 1
	/\ activeGen = 1
	/\ relPath = "f1"
	/\ editKind = "modify"
	/\ isEditing = TRUE
	/\ writeCommitted = FALSE
	/\ listenersLive = TRUE
	/\ previewSnap = 1
	/\ aPhase = "idle"
	/\ aKind = "none"
	/\ aPath = "none"
	/\ aSavedGen = 0
	/\ aSnapRef = 0
	/\ aCommitted = FALSE
	/\ dirtyStaleCommit = FALSE
	/\ dirtyStaleState = FALSE
	/\ dirtyStaleCleanup = FALSE
	/\ dirtyStalePreview = FALSE
	/\ dirtyReportMismatch = FALSE

StartSaveChanges ==
	/\ aPhase = "idle"
	/\ isEditing
	/\ aPhase' = "saving"
	/\ aKind' = "changes"
	/\ aPath' = relPath
	/\ aSavedGen' = gen
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, writeCommitted,
		listenersLive, previewSnap, aSnapRef, aCommitted, dirtyStaleCommit,
		dirtyStaleState, dirtyStaleCleanup, dirtyStalePreview, dirtyReportMismatch>>

StartSaveDirectly ==
	/\ aPhase = "idle"
	/\ aPhase' = "directWriting"
	/\ aKind' = "direct"
	/\ aPath' = "f1"
	/\ aSavedGen' = gen
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, writeCommitted,
		listenersLive, previewSnap, aSnapRef, aCommitted, dirtyStaleCommit,
		dirtyStaleState, dirtyStaleCleanup, dirtyStalePreview, dirtyReportMismatch>>

FinishDocumentSave ==
	/\ aPhase = "saving"
	/\ aPhase' = "postSave"
	/\ aCommitted' = TRUE
	/\ IF (~GuardWriteCommitted) \/ (aSavedGen = gen)
		THEN /\ writeCommitted' = TRUE
		     /\ dirtyStaleCommit' = (dirtyStaleCommit \/ (aSavedGen # gen /\ activeGen # 0))
		ELSE /\ UNCHANGED <<writeCommitted, dirtyStaleCommit>>
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, listenersLive,
		previewSnap, aKind, aPath, aSavedGen, aSnapRef, dirtyStaleState,
		dirtyStaleCleanup, dirtyStalePreview, dirtyReportMismatch>>

RunPostSaveCleanup ==
	/\ aPhase = "postSave"
	/\ IF (~GuardPostSaveCleanup) \/ (aSavedGen = gen)
		THEN /\ aPhase' = "restoring"
		     /\ listenersLive' = FALSE
		     /\ aSnapRef' = previewSnap
		     /\ dirtyStaleCleanup' = (dirtyStaleCleanup \/ (aSavedGen # gen /\ activeGen # 0))
		ELSE /\ aPhase' = "storing"
		     /\ UNCHANGED <<listenersLive, aSnapRef, dirtyStaleCleanup>>
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, writeCommitted,
		previewSnap, aKind, aPath, aSavedGen, aCommitted, dirtyStaleCommit,
		dirtyStaleState, dirtyStalePreview, dirtyReportMismatch>>

FinishRestorePreview ==
	/\ aPhase = "restoring"
	/\ aPhase' = "storing"
	/\ IF (~GuardRestorePreview) \/ (aSavedGen = gen /\ previewSnap = aSnapRef)
		THEN /\ previewSnap' = 0
		     /\ dirtyStalePreview' = (dirtyStalePreview \/ (previewSnap # 0 /\ (aSavedGen # gen \/ previewSnap # aSnapRef)))
		ELSE /\ UNCHANGED <<previewSnap, dirtyStalePreview>>
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, writeCommitted,
		listenersLive, aKind, aPath, aSavedGen, aSnapRef, aCommitted,
		dirtyStaleCommit, dirtyStaleState, dirtyStaleCleanup, dirtyReportMismatch>>

FinishDirectWrite ==
	/\ aPhase = "directWriting"
	/\ aPhase' = "directStoring"
	/\ aCommitted' = TRUE
	/\ IF (~GuardWriteCommitted) \/ (aSavedGen = gen)
		THEN /\ writeCommitted' = TRUE
		     /\ dirtyStaleCommit' = (dirtyStaleCommit \/ (aSavedGen # gen /\ activeGen # 0))
		ELSE /\ UNCHANGED <<writeCommitted, dirtyStaleCommit>>
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, listenersLive,
		previewSnap, aKind, aPath, aSavedGen, aSnapRef, dirtyStaleState,
		dirtyStaleCleanup, dirtyStalePreview, dirtyReportMismatch>>

StoreLateState ==
	/\ aPhase \in {"storing", "directStoring"}
	/\ aPhase' = "saved"
	/\ IF (~GuardLateState) \/ (aSavedGen = gen)
		THEN /\ relPath' = aPath
		     /\ dirtyStaleState' = (dirtyStaleState \/ (aSavedGen # gen /\ activeGen # 0))
		ELSE /\ UNCHANGED <<relPath, dirtyStaleState>>
	/\ UNCHANGED <<gen, activeGen, editKind, isEditing, writeCommitted,
		listenersLive, previewSnap, aKind, aPath, aSavedGen, aSnapRef,
		aCommitted, dirtyStaleCommit, dirtyStaleCleanup, dirtyStalePreview,
		dirtyReportMismatch>>

PushWriteResult ==
	/\ aPhase = "saved"
	/\ aPhase' = "reported"
	/\ LET reportedPath == IF CarrySavedPath THEN aPath ELSE relPath
	   IN dirtyReportMismatch' = (dirtyReportMismatch \/ reportedPath # aPath)
	/\ UNCHANGED <<gen, activeGen, relPath, editKind, isEditing, writeCommitted,
		listenersLive, previewSnap, aKind, aPath, aSavedGen, aSnapRef,
		aCommitted, dirtyStaleCommit, dirtyStaleState, dirtyStaleCleanup,
		dirtyStalePreview>>

Reset ==
	/\ gen < MaxGen
	/\ aPhase \in {"saving", "postSave", "restoring", "storing", "directWriting", "directStoring", "saved"}
	/\ activeGen # 0
	/\ gen' = gen + 1
	/\ activeGen' = 0
	/\ relPath' = "none"
	/\ editKind' = "none"
	/\ isEditing' = FALSE
	/\ writeCommitted' = FALSE
	/\ listenersLive' = FALSE
	/\ previewSnap' = 0
	/\ UNCHANGED <<aPhase, aKind, aPath, aSavedGen, aSnapRef, aCommitted,
		dirtyStaleCommit, dirtyStaleState, dirtyStaleCleanup, dirtyStalePreview,
		dirtyReportMismatch>>

OpenB ==
	/\ gen < MaxGen
	/\ activeGen = 0
	/\ gen' = gen + 1
	/\ activeGen' = gen + 1
	/\ relPath' = "f2"
	/\ editKind' = "create"
	/\ isEditing' = TRUE
	/\ writeCommitted' = FALSE
	/\ listenersLive' = TRUE
	/\ previewSnap' = gen + 1
	/\ UNCHANGED <<aPhase, aKind, aPath, aSavedGen, aSnapRef, aCommitted,
		dirtyStaleCommit, dirtyStaleState, dirtyStaleCleanup, dirtyStalePreview,
		dirtyReportMismatch>>

RevertB ==
	/\ activeGen > 1
	/\ isEditing
	/\ ~writeCommitted
	/\ activeGen' = 0
	/\ relPath' = "none"
	/\ editKind' = "none"
	/\ isEditing' = FALSE
	/\ listenersLive' = FALSE
	/\ previewSnap' = 0
	/\ UNCHANGED <<gen, writeCommitted, aPhase, aKind, aPath, aSavedGen, aSnapRef, aCommitted,
		dirtyStaleCommit, dirtyStaleState, dirtyStaleCleanup, dirtyStalePreview,
		dirtyReportMismatch>>

Next ==
	\/ StartSaveChanges
	\/ StartSaveDirectly
	\/ FinishDocumentSave
	\/ RunPostSaveCleanup
	\/ FinishRestorePreview
	\/ FinishDirectWrite
	\/ StoreLateState
	\/ PushWriteResult
	\/ Reset
	\/ OpenB
	\/ RevertB

Spec == Init /\ [][Next]_vars

NoStaleWriteCommit == ~dirtyStaleCommit
NoStaleRelPath == ~dirtyStaleState
NoStaleCleanup == ~dirtyStaleCleanup
NoStalePreviewClear == ~dirtyStalePreview
ReportUsesSavedPath == ~dirtyReportMismatch
CommitPreserved ==
	aCommitted <=> aPhase \in {"postSave", "restoring", "storing", "directStoring", "saved", "reported"}

====
