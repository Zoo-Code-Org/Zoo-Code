---- MODULE ProviderHeaderSettings ----
\* Source: OpenAICompatible header handlers and SettingsView profile loads.
\* Sinks: SettingsView.handleSubmit and the ApiOptions model-list request.
\* Failure: a load reuses the previous profile's rows or leaves Save dirty.
\* Failure: Save loses an edit, or a cache write clears unfinished input.
\* Expect: the old marker accepts a loaded value that equals an earlier write.
\* Review ratchet, PR #2772 review summary: covered 0, added 8, gap 8.
\* Added #1, #4, #5, #6, #8, #10, #12 and #14.
\* Gaps #2, #3, #7, #9, #11, #13, #15, #16 concern the harness, branch or review text.
\* ProfileLoad models header replacement. ResetEditor also covers equal cached headers.
\* Invariants: LoadedHeadersSurvive, SaveKeepsLatestHeaders, EditsEnableSave,
\* ResetRefreshesModels, EditRefreshesModels, DraftStaysClean and DraftSafety.
\* Expect #2772 follow-up: a reset with equal headers can leave the model list empty.
\* Expect an unnamed row to stay local. Test this with a guard removal.
\* Follow-up ratchet: covered 3 (#1, #6, #7), added 3 (#3, #4, #8), gap 8.
\* Gaps #2, #9, #10, #11 concern the restart harness. #5 concerns the PR text.
\* Gaps #12, #13 and #14 concern test setup or spec comments. Host persistence is outside this model.
\* Result: the fixed model holds in 363 states. All nine variants fail.
\* The equal-header mode change reproduced the missing model request in the webview.
\* The unnamed-row and header-edit replays fail when their guard or dependency is removed.
\* The stale marker and first-write failures reproduced on the original branch.
\* The drafts and import replays also failed there. TLC found no additional failures.
\* Cost: the follow-up TLC gate took about five seconds. Model edits and checks took about five minutes.
\* Replays: webview-ui/src/components/settings/__tests__/SettingsView.headers.property.spec.tsx.

EXTENDS TLC
CONSTANT Variant
VARIABLES editor, cache, saved, loaded, latest, phase, profile, lastWritten, dirty, draft, refresh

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
        /\ refresh = FALSE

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
    /\ refresh' = TRUE
    /\ UNCHANGED saved

\* All variants except EarlySave write the cache at once. EarlySave waits for Timer.
Edit(v) ==
    /\ phase \in {"mounted", "loaded", "reset", "edited", "drafting"}
    /\ v # cache
    /\ editor' = v
    /\ latest' = v
    /\ cache' = IF Variant = "EarlySave" THEN cache ELSE v
    /\ phase' = "edited"
    /\ dirty' = IF Variant = "FirstWriteClean" /\ cache = "empty" THEN FALSE ELSE TRUE
    /\ lastWritten' = IF Variant = "StaleMarker" THEN v ELSE lastWritten
    /\ draft' = IF Variant = "LostDraft" THEN FALSE ELSE draft
    /\ refresh' = (Variant # "MissingEditRefresh")
    /\ UNCHANGED <<saved, loaded, profile>>

\* The removed 300 ms write: it pushed the editor rows into the cache late.
Timer ==
    /\ Variant \in {"EarlySave", "StaleEditor", "StaleMarker"}
    /\ cache' = editor
    /\ phase' = phase
    /\ UNCHANGED <<editor, saved, loaded, latest, profile, lastWritten, dirty, draft, refresh>>

\* Save reads the cache at once and posts it.
Save ==
    /\ phase \in {"edited", "drafting"}
    /\ dirty
    /\ saved' = cache
    /\ phase' = "saved"
    /\ UNCHANGED <<editor, cache, loaded, latest, profile, lastWritten, dirty, draft, refresh>>

\* The raw draft represents trailing spaces or an unfinished row.
Draft ==
    /\ draft' = TRUE
    /\ phase' = "drafting"
    /\ dirty' = (dirty \/ Variant = "DirtyDraft")
    /\ UNCHANGED <<editor, cache, saved, loaded, latest, profile, lastWritten, refresh>>

\* A mode change, import or discard can remount the editor with equal headers.
\* ApiOptions must schedule a request for the new editor even in that case (#2772, #8).
ResetEditor ==
    /\ draft' = (Variant = "SharedDraft" /\ draft)
    /\ editor' = cache
    /\ dirty' = FALSE
    /\ refresh' = (Variant # "MissingResetRefresh")
    /\ loaded' = cache
    /\ latest' = cache
    /\ phase' = "reset"
    /\ UNCHANGED <<cache, saved, profile, lastWritten>>

Next ==
    \/ \E id \in Profiles, p \in Values: ProfileLoad(id, p)
    \/ \E v \in Values: Edit(v)
    \/ Draft
    \/ ResetEditor
    \/ Timer
    \/ Save

Vars == <<editor, cache, saved, loaded, latest, phase, profile, lastWritten, dirty, draft, refresh>>
Spec == Init /\ [][Next]_Vars

RequestHeaders == IF Variant \in {"StaleMarker", "StaleEditor"} THEN editor ELSE cache

LoadedHeadersSurvive ==
    (phase \in {"loaded", "reset"}) => (cache = loaded /\ editor = loaded /\ RequestHeaders = loaded /\ ~dirty /\ ~draft)

SaveKeepsLatestHeaders ==
    (phase = "saved") => (saved = latest)

EditsEnableSave == (phase = "edited") => dirty

\* #2772 follow-up #3 and #4. A draft keeps the dirty flag. A header edit requests models.
DraftKeepsDirtyFlag == (phase' = "drafting") => dirty' = dirty
DraftStaysClean == [][DraftKeepsDirtyFlag]_Vars
EditRefreshesModels == (phase = "edited") => refresh
ResetRefreshesModels == (phase = "reset") => refresh

DraftSurvivesWrite == (phase = "drafting" /\ phase' = "edited") => draft'
DraftSafety == [][DraftSurvivesWrite]_Vars

====
