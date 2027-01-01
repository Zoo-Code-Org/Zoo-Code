---- MODULE Claude56RequestsMC ----
EXTENDS Claude56Requests
CONSTANT Fault

ProfileFor(s) ==
    CASE Fault = "unfixed" /\ s.route = "eu" -> "eu"
      [] Fault = "bareModel" /\ s.route = "off" -> "bare"
      [] Fault = "guessGov" /\ s.route = "gov" -> "gov"
      [] s.route \in {"off", "gov", "govGlobal"} -> "blocked"
      [] s.route = "ca" -> "us"
      [] s.route = "in" /\ s.model = "opus" -> "blocked"
      [] s.route \in {"eu", "apac"} -> "blocked"
      [] OTHER -> s.route

RequestBoundary ==
    [s \in Domain |->
        [profile |-> ProfileFor(s),
         hint |-> CASE Fault = "noHint" -> "none"
                    [] s.route \in {"gov", "govGlobal"} -> "govcloudArn"
                    [] s.route = "off" -> "enableInference"
                    [] ProfileFor(s) = "blocked" -> "enableGlobal"
                    [] OTHER -> "none",
         thinking |-> CASE s.reasoning -> "summarized"
                        [] s.provider = "vertex" /\ s.model = "sonnet" -> "adaptive"
                        [] Fault = "disabled" /\ s.provider = "bedrock" -> "disabled"
                        [] OTHER -> "omitted",
         effort |-> FALSE,
         outputControl |-> Fault # "noOutputControl",
         selectableTtl |-> Fault = "advertiseTtl",
         cachePoints |-> 4,
         cacheFields |-> {"system", "messages", "tools"},
         limit |-> IF s.override THEN 128000
                   ELSE IF s.reasoning THEN 16384 ELSE 8192]]
====
