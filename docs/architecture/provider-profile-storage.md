# Provider profile storage milestone

Parent: #3070. PR #2990 stays paused.

## Proposed combined protocol

The active record contains version 1, a revision identifier, and complete profile values with the selected name.
Indexing and image settings keep their global ownership. Named profiles remain a separate encrypted store.
The active record is the authority for requests. Legacy per-field settings are recovery sources only.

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

The protocol assumes cooperative locks and the supported local filesystem replacement protocol.
It does not provide one transaction across profile, mode, and active stores.
It does not prove live SSH or WSL behavior or power-loss durability.
The combined release gate must check activation, rollback, import, recovery, and reset.
The #3071 and #3072 public-entry-point changes remain external prerequisites.
Unbound or mismatched legacy MiMo keys remain recovery data until an exact match or explicit reset.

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

Snapshot: 14 finite-domain production cases pass. TLC passes in 18 states.
The early-publication fault fails in 5 states. This bounded result checks the model only.
Stack-wide validation and review are in progress. Do not release these drafts.

### Caller handling after a freshness conflict

A stale window must reload before selecting or changing a provider profile. OAuth callbacks and settings import check freshness before side effects; their later mutations still check under the write fences. This preflight does not reserve a transaction across network, named-profile, mode and active stores.
Automatic mode restoration keeps the current provider and reports the reload instruction when the revision conflicts. The mode itself stays saved and the operation succeeds. Model updates do not try to restore a profile when their supporting-write callback was never admitted.

Reset cleanup is not one transaction with the empty active commit. A fresh peer can explicitly select a saved profile after that commit. A profile saved before named-profile cleanup completes can be deleted by that cleanup. The reset does not revoke credentials already loaded by other windows. This limit is separate from stale startup seeding, which must not restore old credentials automatically.
