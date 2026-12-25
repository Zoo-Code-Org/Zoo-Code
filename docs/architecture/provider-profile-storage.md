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

The storage domain combines the client identity with a namespace stored under the host storage root.
The host-local `zoo-active-provider.namespaces.json` file retains an immutable namespace binding for each client.
The per-client revision file holds the mutable freshness token. Its namespace field is a second identity copy.
Each active write binds its namespace before reserving a revision or writing the encrypted record.
The JSON writer merges new client bindings under its lock. It rejects changes to an existing binding.
A mutation takes the local mutex and the host file lock. It checks the revision before supporting writes.
It reserves a new revision before the encrypted store. It publishes the local snapshot after acknowledgement.
A failed acknowledgement leaves the reservation. Other writers must reload before an explicit selection or recovery write.
Reset commits an empty snapshot before recovery cleanup.
If the active record is absent, initialization permits an empty seed only when all raw saved profiles are empty or contain only an ID. Configured, corrupt, or unreadable saved data keeps the shared write gate closed until complete profile selection. Same-name public API writes hold the mutation lock through the named save.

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
It can create a missing default Gateway profile with model settings only. A failed profile list or seed does not block the session.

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
An unrecognized client must select a profile explicitly. This includes a changed machine identity on an established host.
Other clients' bindings remain unchanged. A new client uses a separate namespace and its own SecretStorage.
MiMo plaintext recovery data stays intact while the revision is missing.

A missing binding file can use a valid reservation to retain the same namespace on the next write.
Invalid binding content or failed binding I/O blocks writes and reset. Restore that metadata before retrying.
Bindings are read from host-local files. Cached globalState and SecretStorage values do not decide identity or freshness.
The writer uses one synchronous existence check under its lock only when creating a previously absent binding file.
This distinguishes a missing file from damaged content because its merge API uses null for both.

The single-file-loss guarantee requires at least one identity copy to survive.
Deleting all host metadata makes an old domain indistinguishable from a new host; it cannot recover that domain automatically.
Unshipped pre-binding records depend on their reservation until their next successful write creates the binding.
Reset does not erase records from other client identities or unknown orphan namespaces.

## Simplification basis

Keep one complete encrypted record instead of a per-field active mirror.
Derive field ownership from the shared schemas. Reuse the existing file lock and JSON writer.
Use change events for notification only. Read authoritative revision metadata before a mutation.

Sources:

- https://code.visualstudio.com/api/references/vscode-api#SecretStorage
- https://code.visualstudio.com/api/advanced-topics/remote-extensions#persisting-extension-data-or-state
- https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html

The OWASP source supports central checks at each protected operation. Here the rule controls recovery, not user access.

The encrypted store does not enforce fencing tokens. The filesystem lock must remain held until each store settles.
A lease alone cannot stop a paused writer after lock loss. Treat this as a platform assumption.

## Validation record

Snapshot: TLC passes in 336 states. Publication, mixed-credential, partial-named-save and unavailable-write faults fail in 7, 40, 11 and 12 states. Schema-invalid and invalid-lease faults fail in 13 and 5 states. The recovery model passes in 42 states. The namespace model passes in 992 states. All fault configs fail. These bounded results check the models only.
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
