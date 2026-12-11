---- MODULE CliModeListing ----
\* Models `roo list modes` in apps/cli/src/commands/cli/list.ts.
\* Source: CustomModesManager.getCustomModes (reads settings/custom_modes.yaml
\* and .roomodes from the context global storage), markWebviewReady, and
\* FileMemento.update. Sinks: the listModes output and the state JSON file.

\* Failure 1: the shipped round-1 host bound ephemeral = TRUE, so the manager
\* read an empty temp settings file and the listing omitted every loaded
\* custom mode. Deterministic, not a race.

\* Failure 2 (PR 2849 round of 2026-12-04, Major, list.ts:277): the persistent
\* list host starts nonInteractive = TRUE; markWebviewReady sends updateSettings
\* with the CLI defaults, and those writes reach the user's persistent storage
\* and overwrite the saved mode and approval settings. Disposal restores nothing.

\* Failure 3 (PR 2849 round of 2026-12-10, Minor, list.ts:292): the persistent
\* host saves customModes on every listing; FileMemento.update rewrote the
\* whole state file from the copy loaded at startup, so a save another CLI
\* process made after that load was lost.
\* Fix 3: FileMemento.update re-reads the file when the update starts, and
\* rounds 4-5 added the advisory lock over the re-read, the mutation, and the
\* save (the safeWriteJson protocol). The customModes write itself stays in place.

\* Failure 4 (PR 2849 round of 2026-12-11, Minor, thread 4883283304 at
\* extension-host.ts:464): the webviewDidLaunch profile recovery runs on every
\* host. When the saved currentApiConfigName names a removed profile, the
\* handler saves the first remaining profile and activates it, persisting the
\* provider settings and the mode-profile association. The read-only listing
\* host therefore rewrites the user's saved active profile state.
\* Fix 4: the webviewDidLaunch case skips the whole profile chain for a
\* read-only host (ROO_CLI_READ_ONLY_HOST, set for persistSettings = FALSE
\* and stable for the host's lifetime). The guard runs before any write in
\* the chain starts, so nothing is left pending when the listing exits.
\* Failure 5 (PR 2849 round of 2026-12-11, Major, thread 4883283319 at
\* Memento.ts:72): FileMemento.update rejects when the save fails (ENOSPC);
\* getCustomModes awaits that write, webviewDidLaunch awaits it with no
\* catch, and the CLI message dispatch drops the rejected promise. The run's
\* unhandledRejection handler ends it with exit code 1 before the listing prints.
\* Fix 5: the webviewDidLaunch case catches the getCustomModes rejection and
\* the customModes state write, logs them, and continues with the modes
\* already loaded. The rejection stays in FileMemento.update; its pending
\* writes land on the next save.

\* Invariants: ListingShowsLoadedCustom (every slug loaded from the real
\* storage appears in the listing), SavedSettingsPreserved (the saved mode
\* and approval values survive a listing), SupportedOrderingSurvives (a
\* concurrent save that landed before the re-read survives the listing's
\* save), SavedProfilePreserved (the saved active profile, its provider
\* settings, and its mode-profile association survive a listing), and
\* LaunchSurvivesSaveFailure (a failed save never aborts the launch).

\* Cfgs (all run CliModeListing.tla): CliModeListing.cfg is the fixed
\* binding (persistent storage, read-only host, merged save, guarded
\* recovery, handled save failure) and must pass all five. EphemeralHost
\* (round-1 binding) must fail exactly ListingShowsLoadedCustom;
\* SettingsOverwrite (round-2 regression) exactly SavedSettingsPreserved;
\* StaleCopyRewrite (round-3 regression) exactly SupportedOrderingSurvives;
\* ReadOnlyRecovery (round-6 regression) exactly SavedProfilePreserved; and
\* SaveFailureUnhandled (round-6 regression) exactly LaunchSurvivesSaveFailure.
\* A writable host's recovery is by-design VS Code behavior; this spec models
\* the listing host, where that write is always a defect.
\* Result (2026-12-11, round 6): base passes all 5 invariants in 24 states;
\* EphemeralHost fails ListingShowsLoadedCustom (4 states); SettingsOverwrite
\* fails SavedSettingsPreserved (48 states); StaleCopyRewrite fails
\* SupportedOrderingSurvives (24 states); ReadOnlyRecovery fails
\* SavedProfilePreserved (48 states); SaveFailureUnhandled fails
\* LaunchSurvivesSaveFailure (24 states). Counts are TLC -continue totals;
\* rounds 1-5 counts are in the PR body.
\* Not modeled: the getModes error path (it returns the built-ins only); the
\* workspace .roomodes precedence and the cacheTTL reuse; the first-time init
\* saveConfig as its own action (round 6: a read-only host skips it under the
\* same captured host kind; SavedProfilePreserved states that write class);
\* same-key concurrent last-writer interleavings.
\* Residual counterexample, recorded: an external write between the update's
\* re-read and its save still reverts the key; the model keeps that ordering
\* reachable (ExternalSave while phase = "saving"); no invariant covers it.
\* The advisory lock removes it for every writer that takes the lock, and
\* every CLI writer to global-state.json takes it through FileMemento.update.
\* One accepted exception: a holder that keeps the lock for the whole retry
\* window (about 2.5 seconds) degrades the update to an unlocked merged save
\* and the window stays open against it. No FileMemento holder does, and a
\* crashed holder's lock is stolen at the 31 second staleness mark. The model
\* keeps that fallback reachable (UpdateStartUnlocked); no invariant covers it.
\* Cost: TLC runs in under 1 second.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).
\* Round 2 (2026-12-04): 1 added - SavedSettingsPreserved (Major, list.ts:277);
\*   1 gap - the pending-response test demand (list.test.ts:64), test rules.
\* Round 3 (2026-12-10): 1 added - UnrelatedKeysPreserved (Minor, list.ts:292);
\*   1 gap - the settle-in-finally cleanup demand (list.test.ts:321).
\* Round 4 (2026-12-10): 1 added - SupportedOrderingSurvives replaces
\*   UnrelatedKeysPreserved with an external writer action and separate
\*   update-start and save steps (CliModeListing.tla:127); 2 gap - the
\*   comment-block demand (CliModeListing.tla:30, formatting) and the
\*   advisory-lock demand (Memento.ts:98, then an implementation guarantee).
\* Round 5 (2026-12-10): 1 added - the lock itself modeled, with separate
\*   locked and unlocked update starts (CliModeListing.tla:190); 1 covered -
\*   the allowedCommands init skip on the read-only host (src/extension.ts:181,
\*   the no-settings-writes invariant states the class); 3 gap - the
\*   write-failure test form (storage-lock.test.ts:92), the pending-retention
\*   mechanism (Memento.ts:140), and the pending-init activation test
\*   (src/extension.ts:181), implementation and test mechanics.
\* Round 6 (2026-12-11): 2 added - SavedProfilePreserved (Minor thread
\*   4883283304 at apps/cli/src/agent/extension-host.ts:464) and
\*   LaunchSurvivesSaveFailure (Major thread 4883283319 at Memento.ts:72;
\*   round 5 marked the write-failure class gap, this round's Major
\*   launch-death moves the launch path into the model); 1 gap - the
\*   rejecting-update activation test (Minor thread 4883283326 at
\*   src/__tests__/extension.spec.ts:817), unit-test mechanics outside this spec.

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
CONSTANT SavedProfile        \* the user's saved currentApiConfigName
CONSTANT ListedProfiles      \* profile names in the provider settings store
CONSTANT RecoveryProfile     \* the first profile name the recovery selects
CONSTANT ReadOnlyRecoveryWrite \* TRUE when a read-only host still runs the recovery write
CONSTANT SaveFailureHandled  \* TRUE when the launch catches the save rejection

VARIABLE listed              \* mode slugs the listing shows
VARIABLE savedMode           \* the user's saved mode slug
VARIABLE savedApproval       \* the user's saved auto-approval setting
VARIABLE diskOther           \* the unrelated key's value in the state file
VARIABLE memOther            \* that key's value in the host's in-memory copy
VARIABLE phase               \* "idle" or "saving": inside one update() call
VARIABLE savedBeforeReload   \* the concurrent save landed before the re-read
VARIABLE hostHoldsLock       \* the listing host's update holds the advisory lock
VARIABLE savedProfile        \* the saved currentApiConfigName
VARIABLE profileExtrasPersisted \* provider settings + mode-profile association persisted
VARIABLE launchAborted       \* TRUE when an unhandled save rejection killed the launch

Variables ==
    <<listed, savedMode, savedApproval, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock, savedProfile, profileExtrasPersisted, launchAborted>>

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
    /\ savedProfile = SavedProfile
    /\ profileExtrasPersisted = FALSE
    /\ launchAborted = FALSE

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
    /\ ~launchAborted
    /\ listed' = BuiltIn \union HostCustomModes
    /\ UNCHANGED <<savedMode, savedApproval, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock, savedProfile, profileExtrasPersisted, launchAborted>>

\* Another CLI process saves the user's value while the listing host runs.
\* Idle: it lands before the re-read (the supported ordering). Saving: it
\* lands in the residual re-read-to-save window. A cooperating writer
\* cannot save while the host holds the lock; the fallback race stays
\* reachable through the unlocked save.
ExternalSave ==
    /\ ~hostHoldsLock
    /\ diskOther' = SavedOther
    /\ savedBeforeReload' = (savedBeforeReload \/ (phase = "idle"))
    /\ UNCHANGED <<listed, savedMode, savedApproval, memOther, phase, hostHoldsLock, savedProfile, profileExtrasPersisted, launchAborted>>

\* One update() call starts and takes the lock. The merged save re-reads
\* the file under the lock; the pre-fix full-copy save keeps the startup copy.
UpdateStart ==
    /\ ~launchAborted
    /\ phase = "idle"
    /\ CustomModesSaved
    /\ phase' = "saving"
    /\ hostHoldsLock' = TRUE
    /\ memOther' = IF FullCopyRewrite THEN memOther ELSE diskOther
    /\ UNCHANGED <<listed, savedMode, savedApproval, diskOther, savedBeforeReload, savedProfile, profileExtrasPersisted, launchAborted>>

\* One update() call starts with a failed acquisition: the save runs
\* unlocked, so the fallback race stays reachable.
UpdateStartUnlocked ==
    /\ ~launchAborted
    /\ phase = "idle"
    /\ CustomModesSaved
    /\ phase' = "saving"
    /\ hostHoldsLock' = FALSE
    /\ memOther' = IF FullCopyRewrite THEN memOther ELSE diskOther
    /\ UNCHANGED <<listed, savedMode, savedApproval, diskOther, savedBeforeReload, savedProfile, profileExtrasPersisted, launchAborted>>

\* The same update() call commits and releases the lock: the merged save
\* writes the re-read copy, the pre-fix full-copy save the stale one.
UpdateSave ==
    /\ phase = "saving"
    /\ diskOther' = IF FullCopyRewrite THEN StaleOther ELSE memOther
    /\ phase' = "idle"
    /\ hostHoldsLock' = FALSE
    /\ UNCHANGED <<listed, savedMode, savedApproval, memOther, savedBeforeReload, savedProfile, profileExtrasPersisted, launchAborted>>

\* The same save fails: update() rejects, nothing lands on disk, and the
\* pending writes stay in memory for the next save. The pre-fix dispatch
\* dropped the rejected promise and the run died; the fix's catch keeps
\* the launch alive.
UpdateFail ==
    /\ phase = "saving"
    /\ launchAborted' = ~SaveFailureHandled
    /\ phase' = "idle"
    /\ hostHoldsLock' = FALSE
    /\ UNCHANGED <<listed, savedMode, savedApproval, diskOther, memOther, savedBeforeReload, savedProfile, profileExtrasPersisted>>

\* The webviewDidLaunch recovery: the saved profile name is missing from
\* the store, so the handler saves the first profile and activates it,
\* persisting provider settings and the mode-profile association. The
\* read-only listing host skips the chain; the guard fires before any
\* write in the chain starts, so a listing exit cannot turn a pending
\* write into a persisted one.
ProfileRecoveryWrite ==
    /\ ~launchAborted
    /\ ReadOnlyRecoveryWrite
    /\ SavedProfile \notin ListedProfiles
    /\ savedProfile' = RecoveryProfile
    /\ profileExtrasPersisted' = TRUE
    /\ UNCHANGED <<listed, savedMode, savedApproval, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock, launchAborted>>

\* The startup settings write touches the mode and approval keys.
SettingsWrite ==
    /\ ~launchAborted
    /\ SavedOverwrite
    /\ savedMode' = CliMode
    /\ savedApproval' = CliApproval
    /\ UNCHANGED <<listed, diskOther, memOther, phase, savedBeforeReload, hostHoldsLock, savedProfile, profileExtrasPersisted, launchAborted>>

Next ==
    \/ Listing
    \/ ExternalSave
    \/ UpdateStart
    \/ UpdateStartUnlocked
    \/ UpdateSave
    \/ UpdateFail
    \/ SettingsWrite
    \/ ProfileRecoveryWrite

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
    /\ savedProfile \in {SavedProfile, RecoveryProfile}
    /\ profileExtrasPersisted \in BOOLEAN
    /\ launchAborted \in BOOLEAN

\* Safety Rule 1: a listing shows every custom mode loaded from the real
\* storage. The guard reads "a listing was produced"; Init has none.
ListingShowsLoadedCustom == listed # {} => CustomSlugs \subseteq listed

\* Safety Rule 2: a listing must read persistent custom modes without saving
\* any setting. The saved mode and approval values stay as they were.
SavedSettingsPreserved == savedMode = SavedMode /\ savedApproval = SavedApproval

\* Safety Rule 3: a concurrent save that landed before the listing's re-read
\* survives the listing's save. The pre-fix full-copy save reverts it.
SupportedOrderingSurvives == savedBeforeReload => diskOther = SavedOther

\* Safety Rule 4: the listing host leaves the saved active profile as it
\* was. The recovery never rewrites currentApiConfigName and never persists
\* the recovery profile's provider settings and mode-profile association.
SavedProfilePreserved ==
    /\ savedProfile = SavedProfile
    /\ ~profileExtrasPersisted

\* Safety Rule 5: a failed customModes save during the launch never aborts
\* the launch; the listing still prints.
LaunchSurvivesSaveFailure == ~launchAborted

====
