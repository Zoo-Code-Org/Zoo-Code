---- MODULE ViewStatePortability ----
\* Subsystem: host-owned view-state key portability guards (webview state). Owner PR: #2411 (units 1+2 of the #2226 split; supersedes #2226).
\*

\* Source, branch-only (NOT on main): vps2/2226-u2-msg-handler-api @ 4c639bca5d -- the webviewMessageHandler updateSettings write loop, the api.ts getConfiguration entry filter,
\*   the ContextProxy key list and the setValues filter, the importExport sanitize loop, the ContextProxy export omit schema, and the ProviderSettingsManager deleteConfig Object.hasOwn lookup.

\*
\* Sink: the globalState host-owned key (viewStates), the export file, the API caller read, and the served profile record.

\*
\* F1: a post, an API read, a setValues batch or an import carries a non-portable key past the host boundary, or a lookup resolves an unowned key via the prototype chain.

\*
\* Invariant (opposite of F1): NonPortableKeyNeverCrossesBoundary.

\*
\* EXPECTED: base cfg passes clean; UpdateSettingsContinues, SetValuesFilterBroken, ImportGuardBroken and GetConfigurationLeak violate

\*   NonPortableKeyNeverCrossesBoundary via the store or apiRead clause; HasOwnReplacedWithIn and GetProfileTruthiness via the profile-lookup clause. Null result: none beyond F1.
\*

\* Configs (carrier pattern, operator Mode default, MC module): ViewStatePortability.cfg (Mode=Fixed, must pass) plus one variant per control:
\*   .UpdateSettingsContinues, .SetValuesFilterBroken, .ImportGuardBroken, .HasOwnReplacedWithIn, .GetConfigurationLeak (the C8 correction control)
\*   and .GetProfileTruthiness (the getProfile truthiness gap control).

\* Ratchet: 0 covered, 2 added, 1 gap (getProfile still tests truthiness instead of Object.hasOwn); the body four negative controls are the covered set.

\*   Round 5 (2026-12-22): MC extraction (old thread) and the adjacency header fix are added; six cfgs re-run on the fix commit.

\*
\* Result: base cfg passed clean (32 distinct states); each of the 6 variants violated NonPortableKeyNeverCrossesBoundary (four via the store or apiRead clause,

\*   HasOwnReplacedWithIn and GetProfileTruthiness via the profile-lookup clause). Cost: 7 TLC runs (1 base + 6 variants), each under a minute, one worker.
\*

\* Adjacency: ViewStateDurability.tla is archived on fork branch archive/orphaned-tla-specs; family specs on PR 2959 (open).
EXTENDS Integers, FiniteSets

Mode == "Fixed"

Keys == {"viewStates", "mode", "currentApiConfigName"}
NonPortable == {"viewStates"}
OwnProfileNames == {"p1"}
ProtoNames == {"toString"}
LookupNames == OwnProfileNames \cup ProtoNames
Payloads == SUBSET(Keys)

VARIABLES store, apiRead, exported, lookupResolved

vars == <<store, apiRead, exported, lookupResolved>>

Init ==
  /\ store = {} /\ apiRead = {} /\ exported = {} /\ lookupResolved = {}

\* Path 1: the posted updateSettings write loop. Fixed skips the non-portable key,
\* logs it and writes nothing; UpdateSettingsContinues writes it.

UpdateSettings(post) ==
  /\ post \in Payloads
  /\ store' = store \cup
       (IF Mode = "UpdateSettingsContinues" THEN post ELSE post \ NonPortable)
  /\ UNCHANGED <<apiRead, exported, lookupResolved>>

\* Path 2: the setValues batch filter. Fixed filters with the predicate;
\* SetValuesFilterBroken drops the filter.

SetValues(batch) ==
  /\ batch \in Payloads
  /\ store' = store \cup
       (IF Mode = "SetValuesFilterBroken" THEN batch ELSE batch \ NonPortable)
  /\ UNCHANGED <<apiRead, exported, lookupResolved>>

\* Path 3: the import sanitize loop. Fixed skips the key and warns;
\* ImportGuardBroken imports it.

ImportFile(file) ==
  /\ file \in Payloads
  /\ store' = store \cup
       (IF Mode = "ImportGuardBroken" THEN file ELSE file \ NonPortable)
  /\ UNCHANGED <<apiRead, exported, lookupResolved>>

\* Path 4: the getConfiguration entry filter. Fixed drops the non-portable key beside the secret filter;
\*   GetConfigurationLeak drops the filter, so an API caller reads the key (review correction C8).

GetConfiguration ==
  /\ apiRead' = IF Mode = "GetConfigurationLeak" THEN Keys ELSE Keys \ NonPortable
  /\ UNCHANGED <<store, exported, lookupResolved>>

\* The export omit contract: every key the list names is omitted on export.
\* This is a pass path in every mode (the body one contract).

ExportFile ==
  /\ exported' = Keys \ NonPortable
  /\ UNCHANGED <<store, apiRead, lookupResolved>>

\* The ProviderSettingsManager deleteConfig lookup (Object.hasOwn). Fixed answers an own key only; HasOwnReplacedWithIn
\*   answers a prototype key too, so a crafted name resolves settings the record never stored.

ProfileLookup(name) ==
  /\ name \in LookupNames
  /\ lookupResolved' =
       IF Mode = "HasOwnReplacedWithIn" THEN lookupResolved \cup {name}
       ELSE IF name \in OwnProfileNames THEN lookupResolved \cup {name}
            ELSE lookupResolved
  /\ UNCHANGED <<store, apiRead, exported>>

\* The ProviderSettingsManager getProfile lookup (gap: truthiness check).
\* Only GetProfileTruthiness runs this path, so the base model keeps the fixed deleteConfig check.

GetProfileLookup(name) ==
  /\ Mode = "GetProfileTruthiness"
  /\ name \in LookupNames
  /\ lookupResolved' = lookupResolved \cup {name}
  /\ UNCHANGED <<store, apiRead, exported>>

Next ==
  (\E post \in Payloads : UpdateSettings(post))
  \/ (\E batch \in Payloads : SetValues(batch))
  \/ (\E file \in Payloads : ImportFile(file))
  \/ GetConfiguration \/ ExportFile
  \/ (\E name \in LookupNames : ProfileLookup(name))
  \/ (\E name \in LookupNames : GetProfileLookup(name))

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ store \subseteq Keys
  /\ apiRead \subseteq Keys
  /\ exported \subseteq Keys
  /\ lookupResolved \subseteq LookupNames

\* F1: no non-portable key reaches the store, the API read or the export, and the
\* profile lookup resolves an own key only.

NonPortableKeyNeverCrossesBoundary ==
  /\ (store \cap NonPortable) = {}
  /\ (apiRead \cap NonPortable) = {}
  /\ (exported \cap NonPortable) = {}
  /\ lookupResolved \subseteq OwnProfileNames

====
