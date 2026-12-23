---- MODULE PoeModelDiscovery ----
(* PR #3016: requestRouterModels reads Poe form fields or a saved profile.
   Expect one handler configuration and one options pair from the same source. *)
(* Before review: expect no saved key to reach an edited form URL.
   Review added refresh and empty saved URL test cases. No new defect found. *)
(* ProviderSecretGate models secret availability, not form pair selection.
   This model checks boundary values. Network and SDK behavior are contracts. *)
(* #3016 review ratchet: covered 1 (snapshot); added 2 (empty URL, handler sink).
   Gaps 4: refresh order, provider fallback, shared store, TypeScript imports. *)
(* The model does not express these four gaps. The current-main merge found
   the import gap. One spec finding corrected the Unfixed.cfg URL constant. *)
(* Cost: about 25 minutes. Fixed config: 36 states pass. Five faults fail.
   Tests: 541 pass across five suites. The unfixed handler fails properties. *)
(* Functions: requestRouterModels, handlerFor, flushModels, getModels. *)
(* Failures: mixed form and saved values, or a request with an empty form key. *)
CONSTANTS SnapshotPair, HandlerPair, RespectEmptyKey, NormalizeUrl
VARIABLE input
Init == input \in [formKey : {"unset", "", "new-key"},
                  formUrl : {"unset", "", "new-url"},
                  savedKey : {"", "saved-key"}, savedUrl : {"", "saved-url"}]
Next == UNCHANGED input
HasForm == input.formKey # "unset" \/ input.formUrl # "unset"
FormKey == IF input.formKey = "unset" THEN "" ELSE input.formKey
FormUrl == IF input.formUrl = "unset" THEN "" ELSE input.formUrl
Key == IF ~SnapshotPair THEN
           IF input.savedKey # "" THEN input.savedKey ELSE FormKey
       ELSE IF HasForm /\ (RespectEmptyKey \/ FormKey # "")
            THEN FormKey ELSE input.savedKey
Url == IF SnapshotPair THEN (IF HasForm THEN FormUrl ELSE input.savedUrl)
       ELSE IF input.savedUrl # "" THEN input.savedUrl ELSE FormUrl
Request == Key # ""
Normalized(u) == IF u = "" THEN "default" ELSE u
Options == [key |-> Key, url |-> IF NormalizeUrl THEN Normalized(Url) ELSE Url]
Handler == IF HandlerPair THEN Options
           ELSE [key |-> input.savedKey, url |-> Normalized(input.savedUrl)]
Sinks == IF Request THEN {Options, Handler} ELSE {}
FormRequestUsesOnlyForm == HasForm => \A sink \in Sinks :
    /\ sink.key = input.formKey
    /\ sink.url = IF input.formUrl = "new-url" THEN "new-url" ELSE "default"
SavedRequestUsesOnlySaved == ~HasForm => \A sink \in Sinks :
    /\ sink.key = input.savedKey
    /\ sink.url = IF input.savedUrl = "saved-url" THEN "saved-url" ELSE "default"
EmptyFormKeyDoesNotRequest == HasForm /\ FormKey = "" => ~Request
====
