---- MODULE CodeIndexQdrantCredential ----
\* Source: CodeIndexPopover secret status and save; webviewMessageHandler save.
\* Sink: secret storage and CodeIndexManager service reload.
\* Failure: a normal save removes a saved mismatched or legacy key.
\* Failure: a key reaches a client for another Qdrant URL.
\* Failure: reload keeps a blocked scan, loses an active watcher, or fails to abort the old scan.
\* Invariants: NormalSaveKeepsKey, RunningClientPaired, BlockedIndexerStops,
\* ActiveIndexerResumes, and OldScanAborted.
\* Expect before the first spec: old status hides a mismatched key; old reload leaves a blocked scan.
\* Result before review: first base passed 195 states, and three sabotage configs failed.
\* Review ratchet: Claude PR 3051 session 02c91f4c found missing restart and old-scan abort.
\* Added ActiveIndexerResumes and OldScanAborted: 0 covered, 2 added, 6 gaps.
\* Gaps: locale text, initial status, UI save test, legacy test, manager fan-out
\* test, and old cache reuse. The first five have real-code or translation checks.
\* Old cache reuse predates this PR and needs a separate cache-ownership design.
\* Cost: one model, five sabotage configs, 226 base states, and focused tests.
\* Result: base passes; all five sabotage configs fail. No new model bug found.
\* Replay: 561 host and 22 webview focused tests pass. The model does not
\* check translation text or UI placement. Host tests cover manager fan-out.
\* Scope: one representative manager. Host tests cover two-manager fan-out.
\* Parse validity and Qdrant HTTP results are oracles. No JSON parser is modeled.
EXTENDS Naturals, TLC

CONSTANTS KeepSavedKey, StopBlockedIndexer, PairClient, RestartActive, AbortOldScan
ASSUME KeepSavedKey \in BOOLEAN /\ StopBlockedIndexer \in BOOLEAN /\ PairClient \in BOOLEAN
       /\ RestartActive \in BOOLEAN /\ AbortOldScan \in BOOLEAN

VARIABLES saved, url, field, running, loaded, original, explicitClear,
          clientUrl, clientKeyUrl, resumeExpected, saveComplete, oldScanAborted
vars == <<saved, url, field, running, loaded, original, explicitClear,
          clientUrl, clientKeyUrl, resumeExpected, saveComplete, oldScanAborted>>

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

ShowStatus ==
    /\ field = "unknown"
    /\ field' = IF saved = "none" THEN "empty"
                 ELSE IF KeyFor(url) \/ KeepSavedKey THEN "masked" ELSE "empty"
    /\ UNCHANGED <<saved, url, running, loaded, original, explicitClear,
                   clientUrl, clientKeyUrl, resumeExpected, saveComplete, oldScanAborted>>

ChangeUrl ==
    /\ url = "A"
    /\ url' = "B"
    /\ loaded' = FALSE
    /\ saveComplete' = FALSE
    /\ UNCHANGED <<saved, field, running, original, explicitClear,
                   clientUrl, clientKeyUrl, resumeExpected, oldScanAborted>>

NormalSave ==
    /\ field \in {"masked", "empty"}
    /\ saved' = IF field = "masked" THEN saved ELSE "none"
    /\ loaded' = FALSE
    /\ saveComplete' = TRUE
    /\ resumeExpected' = running
    /\ oldScanAborted' = FALSE
    /\ UNCHANGED <<url, field, running, original, explicitClear, clientUrl, clientKeyUrl>>

ReplaceKey ==
    /\ field \in {"masked", "empty"}
    /\ saved' = IF url = "A" THEN "boundA" ELSE "boundB"
    /\ field' = "masked"
    /\ loaded' = FALSE
    /\ saveComplete' = TRUE
    /\ resumeExpected' = running
    /\ oldScanAborted' = FALSE
    /\ UNCHANGED <<url, running, original, explicitClear, clientUrl, clientKeyUrl>>

ClearKey ==
    /\ field \in {"masked", "empty"}
    /\ saved' = "none"
    /\ field' = "empty"
    /\ loaded' = FALSE
    /\ explicitClear' = TRUE
    /\ saveComplete' = TRUE
    /\ resumeExpected' = running
    /\ oldScanAborted' = FALSE
    /\ UNCHANGED <<url, running, original, clientUrl, clientKeyUrl>>

Reload ==
    /\ ~loaded
    /\ loaded' = TRUE
    /\ running' = IF Blocked THEN IF StopBlockedIndexer THEN FALSE ELSE running
                   ELSE IF saveComplete THEN IF RestartActive THEN resumeExpected ELSE FALSE
                   ELSE running
    /\ clientUrl' = IF saveComplete /\ ~Blocked THEN url ELSE clientUrl
    /\ clientKeyUrl' = IF saveComplete /\ ~Blocked /\ PairClient THEN url ELSE clientKeyUrl
    /\ oldScanAborted' = IF saveComplete /\ resumeExpected THEN AbortOldScan ELSE oldScanAborted
    /\ UNCHANGED <<saved, url, field, original, explicitClear, resumeExpected, saveComplete>>

Next == ShowStatus \/ ChangeUrl \/ NormalSave \/ ReplaceKey \/ ClearKey \/ Reload
Spec == Init /\ [][Next]_vars

NormalSaveKeepsKey ==
    (original # "none" /\ ~explicitClear) => saved # "none"
RunningClientPaired == running => clientUrl = clientKeyUrl
BlockedIndexerStops == (loaded /\ Blocked) => ~running
ActiveIndexerResumes ==
    (loaded /\ saveComplete /\ resumeExpected /\ ~Blocked) => running
OldScanAborted ==
    (loaded /\ saveComplete /\ resumeExpected) => oldScanAborted

====
