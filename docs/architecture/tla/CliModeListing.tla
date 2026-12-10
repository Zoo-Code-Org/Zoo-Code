---- MODULE CliModeListing ----
\* Models `roo list modes` in apps/cli/src/commands/cli/list.ts.
\* Source: CustomModesManager.getCustomModes, which reads settings/custom_modes.yaml
\* (and .roomodes) from the context global storage. Sink: the listModes output,
\* printed by outputJson or outputModesText.
\* Failure 1: `roo list modes` binds its extension host to a throwaway temp storage
\* dir (ExtensionHostOptions.ephemeral = TRUE, so createVSCodeAPI gets a temp
\* storageDir), the manager reads an empty settings file, and the listing omits
\* every custom mode loaded in the user's real CLI storage.
\* Corrects the issue's race hypothesis: the omission is deterministic, not a
\* race with the manager's async load.
\* Failure 2 (PR 2849, CodeRabbit round of 2026-12-04, Major thread at
\* apps/cli/src/commands/cli/list.ts:277): the persistent list host starts with
\* nonInteractive = TRUE. markWebviewReady sends updateSettings with the CLI
\* defaults (mode "code", autoApprovalEnabled TRUE, always-allow flags,
\* allowedCommands ["*"]), and the extension settings handler saves every key
\* through contextProxy.setValue. With ephemeral = FALSE those writes reach the
\* user's persistent storage, so the listing overwrites the saved mode and
\* approval settings. Disposal does not restore them.
\* Failure 3 (PR 2849, CodeRabbit round of 2026-12-10, Minor thread at
\* apps/cli/src/commands/cli/list.ts:292): a persistent host saves customModes
\* to global state on every listing (webviewDidLaunch and getCustomModes both
\* write the key). FileMemento.update rewrote the whole state file from its
\* in-memory copy loaded once at startup, so a save another CLI process made
\* after that load was lost from disk. A saved autoApprovalEnabled FALSE could
\* revert to TRUE. Fix: FileMemento.update re-reads the file before each save,
\* so a save made before the re-read survives. A write that lands between the
\* re-read and the save can still be lost; the fix narrows the race, it does
\* not make the read-merge-write sequence atomic. The customModes write
\* itself stays in place.
\* Invariants:
\* ListingShowsLoadedCustom - every custom mode slug loaded from the real
\* storage appears in the listing.
\* SavedSettingsPreserved - a listing leaves the user's saved mode and
\* auto-approval values as they were. Source: ExtensionHost.markWebviewReady,
\* which sends updateSettings when persistSettings is not FALSE. Sink:
\* contextProxy.setValue in the extension settings handler.
\* UnrelatedKeysPreserved - a listing save leaves keys it does not own as
\* they were. Source: FileMemento.update, sink: the state JSON file on disk.
\* Run each config on CliModeListing.tla. CliModeListing.cfg uses the fixed
\* binding (persistent storage, HostPersistSettings = FALSE, FullCopyRewrite =
\* FALSE) and must pass all invariants. CliModeListing.EphemeralHost.cfg uses
\* the shipped round-1 binding and must fail exactly ListingShowsLoadedCustom.
\* CliModeListing.SettingsOverwrite.cfg keeps a persistent host that still
\* sends updateSettings (the round-2 regression) and must fail exactly
\* SavedSettingsPreserved. The new CliModeListing.StaleCopyRewrite.cfg keeps
\* the read-only host on the pre-fix full-copy save (the round-3 regression)
\* and must fail exactly UnrelatedKeysPreserved.
\* Expected before the run: the base passes all four invariants;
\* EphemeralHost violates ListingShowsLoadedCustom; SettingsOverwrite violates
\* SavedSettingsPreserved; StaleCopyRewrite violates UnrelatedKeysPreserved.
\* Result (2026-12-04): EphemeralHost.cfg fails ListingShowsLoadedCustom in 2
\* distinct states; CliModeListing.cfg passes in 2 distinct states.
\* Result (2026-12-10, round 2): base passes all 3 invariants in 2 distinct
\* states; EphemeralHost fails ListingShowsLoadedCustom in 2 states;
\* SettingsOverwrite fails SavedSettingsPreserved in 2 states.
\* Result (2026-12-10, round 3): base passes all 4 invariants in 2 distinct
\* states; EphemeralHost fails ListingShowsLoadedCustom in 2 states;
\* SettingsOverwrite fails SavedSettingsPreserved in 2 states;
\* StaleCopyRewrite fails UnrelatedKeysPreserved in 2 states.
\* Not modeled: the getModes error path (it returns the built-ins only), the
\* workspace .roomodes precedence order, the cacheTTL reuse, the
\* webviewDidLaunch first-time init saveConfig (it writes the user's own
\* provider profile back on every CLI host), same-key concurrent last-writer
\* interleavings, a write that lands between the FileMemento re-read and the
\* save (the merge narrows the race from process start to the save window;
\* it does not make it atomic), and the per-key settings handler logic. None
\* is implicated beyond the modelled writes.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).
\* Round 2 (PR 2849, CR round of 2026-12-04): 1 added - SavedSettingsPreserved,
\* from the Major thread at apps/cli/src/commands/cli/list.ts:277. 1 gap - the
\* pending-response test demand (Minor thread at
\* apps/cli/src/commands/cli/__tests__/list.test.ts:64) is a unit-test
\* coverage rule; the spec does not model the test suite.
\* Round 3 (PR 2849, CR round of 2026-12-10): 1 added -
\* UnrelatedKeysPreserved, from the Minor thread at
\* apps/cli/src/commands/cli/list.ts:292. 1 gap - the settle-in-finally test
\* cleanup demand (Minor thread at
\* apps/cli/src/commands/cli/__tests__/list.test.ts:321) is a unit-test
\* cleanup rule; the spec does not model the test suite.

CONSTANT BuiltIn             \* slugs of the five built-in modes
CONSTANT CustomSlugs         \* slugs loaded from the real storage settings file
CONSTANT Ephemeral           \* TRUE when the list host uses ephemeral storage
CONSTANT SavedMode           \* the user's saved mode slug
CONSTANT SavedApproval       \* the user's saved auto-approval setting
CONSTANT CliMode             \* mode the CLI host starts with
CONSTANT CliApproval         \* auto-approval the nonInteractive host starts with
CONSTANT HostPersistSettings \* TRUE when the host sends startup updateSettings
CONSTANT SavedOther          \* the user's saved value of an unrelated settings key
CONSTANT StaleOther          \* value of that key in the copy loaded at startup
CONSTANT FullCopyRewrite     \* TRUE when a save rewrites the stale full copy

VARIABLE listed              \* mode slugs the listing shows
VARIABLE savedMode           \* the user's saved mode slug
VARIABLE savedApproval       \* the user's saved auto-approval setting
VARIABLE savedOther          \* the user's saved value of an unrelated key

Variables == <<listed, savedMode, savedApproval, savedOther>>

Init ==
    /\ listed = {}          \* the CLI process starts with no listing
    /\ savedMode = SavedMode
    /\ savedApproval = SavedApproval
    /\ savedOther = SavedOther

\* The slugs an ephemeral host can see. An ephemeral host gets a fresh temp
\* storage dir, so the manager reads no custom modes there.
HostCustomModes == IF Ephemeral THEN {} ELSE CustomSlugs

\* The startup settings write reaches the user's persistent storage only for
\* a persistent host. An ephemeral host writes a fresh temp dir instead, so
\* the saved settings survive.
SavedOverwrite == HostPersistSettings /\ ~Ephemeral

\* The customModes save reaches the user's persistent storage for any
\* persistent host, even a read-only one: getCustomModes writes the key on
\* every cache miss.
CustomModesSaved == ~Ephemeral

Next ==
    /\ listed' = BuiltIn \union HostCustomModes
    /\ IF CustomModesSaved
          THEN \* The save keeps keys it does not own, unless it rewrites the
               \* stale full copy.
               savedOther' = IF FullCopyRewrite THEN StaleOther ELSE savedOther
          ELSE UNCHANGED savedOther
    /\ IF SavedOverwrite
          THEN /\ savedMode' = CliMode
               /\ savedApproval' = CliApproval
          ELSE UNCHANGED <<savedMode, savedApproval>>

Spec == Init /\ [][Next]_Variables

TypeOK ==
    /\ listed \subseteq BuiltIn \union CustomSlugs
    /\ savedMode \in {SavedMode, CliMode}
    /\ savedApproval \in BOOLEAN
    /\ savedOther \in {SavedOther, StaleOther}

\* Safety Rule 1: a listing shows every custom mode loaded from the real
\* storage. The guard reads "a listing was produced"; Init has none.
ListingShowsLoadedCustom == listed # {} => CustomSlugs \subseteq listed

\* Safety Rule 2: a listing must read persistent custom modes without saving
\* any setting. The saved mode and approval values stay as they were.
SavedSettingsPreserved == savedMode = SavedMode /\ savedApproval = SavedApproval

\* Safety Rule 3: a listing save must not revert keys it does not own. A
\* concurrent save of another key survives the listing's write.
UnrelatedKeysPreserved == savedOther = SavedOther

====
