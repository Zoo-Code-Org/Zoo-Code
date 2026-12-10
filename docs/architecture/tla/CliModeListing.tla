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
\* Invariants:
\* ListingShowsLoadedCustom - every custom mode slug loaded from the real
\* storage appears in the listing.
\* SavedSettingsPreserved - a listing leaves the user's saved mode and
\* auto-approval values as they were. Source: ExtensionHost.markWebviewReady,
\* which sends updateSettings when persistSettings is not FALSE. Sink:
\* contextProxy.setValue in the extension settings handler.
\* Run each config on CliModeListing.tla. CliModeListing.cfg uses the fixed
\* binding (persistent storage, HostPersistSettings = FALSE) and must pass all
\* invariants. CliModeListing.EphemeralHost.cfg uses the shipped round-1
\* binding and must fail exactly ListingShowsLoadedCustom. The new
\* CliModeListing.SettingsOverwrite.cfg keeps a persistent host that still
\* sends updateSettings (the round-1 regression) and must fail exactly
\* SavedSettingsPreserved.
\* Expected before the run: the base passes both invariants; EphemeralHost
\* violates ListingShowsLoadedCustom; SettingsOverwrite violates
\* SavedSettingsPreserved.
\* Result (2026-12-04): EphemeralHost.cfg fails ListingShowsLoadedCustom in 2
\* distinct states; CliModeListing.cfg passes in 2 distinct states.
\* Result (2026-12-10): base passes all 3 invariants in 2 distinct states;
\* EphemeralHost.cfg fails ListingShowsLoadedCustom in 2 distinct states;
\* SettingsOverwrite.cfg fails SavedSettingsPreserved in 2 distinct states.
\* Not modeled: the getModes error path (it returns the built-ins only), the
\* workspace .roomodes precedence order, the cacheTTL reuse, the
\* webviewDidLaunch first-time init saveConfig (it writes the user's own
\* provider profile back on every CLI host), and the per-key settings handler
\* logic. None is implicated beyond the modelled write.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).
\* Round 2 (PR 2849, CR round of 2026-12-04): 1 added - SavedSettingsPreserved,
\* from the Major thread at apps/cli/src/commands/cli/list.ts:277. 1 gap - the
\* pending-response test demand (Minor thread at
\* apps/cli/src/commands/cli/__tests__/list.test.ts:64) is a unit-test
\* coverage rule; the spec does not model the test suite.

CONSTANT BuiltIn            \* slugs of the five built-in modes
CONSTANT CustomSlugs        \* slugs loaded from the real storage settings file
CONSTANT Ephemeral          \* TRUE when the list host uses ephemeral storage
CONSTANT SavedMode          \* the user's saved mode slug
CONSTANT SavedApproval      \* the user's saved auto-approval setting
CONSTANT CliMode            \* mode the CLI host starts with
CONSTANT CliApproval        \* auto-approval the nonInteractive host starts with
CONSTANT HostPersistSettings \* TRUE when the host sends startup updateSettings

VARIABLE listed             \* mode slugs the listing shows
VARIABLE savedMode          \* the user's saved mode slug
VARIABLE savedApproval      \* the user's saved auto-approval setting

Variables == <<listed, savedMode, savedApproval>>

Init ==
    /\ listed = {}          \* the CLI process starts with no listing
    /\ savedMode = SavedMode
    /\ savedApproval = SavedApproval

\* The slugs an ephemeral host can see. An ephemeral host gets a fresh temp
\* storage dir, so the manager reads no custom modes there.
HostCustomModes == IF Ephemeral THEN {} ELSE CustomSlugs

\* The startup settings write reaches the user's persistent storage only for
\* a persistent host. An ephemeral host writes a fresh temp dir instead, so
\* the saved settings survive.
SavedOverwrite == HostPersistSettings /\ ~Ephemeral

Next ==
    /\ listed' = BuiltIn \union HostCustomModes
    /\ IF SavedOverwrite
          THEN /\ savedMode' = CliMode
               /\ savedApproval' = CliApproval
          ELSE UNCHANGED <<savedMode, savedApproval>>

Spec == Init /\ [][Next]_Variables

TypeOK ==
    /\ listed \subseteq BuiltIn \union CustomSlugs
    /\ savedMode \in {SavedMode, CliMode}
    /\ savedApproval \in BOOLEAN

\* Safety Rule 1: a listing shows every custom mode loaded from the real
\* storage. The guard reads "a listing was produced"; Init has none.
ListingShowsLoadedCustom == listed # {} => CustomSlugs \subseteq listed

\* Safety Rule 2: a listing must read persistent custom modes without saving
\* any setting. The saved mode and approval values stay as they were.
SavedSettingsPreserved == savedMode = SavedMode /\ savedApproval = SavedApproval

====
