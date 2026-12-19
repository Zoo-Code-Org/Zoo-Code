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
A mutation takes the local mutex and the host file lock. It checks the revision before supporting writes.
It reserves a new revision before the encrypted store. It publishes the local snapshot after acknowledgement.
A failed acknowledgement leaves the reservation. Other writers must reload or use explicit recovery.
Reset commits an empty snapshot before recovery cleanup.
If the active record is absent, initialization permits an empty seed only when all raw saved profiles are empty or contain only an ID. Configured, corrupt, or unreadable saved data keeps the shared write gate closed until complete profile selection. Same-name public API writes hold the mutation lock through the named save.

The protocol assumes cooperative locks and the supported local filesystem replacement protocol.
It does not provide one transaction across profile, mode, and active stores.
It does not prove live SSH or WSL behavior or power-loss durability.
The combined release gate must check activation, rollback, import, recovery, and reset.
The #3071 and #3072 public-entry-point changes remain external prerequisites.
PR #3090 is a review layer and has no cross-window arbitration. It must not merge or ship alone. Release requires bootstrap in #3091, domains in #3094, revision fencing in #3095, reset verification in #3096, and the combined gate in #3070.
Unbound or mismatched legacy MiMo keys remain recovery data until an exact match or explicit reset.

## Operation boundary

Callers declare an operation. ContextProxy checks its permission while holding the mutation fence.
The callback retains its existing one-use lifetime and waits for storage acknowledgement.

| Intent | Available or fresh record                       | Unavailable record                                                  |
| ------ | ----------------------------------------------- | ------------------------------------------------------------------- |
| edit   | Permit                                          | Reject                                                              |
| select | Permit                                          | Require a bound profile and no changes to its saved recovery values |
| save   | Permit                                          | Require a bound profile under a raw-absent name                     |
| create | Require a bound profile under a raw-absent name | Require the same                                                    |

Save permits an existing profile update. Create always requires a new raw name. Reset remains a separate operation.
Explicit selection uses selectProviderProfile. Ordinary activation and automatic restoration do not gain recovery permission.
Import asks the owner to select its profile and keeps the existing warning when the candidate is ineligible.
Named profiles and globals remain separate import phases.

### User-visible behavior

Normal saves and profile selection use the same controls. No new confirmation or automatic retry is added.
API requests with a target profile now check freshness before companion global settings are written.
A stale request reports the existing reload error and leaves those companion settings unchanged.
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

The OWASP source supports central checks at each protected operation. Here the rule controls recovery, not user access.

The encrypted store does not enforce fencing tokens. The filesystem lock must remain held until each store settles.
A lease alone cannot stop a paused writer after lock loss. Treat this as a platform assumption.

## Validation record

Snapshot: TLC passes in 336 states. Publication, mixed-credential, partial-named-save and unavailable-write faults fail in 7, 40, 11 and 12 states. Schema-invalid and invalid-lease faults fail in 13 and 5 states. The recovery model passes in 42 states. The namespace model passes in 688 states. All fault configs fail. These bounded results check the models only.
The CI repair passes the full core coverage lane (6,277 tests) and services coverage lane (6,805 tests). The schema-invalid write and restore tests also pass at their PR layer. Individual PR-prefix regressions pass.
The root core coverage lane passes 6,089 tests. The final stack passes 1,095 focused tests. Owned-process tests cover single and repeated interrupts, plus runner exit. They pass with persistent signal handlers and fail with one-shot handlers. Forced runner termination remains an OS limit. See the [Node signal contract](https://nodejs.org/api/process.html#signal-events).
Stack-wide validation and review are in progress. Do not release these drafts.

If revision metadata is lost before a new window starts, the window cannot identify an old encrypted namespace.
Reset publishes a new empty record. Unreachable encrypted records can remain in SecretStorage.
This reset contract guarantees unconfigured live and restarted readers. It does not promise physical erasure of unknown orphan records.

Startup can overlap a pending revision reservation. A mismatched or cached secret record loads no active provider. Ordinary saves are blocked. If a later revision or secret read differs from the startup read, explicit selections also require a window reload. If both reads stay the same, an explicit complete selection can replace the record as recovery. This is a deliberate availability limit: a shared read lock cannot force the VS Code secret cache to refresh. The revision guard must not accept a torn read or silently repair it.

Revision reads distinguish invalid content from failed I/O. Reset can repair invalid content. Failed I/O stops reset before it can replace an unknown domain. Named saves, rename, delete, profile selection and active or inactive upserts check metadata before supporting writes. Settings import and token updates use separate paths.
