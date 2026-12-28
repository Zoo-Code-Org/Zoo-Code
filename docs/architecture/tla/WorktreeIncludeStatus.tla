---- MODULE WorktreeIncludeStatus ----
(* PR #2987 review6402101757: webview status polls enter getStatus.
   Sink: one metadata read per key. Pattern text is read by the draft action. *)
(* This submodel follows the review. Expect duplicate reads, background pattern
   reads and a retained completed request to violate the three invariants. *)
(* Source and read completion are abstract events. Read results are an oracle.
   Scope: two requests for one directory/options key. Real tests check keys. *)
(* Cost: about 20 minutes including code and tests. This is a review ratchet,
   not an independent prediction or proof of filesystem behavior.
   Base: 5 states pass. Three faults fail. Five real status tests fail
   before the fix and pass after it. The model finds no new defect.
   Initial semantic validation lacked Naturals; no model result was valid then. *)
(* Review6402101757: covered=0, added=1, gap=2. Background reads are added.
   Lost and stale replies are gaps here; the command has no reply protocol. *)
EXTENDS Naturals
CONSTANTS RequestLimit, DuplicateRead, ReadPatterns, KeepCompleted
VARIABLES active, pending, sent, phase, patternsRead
vars == <<active, pending, sent, phase, patternsRead>>
Init == /\ active = 0 /\ pending = FALSE /\ sent = 0
        /\ phase = "idle" /\ patternsRead = FALSE
Request == /\ sent < RequestLimit /\ sent' = sent + 1 /\ phase' = "pending"
           /\ active' = IF ~pending \/ DuplicateRead THEN active + 1 ELSE active
           /\ pending' = TRUE /\ patternsRead' = (patternsRead \/ ReadPatterns)
Finish == /\ active > 0 /\ active' = active - 1 /\ phase' = "done"
          /\ pending' = KeepCompleted /\ UNCHANGED <<sent, patternsRead>>
Next == Request \/ Finish
OneReadPerKey == active <= 1
MetadataOmitsPatterns == ~patternsRead
CompletedReadReleased == phase = "done" => ~pending
====
