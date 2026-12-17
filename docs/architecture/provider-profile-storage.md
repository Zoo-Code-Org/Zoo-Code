# Provider profile storage milestone

Parent: #3070. PR #2990 stays paused.

## Proposed combined protocol

The active record contains version 1, a revision identifier, and complete profile values with the selected name.
Indexing and image settings keep their global ownership. Named profiles remain a separate encrypted store.
The active record is the authority for requests. Legacy per-field settings are recovery sources only.

The storage domain combines the client identity with a namespace stored under the host storage root.
A mutation takes the local mutex and the host file lock. It checks the revision before supporting writes.
It reserves a new revision before the encrypted store. It publishes the local snapshot after acknowledgement.
A failed acknowledgement leaves the reservation. Other writers must reload or use explicit recovery.
Reset commits an empty snapshot before recovery cleanup.

The protocol assumes cooperative locks and the supported local filesystem replacement protocol.
It does not provide one transaction across profile, mode, and active stores.
It does not prove live SSH or WSL behavior or power-loss durability.
The combined release gate must check activation, rollback, import, recovery, and reset.
The #3071 and #3072 public-entry-point changes remain external prerequisites.

## Simplification basis

Keep one complete encrypted record instead of a per-field active mirror.
Derive field ownership from the shared schemas. Reuse the existing file lock and JSON writer.
Use change events for notification only. Read authoritative revision metadata before a mutation.

Sources:

- https://code.visualstudio.com/api/references/vscode-api#SecretStorage
- https://code.visualstudio.com/api/advanced-topics/remote-extensions#persisting-extension-data-or-state
- https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html

The encrypted store does not enforce fencing tokens. The filesystem lock must remain held until each store settles.
A lease alone cannot stop a paused writer after lock loss. Treat this as a platform assumption.

## Validation record

Snapshot: 14 finite-domain production cases pass. TLC passes in 18 states.
The early-publication fault fails in 5 states. This bounded result checks the model only.
Stack-wide validation and review are in progress. Do not release these drafts.
