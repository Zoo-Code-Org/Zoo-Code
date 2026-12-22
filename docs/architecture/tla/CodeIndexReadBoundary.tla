---- MODULE CodeIndexReadBoundary ----
\* Source: readIndexableFile checks the workspace path, open handle, and file type.
\* Sink: DirectoryScanner may index bytes or remove an old hash and vector point.
\* Failure: a valid Windows file is skipped, unsafe bytes are indexed, or a rejected old entry remains.
\* Invariants: AuthorizedRead, WindowsReadAvailable, and RejectedOldEntryRemoved.
\* Oracle inputs: platform, file types, identity fields, stable path, and old hash.
\* Expected: base passes; each fault config fails its targeted invariant.
\* Review #3043: one Blocking and two Medium findings modeled; ancestor swaps are a gap.
\* Cost: six TLC runs; base explored 384 distinct states in under two seconds.
\* Result: base passed; five fault configs failed their target invariants.
\* Replay: a Windows device mismatch failed the baseline reader test; the fixed test passes.
\* Limits: ancestor swaps and real filesystem races are outside this model.
\* Review ratchet: 3 covered, 0 added, 3 gaps (ancestor swaps, path spelling, unexpected read errors).
\* The path spelling and unexpected-error gaps have real-code regression tests.

EXTENDS TLC

CONSTANTS CompareWindowsDev, CheckIno, CheckOpenedRegular, CheckSecondPath, CleanupRejected
VARIABLES phase, windows, expectedFile, openedFile, sameDev, sameIno, pathStable, oldHash, read, deleted

vars == <<phase, windows, expectedFile, openedFile, sameDev, sameIno, pathStable, oldHash, read, deleted>>

Init ==
    /\ phase = "check"
    /\ windows \in BOOLEAN
    /\ expectedFile \in BOOLEAN
    /\ openedFile \in BOOLEAN
    /\ sameDev \in BOOLEAN
    /\ sameIno \in BOOLEAN
    /\ pathStable \in BOOLEAN
    /\ oldHash \in BOOLEAN
    /\ read = FALSE
    /\ deleted = FALSE

CanRead == expectedFile
           /\ (~CheckOpenedRegular \/ openedFile)
           /\ (~CheckIno \/ sameIno)
           /\ (~CheckSecondPath \/ pathStable)
           /\ (sameDev \/ (windows /\ ~CompareWindowsDev))

Check ==
    /\ phase = "check"
    /\ phase' = "cleanup"
    /\ read' = CanRead
    /\ UNCHANGED <<windows, expectedFile, openedFile, sameDev, sameIno, pathStable, oldHash, deleted>>

Clean ==
    /\ phase = "cleanup"
    /\ phase' = "done"
    /\ deleted' = (oldHash /\ ~read /\ CleanupRejected)
    /\ UNCHANGED <<windows, expectedFile, openedFile, sameDev, sameIno, pathStable, oldHash, read>>

Next == Check \/ Clean
Spec == Init /\ [][Next]_vars

IdealRead == expectedFile /\ openedFile /\ sameIno /\ pathStable /\ (windows \/ sameDev)
AuthorizedRead == phase = "check" \/ ~read \/ IdealRead
WindowsReadAvailable == phase = "check" \/ ~IdealRead \/ read
RejectedOldEntryRemoved == phase # "done" \/ ~oldHash \/ read \/ deleted

====
