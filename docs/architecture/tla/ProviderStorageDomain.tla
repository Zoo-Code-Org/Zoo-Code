---- MODULE ProviderStorageDomain ----
(* PR #2990 ratchet. Source: a client can share SecretStorage across hosts.
   Sink: each host reloads the active record protected by its own file lock.
   Failure: one host overwrites a global secret while another keeps its old
   file revision, so the other host cannot reload its acknowledged profile.
   Expected: a single global key fails. A UUID namespace in the existing
   revision file scopes the encrypted key to its storage domain.
   A domain is one client identity and host storage root. Separate clients
   can share a host root, so revision-file paths also include client identity.
   Legacy active records in this unmerged PR have not shipped. Published
   legacy saved profiles remain the bootstrap source, without split fields.
   The model abstracts namespace creation and I/O outcomes; ProviderRevision
   checks reservation, failed stores, and delayed visibility. It is not code.
   Results: base passes (15 states); global-key sabotage fails (14 states).
   Two-root/shared-client and one-root/two-client real-file tests pass.
   They replay the API/storage boundary, not a real WSL or SSH runtime.
   Cost: about 20 minutes for source checks, model, and real-file tests.
*)
CONSTANT ScopedKey
Domains == {"local-client-a","remote-client-a","remote-client-b"}
Keys == Domains \cup {"global"}
Key(d) == IF ScopedKey THEN d ELSE "global"
VARIABLES files, secrets, written, reloaded, reloadSafe
vars == <<files,secrets,written,reloaded,reloadSafe>>
Init == /\ files = [d \in Domains |-> "initial"]
        /\ secrets = [k \in Keys |-> "initial"]
        /\ written = {} /\ reloaded = {} /\ reloadSafe = TRUE
Write(d) == /\ d \notin written
            /\ files' = [files EXCEPT ![d] = d]
            /\ secrets' = [secrets EXCEPT ![Key(d)] = d]
            /\ written' = written \cup {d}
            /\ UNCHANGED <<reloaded,reloadSafe>>
Reload(d) == /\ written = Domains /\ d \notin reloaded
             /\ reloaded' = reloaded \cup {d}
             /\ reloadSafe' = (reloadSafe /\ secrets[Key(d)] = files[d])
             /\ UNCHANGED <<files,secrets,written>>
Next == \E d \in Domains : Write(d) \/ Reload(d)
OwnAcknowledgedRecordReloads == reloadSafe
Spec == Init /\ [][Next]_vars
====
