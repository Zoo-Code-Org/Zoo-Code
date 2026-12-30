---- MODULE ProviderHeaderSettings ----
\* Source: OpenAICompatible header handlers and SettingsView profile loads.
\* Sinks: SettingsView.handleSubmit and the ApiOptions model-list request.
\* Failure: a load reuses the previous profile's rows or leaves Save dirty.
\* Failure: Save loses an edit, or a cache write clears unfinished input.
\* Expect: the old marker accepts a loaded value that equals an earlier write.
\* Review ratchet, PR #2772 review summary: covered 0, added 8, gap 8.
\* Added #1, #4, #5, #6, #8, #10, #12 and #14.
\* Gaps #2, #3, #7, #9, #11, #13, #15, #16 concern the harness, branch or review text.
\* ProfileLoad also models cache replacement on import or discard.
\* Host persistence and restart are outside this model.
\* Result: the fixed model holds in 339 states. All six variants fail.
\* The stale marker and first-write failures reproduced on the original branch.
\* The drafts and import replays also failed there. No new model failures.
\* Cost: the full TLC run took about four seconds. Model edits and checks took about five minutes.
\* Replays: webview-ui/src/components/settings/__tests__/SettingsView.headers.property.spec.tsx.

EXTENDS TLC
CONSTANT Variant
VARIABLES editor, cache, saved, loaded, latest, phase, profile, lastWritten, dirty, draft

Values == {"a", "b", "empty"}
Profiles == {"A", "B"}
None == "none"

Init ==
    /\ \E mount \in Values:
        editor = mount
        /\ cache = mount
        /\ saved = None
        /\ loaded = None
        /\ latest = mount
        /\ phase = "mounted"
        /\ profile = "A"
        /\ lastWritten = None
        /\ dirty = FALSE
        /\ draft = FALSE

\* A load supplies normalized rows. A profile switch also remounts the editor.
ProfileLoad(id, p) ==
    /\ profile' = id
    /\ loaded' = p
    /\ latest' = p
    /\ cache' = p
    /\ editor' = IF Variant = "StaleEditor" \/ (Variant = "StaleMarker" /\ p = lastWritten)
                  THEN editor ELSE p
    /\ lastWritten' = IF Variant = "StaleMarker" \/ id = profile THEN lastWritten ELSE None
    /\ phase' = "loaded"
    /\ dirty' = FALSE
    /\ draft' = (Variant = "SharedDraft" /\ p = cache /\ draft)
    /\ UNCHANGED saved

\* A user edit. Immediate and StaleEditor write the cache at once. EarlySave waits
\* for Timer, as the unfixed 300 ms write did.
Edit(v) ==
    /\ phase \in {"mounted", "loaded", "edited", "drafting"}
    /\ v # cache
    /\ editor' = v
    /\ latest' = v
    /\ cache' = IF Variant = "EarlySave" THEN cache ELSE v
    /\ phase' = "edited"
    /\ dirty' = IF Variant = "FirstWriteClean" /\ cache = "empty" THEN FALSE ELSE TRUE
    /\ lastWritten' = IF Variant = "StaleMarker" THEN v ELSE lastWritten
    /\ draft' = IF Variant = "LostDraft" THEN FALSE ELSE draft
    /\ UNCHANGED <<saved, loaded, profile>>

\* The removed 300 ms write: it pushed the editor rows into the cache late.
Timer ==
    /\ Variant \in {"EarlySave", "StaleEditor", "StaleMarker"}
    /\ cache' = editor
    /\ phase' = phase
    /\ UNCHANGED <<editor, saved, loaded, latest, profile, lastWritten, dirty, draft>>

\* Save reads the cache at once and posts it.
Save ==
    /\ phase \in {"edited", "drafting"}
    /\ dirty
    /\ saved' = cache
    /\ phase' = "saved"
    /\ UNCHANGED <<editor, cache, loaded, latest, profile, lastWritten, dirty, draft>>

\* The raw draft represents trailing spaces or an unfinished row.
Draft ==
    /\ draft' = TRUE
    /\ phase' = "drafting"
    /\ UNCHANGED <<editor, cache, saved, loaded, latest, profile, lastWritten, dirty>>

Next ==
    \/ \E id \in Profiles, p \in Values: ProfileLoad(id, p)
    \/ \E v \in Values: Edit(v)
    \/ Draft
    \/ Timer
    \/ Save

Spec == Init /\ [][Next]_<<editor, cache, saved, loaded, latest, phase, profile, lastWritten, dirty, draft>>

RequestHeaders == IF Variant \in {"StaleMarker", "StaleEditor"} THEN editor ELSE cache

LoadedHeadersSurvive ==
    (phase = "loaded") => (cache = loaded /\ editor = loaded /\ RequestHeaders = loaded /\ ~dirty /\ ~draft)

SaveKeepsLatestHeaders ==
    (phase = "saved") => (saved = latest)

EditsEnableSave == (phase = "edited") => dirty

DraftSurvivesWrite == (phase = "drafting" /\ phase' = "edited") => draft'
DraftSafety == [][DraftSurvivesWrite]_<<editor, cache, saved, loaded, latest, phase, profile, lastWritten, dirty, draft>>

====
