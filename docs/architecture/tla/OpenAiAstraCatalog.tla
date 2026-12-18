---- MODULE OpenAiAstraCatalog ----
\* Source: openAiNativeModels and openAiCodexModels. Sink: each handler's getModel and createMessage.
\* Failure: an Astra selection loses priority prices, long-context tiers, or its context window.
\* Invariant: each catalog entry retains its route's contract.
\* Expected: no new code failure. Static fixtures replace the artificial read transition.
\* Timing: the review was read before the first invariants. No independent pre-review claim applies.
\* Review: PR #2935 supplied finding #4 adds the contract. No thread URL was supplied.
\* Original review counts: 0 covered, 1 added, 3 gaps. Findings #1-3 concern code and test duplication.
\* Spec review counts: 0 covered, 3 added, 2 gaps. Remove pending state, unused fields, and the Valid filter.
\* Delta review Low items: model value and file discovery are gaps. Neither is a catalog property.
\* The oracle and Valid filter cited in that review were removed before it. The spec files are untracked.
\* No extra code coverage is claimed. The trial policy requires this contract record.
\* The MC module records catalog fixtures. It does not extract values from TypeScript.
\* Handler tests check the real code. This model checks only the recorded contract.
\* Replay: wrong priority input, absent priority tier, and wrong windows each fail handler tests.
\* The real-code property matrix covers models, requested and returned tiers, thresholds, and transports.
\* Previous work: 675 focused tests pass. Four code mutations fail tests. No false alarm was retained.
\* Previous cost: about 5 minutes of agent work and 8 seconds for code mutations.
\* Simplification: fixed passes with 2 initial states. All four fault configs fail an initial-state invariant.
\* Results: 675 handler tests pass. No new code failure was found.
\* Cost: five TLC runs took about 2 seconds. Tests took 2 seconds. Agent work took about 2 minutes.
\* Guidance: https://www.learntla.com/core/constants.html describes finite initial states and model constants.
\* Guidance: https://dl.tlapl.us/tlatoolbox/doc/model/overview-page.html defines invariant checks.
EXTENDS Naturals
CONSTANTS NativeCatalog, CodexCatalog
VARIABLE model
Init == model \in (DOMAIN NativeCatalog \cup DOMAIN CodexCatalog)
Next == UNCHANGED model
CatalogDomains == DOMAIN NativeCatalog = DOMAIN CodexCatalog
NativeContract == /\ NativeCatalog[model].window = 1050000
                  /\ NativeCatalog[model].priorityInput = 16
                  /\ "priority" \in NativeCatalog[model].longTiers
CodexContract == CodexCatalog[model].window = 872000
Spec == Init /\ [][Next]_model
====
