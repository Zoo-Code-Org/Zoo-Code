---- MODULE CliModeListing ----
\* Models `roo list modes` in apps/cli/src/commands/cli/list.ts.
\* Source: CustomModesManager.getCustomModes, which reads settings/custom_modes.yaml
\* (and .roomodes) from the context global storage. Sink: the listModes output,
\* printed by outputJson or outputModesText.

\* Failure 1: `roo list modes` binds its extension host to a throwaway temp
\* storage dir (ExtensionHostOptions.ephemeral = TRUE, so createVSCodeAPI gets
\* a temp storageDir).
\* The manager reads an empty settings file, and the listing omits every
\* custom mode loaded in the user's real CLI storage.
\* Corrects the issue's race hypothesis: the omission is deterministic, not a
\* race with the manager's async load.

\* Failure 2 (PR 2849, CodeRabbit round of 2026-12-04, Major thread at
\* apps/cli/src/commands/cli/list.ts:277):
\* The persistent list host starts with nonInteractive = TRUE.
\* markWebviewReady sends updateSettings with the CLI defaults (mode "code",
\* autoApprovalEnabled TRUE, always-allow flags, allowedCommands ["*"]).
\* The extension settings handler saves every key through
\* contextProxy.setValue. With ephemeral = FALSE those writes reach the
\* user's persistent storage, so the listing overwrites the saved mode and
\* approval settings. Disposal does not restore them.

\* Failure 3 (PR 2849, CodeRabbit round of 2026-12-10, Minor thread at
\* apps/cli/src/commands/cli/list.ts:292):
\* A persistent host saves customModes to global state on every listing.
\* webviewDidLaunch and getCustomModes both write the key.
\* FileMemento.update rewrote the whole state file from its in-memory copy
\* loaded once at startup.
\* A save another CLI process made after that load was lost from disk.
\* A saved autoApprovalEnabled FALSE could revert to TRUE.

\* Fix 3: FileMemento.update re-reads the file when the update starts, so a
\* save made before the re-read survives.
\* Round 4 added the lock: the re-read, the mutation, and the save run under
\* the same advisory lock protocol safeWriteJson uses.
\* The lock closes the re-read-to-save window for writers that take it.
\* The customModes write itself stays in place.

\* Invariants:
\* ListingShowsLoadedCustom - every custom mode slug loaded from the real
\* storage appears in the listing.
\* SavedSettingsPreserved - a listing leaves the user's saved mode and
\* auto-approval values as they were.
\* Source: ExtensionHost.markWebviewReady, which sends updateSettings when
\* persistSettings is not FALSE. Sink: contextProxy.setValue in the settings
\* handler.
\* SupportedOrderingSurvives - a concurrent save that lands before the
\* listing's re-read survives the listing's save.
\* Source: FileMemento.update, sink: the state JSON file on disk.

\* Run each config on CliModeListing.tla.
\* CliModeListing.cfg uses the fixed binding (persistent storage,
\* HostPersistSettings = FALSE, FullCopyRewrite = FALSE) and must pass all
\* invariants.
\* CliModeListing.EphemeralHost.cfg uses the shipped round-1 binding and must
\* fail exactly ListingShowsLoadedCustom.
\* CliModeListing.SettingsOverwrite.cfg keeps a persistent host that still
\* sends updateSettings (the round-2 regression) and must fail exactly
\* SavedSettingsPreserved.
\* CliModeListing.StaleCopyRewrite.cfg keeps the save on the pre-fix
\* full-copy rewrite without the re-read (the round-3 regression) and must
\* fail exactly SupportedOrderingSurvives.

\* Expected before the run: the base passes all four invariants.
\* EphemeralHost violates ListingShowsLoadedCustom.
\* SettingsOverwrite violates SavedSettingsPreserved.
\* StaleCopyRewrite violates SupportedOrderingSurvives.

\* Result (2026-12-04): EphemeralHost.cfg fails ListingShowsLoadedCustom in
\* 2 distinct states; CliModeListing.cfg passes in 2 distinct states.
\* Result (2026-12-10, round 2): base passes all 3 invariants in 2 states;
\* EphemeralHost fails ListingShowsLoadedCustom in 2 states;
\* SettingsOverwrite fails SavedSettingsPreserved in 2 states.
\* Result (2026-12-10, round 3): base passes all 4 invariants in 2 states;
\* SettingsOverwrite fails SavedSettingsPreserved in 2 states;
\* StaleCopyRewrite fails UnrelatedKeysPreserved in 2 states.
\* Result (2026-12-10, round 4): base passes all 4 invariants in 12 distinct
\* states; EphemeralHost fails ListingShowsLoadedCustom (4 distinct states);
\* SettingsOverwrite fails SavedSettingsPreserved (24 distinct states);
\* StaleCopyRewrite fails SupportedOrderingSurvives (14 distinct states).
\* Counts are full explorations with TLC -continue, which enumerates every
\* violating state instead of halting at the first one.
\* Result (2026-12-10, round 5, with the lock modeled): base passes all 4
\* invariants in 16 distinct states; EphemeralHost fails
\* ListingShowsLoadedCustom (4 states); SettingsOverwrite fails
\* SavedSettingsPreserved (32 states); StaleCopyRewrite fails
\* SupportedOrderingSurvives (20 states). Counts are TLC -continue totals.

\* Not modeled: the getModes error path (it returns the built-ins only).
\* Not modeled: the workspace .roomodes precedence order and the cacheTTL
\* reuse.
\* Not modeled: the webviewDidLaunch first-time init saveConfig (it writes
\* the user's own provider profile back on every CLI host).
\* Not modeled: same-key concurrent last-writer interleavings.
\* Not modeled: the per-key settings handler logic.
\* Residual counterexample, recorded: an external write between the update's
\* re-read and its save still reverts the key even in the merged save.
\* The model represents that ordering (ExternalSave while phase = "saving");
\* no invariant covers it.
\* The advisory lock removes it for every writer that takes the lock, and
\* every CLI writer to global-state.json takes it through FileMemento.update.
\* The model represents the lock: ExternalSave is disabled while the host
\* holds it, the acquisition outcome is nondeterministic, and the commit
\* releases the lock. A cooperating (locked) update therefore preserves the
\* concurrent save in every ordering the base cfg explores.
\* One accepted exception: when a holder keeps the lock for the whole retry
\* window (about 2.5 seconds), FileMemento.update degrades to an unlocked
\* merged save and the window stays open against that holder. No
\* FileMemento holder does (its hold is a few synchronous operations), and
\* a crashed holder's lock is stolen at the 31 second staleness mark.
\* The model keeps that fallback ordering reachable (UpdateStartUnlocked
\* models the degraded unlocked save); no invariant covers it.
\* Cost: TLC runs in under 1 second. Agent time is not measured.

\* Review ratchet: 0 covered, 0 added, 0 gap (first version).
\* Round 2 (PR 2849, CR round of 2026-12-04): 1 added - SavedSettingsPreserved,
\* from the Major thread at apps/cli/src/commands/cli/list.ts:277.
\* 1 gap - the pending-response test demand (Minor thread at
\* apps/cli/src/commands/cli/__tests__/list.test.ts:64) is a unit-test
\* coverage rule; the spec does not model the test suite.
\* Round 3 (PR 2849, CR round of 2026-12-10): 1 added -
\* UnrelatedKeysPreserved, from the Minor thread at
\* apps/cli/src/commands/cli/list.ts:292.
\* 1 gap - the settle-in-finally test cleanup demand (Minor thread at
\* apps/cli/src/commands/cli/__tests__/list.test.ts:321) is a unit-test
\* cleanup rule; the spec does not model the test suite.
\* Round 4 (PR 2849, CR round of 2026-12-10): 1 added -
\* SupportedOrderingSurvives replaces UnrelatedKeysPreserved with an external
\* writer action and separate update-start and save steps, from the thread at
\* docs/architecture/tla/CliModeListing.tla:127.
\* 1 gap - the comment-block demand (Minor thread at
\* docs/architecture/tla/CliModeListing.tla:30) is a formatting rule; the
\* spec cannot express comment layout.
\* 1 gap - the advisory lock demand (Minor thread at
\* packages/vscode-shim/src/storage/Memento.ts:98): the spec does not model
\* the lock primitive. The model keeps the re-read-to-save ordering
\* reachable (ExternalSave while phase = "saving") even for the fixed
\* binding, so reverting the Memento lock change leaves every cfg result
\* unchanged; the lock's guarantee rests on the implementation and its
\* regression tests, not on an invariant here.
\* Round 5 (PR 2849, CR round of 2026-12-10): 1 added - the lock itself is
\* now modeled: ExternalSave is disabled while the host holds the lock, and
\* separate locked and unlocked update starts keep the fallback race
\* reachable, from the thread at docs/architecture/tla/CliModeListing.tla:190.
\* 1 covered - the allowedCommands init write is skipped on the read-only
\* listing host (thread at src/extension.ts:181); the no-settings-writes
\* invariant already states that class.
\* 3 gap - the write-failure test form (thread at
\* packages/vscode-shim/src/__tests__/storage-lock.test.ts:92), the
\* pending-retention mechanism (thread at
\* packages/vscode-shim/src/storage/Memento.ts:140), and the pending-init
\* activation test (thread at src/extension.ts:181) are implementation and
\* test mechanics; the spec does not model write failures or test suites.

CONSTANT BuiltIn             \* slugs of the five built-in modes
CONSTANT CustomSlugs         \* slugs loaded from the real storage settings file
CONSTANT Ephemeral           \* TRUE when the list host uses ephemeral storage
CONSTANT SavedMode           \* the user's saved mode slug
CONSTANT SavedApproval       \* the user's saved auto-approval setting
CONSTANT CliMode             \* mode the CLI host starts with
CONSTANT CliApproval         \* auto-approval the nonInteractive host starts with
CONSTANT HostPersistSettings \* TRUE when the host sends startup updateSettings
CONSTANT StaleOther          \* value of the unrelated key in the startup copy
CONSTANT SavedOther          \* value a concurrent CLI process saves for that key
CONSTANT FullCopyRewrite     \* TRUE when a save rewrites the stale startup copy

VARIABLE listed              \* mode slugs the listing shows
VARIABLE savedMode           \* the user's saved mode slug
VARIABLE savedApproval       \* the user's saved auto-approval setting
VARIABLE diskOther           \* the unrelated key's value in the state file
VARIABLE memOther            \* that key's value in the host's in-memory copy
VARIABLE phase               \* "idle" or "saving": inside one update() call
VARIABLE savedBeforeReload   \* the concurrent save landed before the re-read
VARIABLE hostHoldsLock       \* the listing host's update holds the advisory lock

Variables ==
    <<listed, savedMode, savedApproval, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock>>

Init ==
    /\ listed = {}          \* the CLI process starts with no listing
    /\ savedMode = SavedMode
    /\ savedApproval = SavedApproval
    \* The host loads the state file at startup, so both copies agree then.
    /\ diskOther = StaleOther
    /\ memOther = StaleOther
    /\ phase = "idle"
    /\ savedBeforeReload = FALSE
    /\ hostHoldsLock = FALSE

\* The slugs an ephemeral host can see. An ephemeral host gets a fresh temp
\* storage dir, so the manager reads no custom modes there.
HostCustomModes == IF Ephemeral THEN {} ELSE CustomSlugs

\* The startup settings write reaches the user's persistent storage only for
\* a persistent host. An ephemeral host writes a fresh temp dir instead.
SavedOverwrite == HostPersistSettings /\ ~Ephemeral

\* The customModes save reaches the user's persistent storage for any
\* persistent host, even a read-only one: getCustomModes writes the key on
\* every cache miss.
CustomModesSaved == ~Ephemeral

\* The listing itself. It runs on every host: an ephemeral host sees no
\* custom modes, a persistent host sees the loaded ones.
Listing ==
    /\ listed' = BuiltIn \union HostCustomModes
    /\ UNCHANGED <<savedMode, savedApproval, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock>>

\* Another CLI process saves the user's value while the listing host runs.
\* While the update is idle it lands before the re-read: the supported
\* ordering. While the update is saving it lands in the residual
\* re-read-to-save window.
\* A cooperating writer cannot save while the host holds the lock, so the
\* action is disabled then; the fallback race stays reachable through the
\* unlocked save.
ExternalSave ==
    /\ ~hostHoldsLock
    /\ diskOther' = SavedOther
    /\ savedBeforeReload' = (savedBeforeReload \/ (phase = "idle"))
    /\ UNCHANGED <<listed, savedMode, savedApproval, memOther, phase, hostHoldsLock>>

\* One update() call starts and takes the lock: a cooperating writer waits
\* for it. The merged save re-reads the file under the lock; the pre-fix
\* full-copy save keeps the startup copy.
UpdateStart ==
    /\ phase = "idle"
    /\ CustomModesSaved
    /\ phase' = "saving"
    /\ hostHoldsLock' = TRUE
    /\ memOther' = IF FullCopyRewrite THEN memOther ELSE diskOther
    /\ UNCHANGED <<listed, savedMode, savedApproval, diskOther, savedBeforeReload>>

\* One update() call starts and the acquisition failed: the save runs
\* unlocked, so the fallback race stays reachable.
UpdateStartUnlocked ==
    /\ phase = "idle"
    /\ CustomModesSaved
    /\ phase' = "saving"
    /\ hostHoldsLock' = FALSE
    /\ memOther' = IF FullCopyRewrite THEN memOther ELSE diskOther
    /\ UNCHANGED <<listed, savedMode, savedApproval, diskOther, savedBeforeReload>>

\* The same update() call commits and releases the lock. The merged save
\* writes the re-read copy. The pre-fix full-copy save writes the stale
\* startup copy.
UpdateSave ==
    /\ phase = "saving"
    /\ diskOther' = IF FullCopyRewrite THEN StaleOther ELSE memOther
    /\ phase' = "idle"
    /\ hostHoldsLock' = FALSE
    /\ UNCHANGED <<listed, savedMode, savedApproval, memOther, savedBeforeReload>>

\* The startup settings write. It touches the mode and approval keys, not
\* the unrelated key.
SettingsWrite ==
    /\ SavedOverwrite
    /\ savedMode' = CliMode
    /\ savedApproval' = CliApproval
    /\ UNCHANGED <<listed, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock>>

Next ==
    \/ Listing
    \/ ExternalSave
    \/ UpdateStart
    \/ UpdateStartUnlocked
    \/ UpdateSave
    \/ SettingsWrite

Spec == Init /\ [][Next]_Variables

TypeOK ==
    /\ listed \subseteq BuiltIn \union CustomSlugs
    /\ savedMode \in {SavedMode, CliMode}
    /\ savedApproval \in BOOLEAN
    /\ diskOther \in {StaleOther, SavedOther}
    /\ memOther \in {StaleOther, SavedOther}
    /\ phase \in {"idle", "saving"}
    /\ savedBeforeReload \in BOOLEAN
    /\ hostHoldsLock \in BOOLEAN

\* Safety Rule 1: a listing shows every custom mode loaded from the real
\* storage. The guard reads "a listing was produced"; Init has none.
ListingShowsLoadedCustom == listed # {} => CustomSlugs \subseteq listed

\* Safety Rule 2: a listing must read persistent custom modes without saving
\* any setting. The saved mode and approval values stay as they were.
SavedSettingsPreserved == savedMode = SavedMode /\ savedApproval = SavedApproval

\* Safety Rule 3: a concurrent save that landed before the listing's re-read
\* survives the listing's save. The pre-fix full-copy save reverts it.
SupportedOrderingSurvives == savedBeforeReload => diskOther = SavedOther

====
