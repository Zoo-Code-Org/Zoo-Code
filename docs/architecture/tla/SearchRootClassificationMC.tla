---- MODULE SearchRootClassificationMC ----
EXTENDS SearchRootClassification
Enabled == TRUE
Disabled == FALSE
MCCases == {
  [roots |-> <<[scheme |-> "memfs", resolves |-> TRUE, contains |-> TRUE]>>,
   expected |-> "outside"],
  [roots |-> <<[scheme |-> "file", resolves |-> FALSE, contains |-> FALSE]>>,
   expected |-> "outside"],
  [roots |-> <<[scheme |-> "file", resolves |-> FALSE, contains |-> FALSE],
               [scheme |-> "file", resolves |-> TRUE, contains |-> TRUE]>>,
   expected |-> "inside"],
  [roots |-> <<[scheme |-> "file", resolves |-> TRUE, contains |-> TRUE]>>,
   expected |-> "inside"]
}
====
