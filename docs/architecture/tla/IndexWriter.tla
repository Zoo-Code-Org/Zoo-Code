\* Models FileWatcher.writeBatch and DirectoryScanner.scanWithWriteAccess.
\* Expect a replacement writer to wait for an aborted writer's final call.
\* Expect two written segments before the cache can publish a valid hash.
\* TLC found six states. Both fault configs violated their invariants.
\* Preparation time not measured. Each TLC run took under two seconds.
\* PR #2753: covered 0, added 2 (writer ownership and commit), gap 0.
---- MODULE IndexWriter ----
EXTENDS Naturals

CONSTANT ReleaseOnStop, PublishPartial
VARIABLES owner, activeCall, stopped, points, hash
vars == <<owner, activeCall, stopped, points, hash>>

Init ==
    /\ owner = "old"
    /\ activeCall = TRUE
    /\ stopped = FALSE
    /\ points = 0
    /\ hash = "incomplete"

Stop ==
    /\ owner = "old"
    /\ activeCall
    /\ ~stopped
    /\ stopped' = TRUE
    /\ owner' = IF ReleaseOnStop THEN "none" ELSE owner
    /\ UNCHANGED <<activeCall, points, hash>>

FinishOldCall ==
    /\ activeCall
    /\ stopped
    /\ activeCall' = FALSE
    /\ owner' = "none"
    /\ points' = 1
    /\ UNCHANGED <<stopped, hash>>

StartReplacement ==
    /\ owner = "none"
    /\ owner' = "replacement"
    /\ points' = 0
    /\ UNCHANGED <<activeCall, stopped, hash>>

WriteSegment ==
    /\ owner = "replacement"
    /\ points < 2
    /\ points' = points + 1
    /\ hash' = IF points' = 2 \/ PublishPartial THEN "valid" ELSE hash
    /\ UNCHANGED <<owner, activeCall, stopped>>

Next == Stop \/ FinishOldCall \/ StartReplacement \/ WriteSegment
Spec == Init /\ [][Next]_vars

OneWriter == owner = "replacement" => ~activeCall
HashNeedsAllSegments == hash = "valid" => points = 2
====
