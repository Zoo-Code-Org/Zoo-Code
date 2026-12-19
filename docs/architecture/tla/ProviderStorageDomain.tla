---- MODULE ProviderStorageDomain ----
(* Review #3094: unset namespace and failed reservations/stores have real-file regressions.
   Expected: no unscoped credential read, no publication on failure, and no reservation rollback.
   Reservation outcomes remain oracles here; ProviderRevision checks their ordering in the next layer.
   The read-accessibility invariant also covers a known-namespace reset; the targeted test leaves namespace and file unchanged.
   Cost: five regression inputs; no new model state or production finding.
   Domain read ratchet: an I/O failure must not allocate a new namespace.
   Reset read accessibility is an oracle, separate from corrupt JSON content.
   Claude ratchet #3094: added lost-memory input and namespace recovery on reset.
   Expected: a failed delete or a temporary read error must not lose the cleanup key.
   Real-file retry and read-error tests replay these failures. Unknown corrupt
   metadata with no known namespace cannot identify an old encrypted record.
   Review ratchet #3094 comment-7815223501: added namespaced reset invariant.
   Expected: skipping the domain secret deletion keeps credentials after reset.
   Damaged metadata is an I/O oracle; real-file tests check initialization and reset.
   Cost: one action and one domain set; this models the known review finding.
   PR #2990 ratchet. Source: a client can share SecretStorage across hosts.
   Sink: each host reloads the active record protected by its own file lock.
   Failure: one host overwrites a global secret while another keeps its old
   file revision, so the other host cannot reload its acknowledged profile.
   Expected: a single global key fails. A UUID namespace in the existing
   revision file scopes the encrypted key to its storage domain.
   A domain is one client identity and host storage root. Separate clients
   can share a host root, so revision-file paths also include client identity.
   Legacy active records in this unmerged PR have not shipped. Published
   legacy saved profiles remain the bootstrap source, without split fields.
   The model abstracts namespace creation and I/O outcomes; the later ProviderRevision
   model checks reservation, failed stores, and delayed visibility. It is not code.
   Results: base688; global-key122, lost-namespace145, skip-reset112 and unreadable-reset94 faults fail.
   Two-root/shared-client and one-root/two-client real-file tests pass.
   They replay the API/storage boundary, not a real WSL or SSH runtime.
   Cost: about 20 minutes for source checks, model, and real-file tests.
*)
CONSTANTS ScopedKey, ResetDeletes, RecoverNamespace, FailOnUnreadable
Domains == {"local-client-a","remote-client-a","remote-client-b"}
Keys == Domains \cup {"global"}
Key(d) == IF ScopedKey THEN d ELSE "global"
VARIABLES files, secrets, written, reloaded, reloadSafe, resetDomains, lostNamespace, resetReadable
vars == <<files,secrets,written,reloaded,reloadSafe,resetDomains,lostNamespace,resetReadable>>
Init == /\ resetReadable \in BOOLEAN /\ files = [d \in Domains |-> "initial"]
        /\ secrets = [k \in Keys |-> "initial"]
        /\ written = {} /\ reloaded = {} /\ reloadSafe = TRUE /\ resetDomains = {} /\ lostNamespace = {}
Write(d) == /\ d \notin written
            /\ files' = [files EXCEPT ![d] = d]
            /\ secrets' = [secrets EXCEPT ![Key(d)] = d]
            /\ written' = written \cup {d}
            /\ UNCHANGED <<reloaded,reloadSafe,resetDomains,lostNamespace,resetReadable>>
Reload(d) == /\ written = Domains /\ d \notin reloaded
             /\ reloaded' = reloaded \cup {d}
             /\ reloadSafe' = (reloadSafe /\ secrets[Key(d)] = files[d])
             /\ UNCHANGED <<files,secrets,written,resetDomains,lostNamespace,resetReadable>>
Reset(d) == /\ (resetReadable \/ ~FailOnUnreadable) /\ written = Domains /\ d \notin resetDomains
            /\ resetDomains' = resetDomains \cup {d}
            /\ files' = [files EXCEPT ![d] = "initial"]
            /\ secrets' = IF ResetDeletes /\ (d \notin lostNamespace \/ RecoverNamespace) THEN [secrets EXCEPT ![Key(d)] = "initial"] ELSE secrets
            /\ UNCHANGED <<written,reloaded,reloadSafe,lostNamespace,resetReadable>>
UnavailableMetadataBlocksReset == resetDomains # {} => resetReadable
ResetRemovesCredentials == \A d \in resetDomains : secrets[Key(d)] = "initial"
ForgetNamespace(d) == /\ d \notin lostNamespace
                      /\ lostNamespace' = lostNamespace \cup {d}
                      /\ UNCHANGED <<files,secrets,written,reloaded,reloadSafe,resetDomains,resetReadable>>
Next == \E d \in Domains : Write(d) \/ Reload(d) \/ Reset(d) \/ ForgetNamespace(d)
OwnAcknowledgedRecordReloads == reloadSafe
Spec == Init /\ [][Next]_vars
====
