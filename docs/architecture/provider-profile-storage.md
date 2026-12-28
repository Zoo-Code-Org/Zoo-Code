# Provider profile storage milestone

Parent: #3070. PR #2990 stays paused.

## Proposed combined protocol

The active record contains version 1, a revision identifier, and complete profile values with the selected name.
Indexing and image settings keep their global ownership. Named profiles remain a separate encrypted store.
The active record is the authority for requests. Legacy per-field settings are recovery sources only.
Ordinary saves and cloud sync cannot create a name over schema-hidden recovery data. Explicit import replacement and deletion remain separate operations.

Replacement eligibility is one shared rule at the active write boundary.
A loaded record or a fresh empty installation can accept an empty profile.
An unavailable record requires a profile with an explicit provider. A provider without a key can be valid.
The API checks eligibility before global writes. The locked commit checks it again before the active write.
Import keeps saved profiles but skips an ineligible activation and returns a warning.
The notification reports a warning count. The full warning appears in the Developer Tools console.
Imported globals exclude provider fields. The selected profile owns shared-schema values such as rateLimitSeconds.
Existing raw-name and unchanged-target checks still protect saved recovery copies.
Creating a new name with an explicit provider is permitted recovery when the raw name is absent.
An explicit save can also fill a raw profile slot that is empty or contains only a string ID.
Configured, credential-bearing, malformed and unreadable slots remain protected.

The storage domain combines the client identity with a namespace stored under the host storage root.
The host-local `zoo-active-provider.namespaces.json` file retains an immutable namespace binding for each client.
The per-client revision file holds the mutable freshness token. Its namespace field is a second identity copy.
Each active write binds its namespace before reserving a revision or writing the encrypted record.
The JSON writer merges new client bindings under its lock. It rejects changes to an existing binding.
A mutation takes the local mutex and a host operation lock. It checks the revision before supporting writes.
The active commit takes a separate host lock for its freshness check, reservation and encrypted store.
Reset releases the active lock after the empty record is acknowledged. It then takes the operation lock for cleanup.
A pending supporting write in a peer window cannot block that empty commit. Cleanup waits for the pending operation.
If that lock stays unavailable beyond its retry limit, reset reports ProviderSettingsResetCleanupError.
The empty record remains committed, but stored settings can remain. Run reset again to retry cleanup.
Same-window reset waits for the local mutation callback to settle. The empty commit does not clear another window's loaded credentials.
Named-profile reset uses the same operation lock. Reset never holds the active lock while waiting for that lock.
It reserves a new revision before the encrypted store. It publishes the local snapshot after acknowledgement.
A failed acknowledgement leaves the reservation. Other writers must reload before an explicit selection or recovery write.
Reset commits an empty snapshot before recovery cleanup.
If the active record is absent, initialization permits an empty seed only when all raw saved profiles are empty or contain only an ID. Configured, corrupt, or unreadable saved data keeps the shared write gate closed until complete profile selection. Same-name public API writes hold the operation lock through the named save, while active commits use the separate active lock.

The protocol assumes cooperative locks and the supported local filesystem replacement protocol.
It does not provide one transaction across profile, mode, and active stores.
It does not prove live SSH or WSL behavior or power-loss durability.
The combined release gate must check activation, rollback, import, recovery, and reset.
The #3071 and #3072 public-entry-point changes remain external prerequisites.
PR #3090 is a review layer and has no cross-window arbitration. It must not merge or ship alone. Release requires bootstrap in #3091, domains in #3094, revision fencing in #3095, reset verification in #3096, and the combined gate in #3070.
Unbound or mismatched legacy MiMo keys remain recovery data until an exact match or explicit reset.

## Managed Zoo connections

Zoo Gateway and Zoo Pass use the Zoo auth service for their session and environment.
Each request reads the current session. Each provider keeps its own service path and model setting.
Sign-in does not copy connection fields into existing saved profiles, the active record or tasks.
Sign-in publishes the credentials-ready notification so the webview can refresh Gateway and Pass model catalogs.
It does not list or save profiles. Sign-in no longer creates a saved Gateway preset. Existing profiles remain.

The `ZOO_CODE_BASE_URL` environment variable selects the Zoo environment. Reload the extension after changing it.
The provider schema removes the stored Gateway URL, as established by #3000. Requests use the configured Zoo environment.
Both managed providers ignore profile custom headers. Use a compatible generic provider for a custom server.
Before the first managed session, a legacy profile token remains a fallback.
A managed session takes priority; explicit sign-out blocks legacy fallback.
An existing handler rejects a changed session if it still points to the previous environment.
Model discovery uses the same managed environment and remains scoped to the current session.

This removes derived connection copies and their repair ordering. It does not change reset or revision checks.
The [Azure data ownership guidance](https://learn.microsoft.com/en-us/azure/architecture/microservices/design/data-considerations)
explains the consistency cost of duplicated data. Here one local auth service supplies connection state directly.
The [Fowler YAGNI guidance](https://martinfowler.com/bliki/Yagni.html) supports removing flexibility that the chosen product contract does not need.
Custom endpoint support is a deliberate compatibility change, not a claim that the old behavior was unused.

## Lost domain metadata

A missing revision in an established host is unavailable storage, not a new installation.
Startup does not activate legacy credentials in that state. Ordinary saves remain blocked.
Explicit complete profile selection or reset can reserve a new revision before changing the active record.
A known client keeps its namespace, so reset can clear the correct scoped record.
An unrecognized client must explicitly select a profile or save a bound provider into a new or empty slot.
This includes a changed machine identity on an established host.
Other clients' bindings remain unchanged. A new client uses a separate namespace and its own SecretStorage.
MiMo plaintext recovery data stays intact while the revision is missing.

A missing binding file can use a valid reservation to retain the same namespace on the next write.
Invalid binding content, conflicting readable identities, or failed binding I/O blocks writes and reset.
Restore that metadata before retrying.
Bindings are read from host-local files. Cached globalState and SecretStorage values do not decide identity or freshness.
The writer uses one synchronous existence check under its lock only when creating a previously absent binding file.
This distinguishes a missing file from damaged content because its merge API uses null for both.

The single-file-loss guarantee requires at least one identity copy to survive.
Deleting all host metadata makes an old domain indistinguishable from a new host; it cannot recover that domain automatically.
Unshipped pre-binding records depend on their reservation until their next successful write creates the binding.
Reset does not erase records from other client identities or unknown orphan namespaces.

## Operation boundary

Callers declare an operation. ContextProxy checks its permission while holding the mutation fence.
The callback retains its existing one-use lifetime and waits for storage acknowledgement.

| Intent | Available or fresh record                       | Unavailable record                                                                                        |
| ------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| edit   | Permit                                          | Reject                                                                                                    |
| select | Permit                                          | Require a bound profile and no changes to its saved recovery values                                       |
| save   | Permit                                          | Require a bound profile under a raw-absent name, or a raw slot that is empty or contains only a string ID |
| create | Require a bound profile under a raw-absent name | Require the same                                                                                          |

Save permits an existing profile update. Create always requires a new raw name. Reset remains a separate operation.
Explicit selection uses selectProviderProfile. Ordinary activation and automatic restoration do not gain recovery permission.
Import asks the owner to select its profile and keeps the existing warning when the candidate is ineligible.
Named profiles and globals remain separate import phases.

### Configuration request preparation

API requests that change provider values or switch profiles prepare their operation under the operation lock.
The prepared operation contains its resolved target, typed intent and execution callback.
The owner checks freshness before preparation and checks the resulting intent.
It checks freshness again after preparation, before supporting writes. A peer can publish a revision during a read.
The commit retains its second freshness check and one-use callback lifetime.
Read-only target preparation and eligibility checks share one five-second deadline.
If it expires, the request reports a reload error. A later lookup result cannot run the operation callback.
Reset uses the existing recovery policy for actual active stores and later cleanup.
A peer-window reset does not wait for the lookup deadline before it commits the empty record.
Started active stores retain the active lock. Supporting callback stores retain only the operation lock until work settles.
Freshness metadata and legacy MiMo migration inside a commit retain their existing active-lock availability limits.
Peer-window pending callbacks block cleanup, but they do not block the empty active commit.
Same-window callbacks keep the local mutex until they settle.
An abandoned named read can retain that window's profile-manager mutex until it settles.
Reload after a timeout. Otherwise, a later manager-backed callback can wait on that mutex.
A request with no profile name uses the current profile observed under the operation lock.
Zoo sign-in does not enter this mutation queue. Managed requests read the auth service directly.
A named request uses the saved target observed there, not a target read before waiting.
This removes the pre-lock branch and target observations from provider updates.

A companion-only request that repeats the current name keeps its independent global writes.
If another local operation selects a different profile while it waits, its name-only patch must reject.
It cannot relabel the newly selected profile without supplying a complete selection.
Task configurations with only a profile name use the existing complete profile-selection command.
A missing target rejects without a name-only relabel. Inline provider patches keep their supplied name.
Requested task profile selection completes before VS Code global command-policy writes.
A named task start retains the selected profile snapshot. If validation observes another selection or changed credentials,
it rejects before task eviction. After handoff, the task keeps the checked settings and profile identity together.
Task setup selects global settings with no existing task as its target. It does not change the running task handler or sticky profile.
The common creation path checks setup and the organization allowlist before it evicts the incumbent.
The API adapter leaves that handoff to the common path. Direct profile selection still updates its current or matching task.

Task publication and reset share the [task admission contract](./task-lifecycle-target-architecture.md#task-admission-contract-3112).
All publication entries use shared-context admission before parent locks. Nested installations call private bodies.
Closing a view starts its current task abort before the shared admission drain.
The creation callback marks late installations aborted before publication. Final provider teardown drains the captured task even if reset removed it from the registry.
A stalled peer can delay final provider teardown, but it cannot keep the closing view's current task running.
Confirmed reset belongs to the settings context and continues if its initiating view closes.
Task publication keeps its view lifetime check. Aborted tasks skip provider preparation before I/O starts.
After the empty record is acknowledged, reset requests abort in every matching current task. It then clears task views through the existing serial eviction path.
Eviction records an active delegated child as interrupted and keeps the parent link.
If that write fails, a notification tells the user to reopen the child and finish or cancel it.
Reset still clears the other views. Another reset cannot retry interruption for a task already removed. Cancellation restoration checks the exact Task instance after admission.

After view admission, a stale or stopped child return throws `AskIgnoredError`. A disposed provider rejects admission earlier with its existing generic error. Both paths keep the saved completion. If the parent still awaits the child, that action remains available for replay after the child is reopened. File-error handling is unchanged.
Named starts compare active-profile values after asynchronous state reads and before eviction.
Indexing credentials are global and do not change named-start eligibility.

Task setup is not one transaction across profile storage, extension state and VS Code settings.
All non-provider settings and custom-mode writes follow successful eviction.
The replacement then reads its constructor settings, while its checked provider snapshot stays fixed.
New-task profile selection does not change a shared mode mapping during preparation.
If a command-policy write fails, no task is created and the incumbent remains evicted.
The selected profile and acknowledged settings stay in effect.
A refreshed organization policy can also reject the replacement after eviction, even when settings writes succeed.
The final policy check stays authoritative. It does not restore an incumbent that the new policy might disallow.
The error tells the caller to check command settings before retrying. The flow does not restore an old snapshot over a newer change.
If import activation cannot acquire its lock, the import keeps its saved profiles and returns a warning.
Other activation errors still fail the import. A stale view still requires a reload.
Same-profile provider changes retain inactive-provider values in the active record. Named profiles retain their existing normalization.
Global values acknowledged before that rejection can remain saved.

Profile activation resolves a name or ID from one manager-locked load before it stores the selected name.
Startup caches indexing and image secrets plus the MiMo recovery read.
It does not populate a second cache of unused active-provider per-field credentials.
The per-field secret reads fall from 37 to 9 per initialization, excluding active and saved-profile record reads.
The MiMo failed-read guard remains. No wall-clock performance claim is made.

The internal replacement wrapper has no production caller and is removed.
Tests select complete profiles through the production mutation fence.
Both production loaders supply their scoped key explicitly; no implicit unscoped lookup is needed.
Namespace recovery and published legacy-profile compatibility remain unchanged.

### User-visible behavior

Normal saves and profile selection use the same controls. No new confirmation or automatic retry is added.
API profile switches and edits to provider values check freshness before companion global settings are written.
When preflight rejects a stale request, it reports the reload error before any companion settings change.
A peer can change the revision after preflight. If the final freshness check rejects, acknowledged companion settings remain saved.
A same-profile request that changes only companion settings writes them outside that preflight.
If it also repeats the current profile name, that name write checks freshness.
The request can fail while companion settings remain saved.
Freshness errors can precede candidate errors when storage cannot be verified. Reload remains the required action.
Import can still save profiles without activating them. The warning count and console details remain.
Reset keeps its acknowledged empty record before cleanup. Automatic restoration must not revive that record.
Task restoration and authentication compatibility remain caller contracts outside this refactor.

## Simplification basis

Keep one complete encrypted record instead of a per-field active mirror.
Derive field ownership from the shared schemas. Reuse the existing file lock and JSON writer.
Use change events for notification only. Read authoritative revision metadata before a mutation.

Sources:

- https://code.visualstudio.com/api/references/vscode-api#SecretStorage
- https://code.visualstudio.com/api/advanced-topics/remote-extensions#persisting-extension-data-or-state
- https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- https://refactoring.com/catalog/removeFlagArgument.html
- https://martinfowler.com/bliki/TellDontAsk.html
- https://cwe.mitre.org/data/definitions/367.html
- https://martinfowler.com/books/refactoring.html

The CWE source supports locking before state-dependent checks and keeping the check with its use.
The refactoring source supports small changes with a working test baseline.
The OWASP source supports central checks at each protected operation. Here the rule controls recovery, not user access.

The encrypted store does not enforce fencing tokens. The filesystem lock must remain held until each store settles.
A lease alone cannot stop a paused writer after lock loss. Treat this as a platform assumption.

## Validation record

The earlier #3112 gate retained API resolution, recovery permission and reset ordering. ApiConfiguration passed in 282 states with 35 fault configurations, ProviderRecovery in 152 with five, and ProviderReset in 108 with 11. All 51 fault configurations failed as expected in that gate. ActiveProviderStorage passes in 336 states and ProviderRevision in 1011; all nine of their fault configurations fail. These bounded models do not prove the complete caller system. The named-cleanup regression rejects removal of the manager operation fence.

Snapshot: TLC passes in 336 states. Publication, mixed-credential, partial-named-save and unavailable-write faults fail in 7, 40, 11 and 12 states. Schema-invalid and invalid-lease faults fail in 13 and 5 states. The recovery model passes in 152 states in the combined candidate (72 in #3094). The namespace model passes in 992 states. All fault configs fail. These bounded results check the models only.
The CI repair passes the full core coverage lane (6,277 tests) and services coverage lane (6,805 tests). The schema-invalid write and restore tests also pass at their PR layer. Individual PR-prefix regressions pass.
The root core coverage lane passes 6,089 tests. The final stack passes 1,095 focused tests. Owned-process tests cover single and repeated interrupts, plus runner exit. They pass with persistent signal handlers and fail with one-shot handlers. Forced runner termination remains an OS limit. See the [Node signal contract](https://nodejs.org/api/process.html#signal-events).
Stack-wide validation and review are in progress. Do not release these drafts.

### Caller handling after a freshness conflict

A stale window must reload before selecting or changing a provider profile. OAuth callbacks and settings import check freshness before side effects; their later mutations still check under the write fences. This preflight does not reserve a transaction across network, named-profile, mode and active stores.
Automatic mode restoration keeps the current provider and reports the reload instruction when the revision conflicts. The mode itself stays saved and the operation succeeds. Model updates do not try to restore a profile when their supporting-write callback was never admitted.

Reset cleanup is not one transaction with the empty active commit. A fresh peer can explicitly select a saved profile after that commit. A profile saved before named-profile cleanup completes can be deleted by that cleanup. The reset does not revoke credentials already loaded by other windows. This limit is separate from stale startup seeding, which must not restore old credentials automatically.
If both identity copies are lost, a new window cannot identify its previous namespace.
With a retained binding, reset publishes its empty record in the original namespace.
Unreachable records from other client identities can remain in SecretStorage.
Reset clears the resetting window and new windows. Other open windows keep their loaded settings until reload.
Their active-record writes and the first-profile seed must pass the revision check. Reset does not promise physical erasure of unknown orphan records.

Startup can overlap a pending revision reservation. A mismatched or cached secret record loads no active provider. Ordinary saves are blocked. If a later revision or secret read differs from the startup read, explicit selections also require a window reload. If both reads stay the same, an explicit complete selection can replace the record as recovery. This is a deliberate availability limit: a shared read lock cannot force the VS Code secret cache to refresh. The revision guard must not accept a torn read or silently repair it.

Revision reads distinguish invalid content from failed I/O. Reset can repair invalid revision content. Invalid namespace bindings or failed I/O stop reset before it can replace an unknown domain. Named saves, rename, delete, profile selection and active or inactive upserts check metadata before supporting writes. Settings import and token updates use separate paths.

Reset uses two host fences. It stores the empty active record before it waits for supporting operations. Cleanup waits for those operations and their started stores to settle. An actual active store keeps its active fence until it settles. This order does not revoke credentials already loaded in another window.

A supporting profile or mode write can succeed before the active commit fails. A peer direct write can advance the revision in that gap, or an active lock can outlast normal retries. The operation reports failure. Supporting data can remain saved, but the failed commit must not overwrite the newer active record. Reload before retrying or explicitly selecting the saved profile. This is an accepted multi-store limit, not an atomic transaction.

### Reset during a stalled profile lookup

The #3112 lock-wait correction extends ProviderReset with a finite pending read or write owner.
The base passes in 108 states. All 11 fault configurations fail as expected.
Two real-file API cases fail before the fix when reset exhausts its short lock retry budget.
They pass with the lookup deadline and recovery wait. Late lookup completion leaves the empty record unchanged.
Focused owner tests cover lookup success, rejection, late results, timer cleanup and pending-store exclusion.
The model assumes fair deadline and lock-acquisition actions. It does not prove time bounds or operating-system fairness.
The real-file tests check the configured deadline and retry relationship. Other storage waits remain outside this guarantee.

Task-originated delegation and completion carry the approving Task object. The admitted transitions check the same live instance before their history reads or writes. Both tools save pending actions before admission. AttemptCompletionTool can also read history before admission. A history ID or durable action ID does not identify a runtime incarnation. Callers without an explicit origin bind the current Task when they submit the request. A same-ID origin mismatch rejects as a superseded ask, rather than returning false and clearing a replacement's action. No persisted generation or extra queue is added.

This uses the distinction between an operation's runtime reference and its durable name. The same distinction is described in the [Akka actor reference documentation](https://doc.akka.io/libraries/akka-core/current/general/addressing.html?language=java): a replacement at the same address has a different reference. Zoo Code uses its existing Task objects for this check.

### Custom-mode cache invalidation

Each cache clear invalidates pending publication from `getCustomModes`. That method checks the version before its global-state write and after acknowledgement.
Watcher publications and caller writes after a returned snapshot are outside this guarantee. Watcher publications do not check that generation.
A read already in flight can return its earlier result to its original caller. It cannot refill an invalidated cache or start a stale global-state write.
The local Memento value changes when update is called. The acknowledgement can finish later.
This rule covers one manager in one extension host. [VS Code maintainer explanation](https://github.com/microsoft/vscode/issues/137132).
