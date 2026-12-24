---- MODULE SearchIgnoreNameMC ----
EXTENDS SearchIgnoreName
Enabled == TRUE
Disabled == FALSE
MCCases == {
  [requestedIgnored |-> TRUE, realIgnored |-> FALSE, expectedDenied |-> TRUE],
  [requestedIgnored |-> FALSE, realIgnored |-> TRUE, expectedDenied |-> TRUE],
  [requestedIgnored |-> FALSE, realIgnored |-> FALSE, expectedDenied |-> FALSE]
}
====
