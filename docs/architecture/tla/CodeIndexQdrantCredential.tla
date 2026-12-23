---- MODULE CodeIndexQdrantCredential ----
\* Source: CodeIndexPopover status, URL edit, and save messages.
\* Sink: webviewMessageHandler secret writes and CodeIndexManager reload.
\* Failure: a normal save removes a mismatched or legacy key.
\* Failure: a stale key reaches a new Qdrant URL or indexing keeps running.
\* Invariants: NormalSaveKeepsKey, KeyMatchesDestination, BlockedIndexerStops,
\* and DestinationStopsBeforeWrite.
\* Expect: the old status hides a mismatched key and breaks NormalSaveKeepsKey.
\* Expect: the old manager reload breaks BlockedIndexerStops.
\* Cost: one model, three sabotage configs, 195 base states, and focused replay.
\* Findings: base passes; all three sabotage configs fail; no new model bug found.
\* Replay: normal save and manager reload pass focused host tests.
\* Scope: one representative manager; same-process fan-out is tested in code.
\* Review ratchet: pending exact-head review.
EXTENDS Naturals, TLC

CONSTANTS KeepSavedKey, StopBlockedIndexer, StopBeforeSave
ASSUME KeepSavedKey \in BOOLEAN /\ StopBlockedIndexer \in BOOLEAN /\ StopBeforeSave \in BOOLEAN

VARIABLES saved, url, field, running, loaded, original, explicitClear, activeUrl, saveComplete
vars == <<saved, url, field, running, loaded, original, explicitClear, activeUrl, saveComplete>>

KeyFor(destination) ==
    IF saved = "boundA" /\ destination = "A" THEN TRUE
    ELSE IF saved = "boundB" /\ destination = "B" THEN TRUE
    ELSE FALSE

Init ==
    /\ saved \in {"none", "legacy", "boundA", "boundB"}
    /\ url = "A"
    /\ field = "unknown"
    /\ running \in BOOLEAN
    /\ loaded = FALSE
    /\ original = saved
    /\ explicitClear = FALSE
    /\ activeUrl = "A"
    /\ saveComplete = FALSE

ShowStatus ==
    /\ field = "unknown"
    /\ field' = IF saved = "none" THEN "empty"
                 ELSE IF KeyFor(url) \/ KeepSavedKey THEN "masked" ELSE "empty"
    /\ UNCHANGED <<saved, url, running, loaded, original, explicitClear, activeUrl, saveComplete>>

ChangeUrl ==
    /\ url = "A"
    /\ url' = "B"
    /\ loaded' = FALSE
    /\ saveComplete' = FALSE
    /\ UNCHANGED <<saved, field, running, original, explicitClear, activeUrl>>

NormalSave ==
    /\ field \in {"masked", "empty"}
    /\ saved' = IF field = "masked" THEN saved ELSE "none"
    /\ loaded' = FALSE
    /\ running' = IF url # activeUrl /\ StopBeforeSave THEN FALSE ELSE running
    /\ saveComplete' = TRUE
    /\ UNCHANGED <<url, field, original, explicitClear, activeUrl>>

ReplaceKey ==
    /\ field \in {"masked", "empty"}
    /\ saved' = IF url = "A" THEN "boundA" ELSE "boundB"
    /\ field' = "masked"
    /\ loaded' = FALSE
    /\ running' = IF url # activeUrl /\ StopBeforeSave THEN FALSE ELSE running
    /\ saveComplete' = TRUE
    /\ UNCHANGED <<url, original, explicitClear, activeUrl>>

ClearKey ==
    /\ field \in {"masked", "empty"}
    /\ saved' = "none"
    /\ field' = "empty"
    /\ loaded' = FALSE
    /\ explicitClear' = TRUE
    /\ running' = IF url # activeUrl /\ StopBeforeSave THEN FALSE ELSE running
    /\ saveComplete' = TRUE
    /\ UNCHANGED <<url, original, activeUrl>>

Reload ==
    /\ ~loaded
    /\ loaded' = TRUE
    /\ running' = IF saved # "none" /\ ~KeyFor(url) /\ StopBlockedIndexer
                   THEN FALSE ELSE running
    /\ UNCHANGED <<saved, url, field, original, explicitClear, activeUrl, saveComplete>>

Next == ShowStatus \/ ChangeUrl \/ NormalSave \/ ReplaceKey \/ ClearKey \/ Reload
Spec == Init /\ [][Next]_vars

NormalSaveKeepsKey ==
    (original # "none" /\ ~explicitClear) => saved # "none"
KeyMatchesDestination ==
    ~(saved = "boundA" /\ url = "B" /\ KeyFor(url)) /\
    ~(saved = "boundB" /\ url = "A" /\ KeyFor(url))
BlockedIndexerStops ==
    (loaded /\ saved # "none" /\ ~KeyFor(url)) => ~running
DestinationStopsBeforeWrite ==
    (saveComplete /\ url # activeUrl) => ~running

====
