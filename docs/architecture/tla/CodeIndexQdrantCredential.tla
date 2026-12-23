---- MODULE CodeIndexQdrantCredential ----
\* Sources: CodeIndexPopover secret status and save, webviewMessageHandler save,
\* and DirectoryScanner.scanDirectory's abort signal.
\* Sinks: secret storage, CodeIndexManager reload, and CacheManager hash writes.
\* Failure: a normal save removes a saved mismatched or legacy key.
\* Failure: a key reaches a client for another Qdrant URL.
\* Failure: reload keeps a blocked scan, starts a disabled workspace, loses an
\* active watcher, fails to abort the old scan, or lets an old batch write a hash.
\* Invariants: NormalSaveKeepsKey, RunningClientPaired, BlockedIndexerStops,
\* ActiveIndexerResumes, OldScanAborted, DisabledWorkspaceStaysStopped,
\* and NoLateHash.
\* Expect before the first spec: old status hides a mismatched key; old reload leaves a blocked scan.
\* Result before review: first base passed 195 states, and three sabotage configs failed.
\* Review ratchet: Claude PR 3051 session 02c91f4c found missing restart and old-scan abort.
\* Added ActiveIndexerResumes and OldScanAborted: 0 covered, 2 added, 6 gaps.
\* Gaps: locale text, initial status, UI save test, legacy test, manager fan-out
\* test, and old cache reuse. The first five have real-code or translation checks.
\* Old cache reuse predates this PR and needs a separate cache-ownership design.
\* Second review ratchet: added DisabledWorkspaceStaysStopped and NoLateHash.
\* The model uses one pending batch; the code caps the queue at 20. Two batches
\* are not needed to show the late-hash failure.
\* Cost after second review: one model, seven sabotage configs, 890 base states.
\* Result: base passes; all seven variants fail. No new model bug found.
\* Replay: delayed embedding test failed before the guard (late upsert). It and
\* the in-flight upsert test pass after the guard; manager tests pass too.
\* Replay: 561 host and 22 webview focused tests pass. The model does not
\* check translation text or UI placement. Host tests cover manager fan-out.
\* Scope: one representative manager. Host tests cover two-manager fan-out.
\* Parse validity and Qdrant HTTP results are oracles. No JSON parser is modeled.
EXTENDS Naturals, TLC

CONSTANTS KeepSavedKey, StopBlockedIndexer, PairClient, RestartActive,
          AbortOldScan, RespectWorkspace, GuardLateBatch
ASSUME KeepSavedKey \in BOOLEAN /\ StopBlockedIndexer \in BOOLEAN /\ PairClient \in BOOLEAN
       /\ RestartActive \in BOOLEAN /\ AbortOldScan \in BOOLEAN
       /\ RespectWorkspace \in BOOLEAN /\ GuardLateBatch \in BOOLEAN

VARIABLES saved, url, field, running, loaded, original, explicitClear,
          clientUrl, clientKeyUrl, resumeExpected, saveComplete, oldScanAborted,
          workspaceEnabled, batchPending, hashAfterAbort
vars == <<saved, url, field, running, loaded, original, explicitClear,
          clientUrl, clientKeyUrl, resumeExpected, saveComplete, oldScanAborted,
          workspaceEnabled, batchPending, hashAfterAbort>>

KeyFor(destination) ==
    (saved = "boundA" /\ destination = "A") \/
    (saved = "boundB" /\ destination = "B")
Blocked == saved # "none" /\ ~KeyFor(url)

Init ==
    /\ saved \in {"none", "legacy", "boundA", "boundB"}
    /\ url = "A"
    /\ field = "unknown"
    /\ running \in IF saved \in {"none", "boundA"} THEN BOOLEAN ELSE {FALSE}
    /\ loaded = FALSE
    /\ original = saved
    /\ explicitClear = FALSE
    /\ clientUrl = "A"
    /\ clientKeyUrl = "A"
    /\ resumeExpected = FALSE
    /\ saveComplete = FALSE
    /\ oldScanAborted = FALSE
    /\ workspaceEnabled \in BOOLEAN
    /\ batchPending \in BOOLEAN
    /\ hashAfterAbort = FALSE

ShowStatus ==
    /\ field = "unknown"
    /\ field' = IF saved = "none" THEN "empty"
                 ELSE IF KeyFor(url) \/ KeepSavedKey THEN "masked" ELSE "empty"
    /\ UNCHANGED <<saved, url, running, loaded, original, explicitClear,
                   clientUrl, clientKeyUrl, resumeExpected, saveComplete, oldScanAborted,
                   workspaceEnabled, batchPending, hashAfterAbort>>

ChangeUrl ==
    /\ url = "A"
    /\ url' = "B"
    /\ loaded' = FALSE
    /\ saveComplete' = FALSE
    /\ UNCHANGED <<saved, field, running, original, explicitClear,
                   clientUrl, clientKeyUrl, resumeExpected, oldScanAborted,
                   workspaceEnabled, batchPending, hashAfterAbort>>

NormalSave ==
    /\ field \in {"masked", "empty"}
    /\ saved' = IF field = "masked" THEN saved ELSE "none"
    /\ loaded' = FALSE
    /\ saveComplete' = TRUE
    /\ resumeExpected' = running
    /\ oldScanAborted' = FALSE
    /\ UNCHANGED <<url, field, running, original, explicitClear, clientUrl, clientKeyUrl,
                   workspaceEnabled, batchPending, hashAfterAbort>>

ReplaceKey ==
    /\ field \in {"masked", "empty"}
    /\ saved' = IF url = "A" THEN "boundA" ELSE "boundB"
    /\ field' = "masked"
    /\ loaded' = FALSE
    /\ saveComplete' = TRUE
    /\ resumeExpected' = running
    /\ oldScanAborted' = FALSE
    /\ UNCHANGED <<url, running, original, explicitClear, clientUrl, clientKeyUrl,
                   workspaceEnabled, batchPending, hashAfterAbort>>

ClearKey ==
    /\ field \in {"masked", "empty"}
    /\ saved' = "none"
    /\ field' = "empty"
    /\ loaded' = FALSE
    /\ explicitClear' = TRUE
    /\ saveComplete' = TRUE
    /\ resumeExpected' = running
    /\ oldScanAborted' = FALSE
    /\ UNCHANGED <<url, running, original, clientUrl, clientKeyUrl,
                   workspaceEnabled, batchPending, hashAfterAbort>>

Reload ==
    /\ ~loaded
    /\ loaded' = TRUE
    /\ running' = IF saveComplete /\ ~workspaceEnabled /\ RespectWorkspace THEN FALSE
                   ELSE IF Blocked THEN IF StopBlockedIndexer THEN FALSE ELSE running
                   ELSE IF saveComplete THEN IF RestartActive THEN resumeExpected ELSE FALSE
                   ELSE running
    /\ clientUrl' = IF saveComplete /\ ~Blocked THEN url ELSE clientUrl
    /\ clientKeyUrl' = IF saveComplete /\ ~Blocked /\ PairClient THEN url ELSE clientKeyUrl
    /\ oldScanAborted' = IF saveComplete /\ resumeExpected THEN AbortOldScan ELSE oldScanAborted
    /\ UNCHANGED <<saved, url, field, original, explicitClear, resumeExpected,
                   saveComplete, workspaceEnabled, batchPending, hashAfterAbort>>

CompleteOldBatch ==
    /\ batchPending
    /\ batchPending' = FALSE
    /\ hashAfterAbort' = (hashAfterAbort \/ (oldScanAborted /\ ~GuardLateBatch))
    /\ UNCHANGED <<saved, url, field, running, loaded, original, explicitClear,
                   clientUrl, clientKeyUrl, resumeExpected, saveComplete,
                   oldScanAborted, workspaceEnabled>>

Next == ShowStatus \/ ChangeUrl \/ NormalSave \/ ReplaceKey \/ ClearKey \/ Reload \/ CompleteOldBatch
Spec == Init /\ [][Next]_vars

NormalSaveKeepsKey ==
    (original # "none" /\ ~explicitClear) => saved # "none"
RunningClientPaired == running => clientUrl = clientKeyUrl
BlockedIndexerStops == (loaded /\ Blocked) => ~running
ActiveIndexerResumes ==
    (loaded /\ saveComplete /\ resumeExpected /\ ~Blocked /\ workspaceEnabled) => running
OldScanAborted ==
    (loaded /\ saveComplete /\ resumeExpected) => oldScanAborted
DisabledWorkspaceStaysStopped ==
    (loaded /\ saveComplete /\ ~workspaceEnabled) => ~running
NoLateHash == ~hashAfterAbort

====
