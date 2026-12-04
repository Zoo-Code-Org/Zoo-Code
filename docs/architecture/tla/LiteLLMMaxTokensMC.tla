---- MODULE LiteLLMMaxTokensMC ----
\* Sabotage switches alter one rule per run.
EXTENDS LiteLLMMaxTokens
CONSTANTS HonorOverride, HonorWindowGuard
RequestOracle == [s \in Domain |->
    [cap |-> IF ~HonorOverride
             THEN IF s.window > 0 /\ s.proxyMaxOutput >= s.window THEN NoCap ELSE s.proxyMaxOutput
             ELSE IF ~HonorWindowGuard /\ s.window > 0 /\ Candidate(s) >= s.window THEN Candidate(s)
             ELSE SentCap(s)]]
====
