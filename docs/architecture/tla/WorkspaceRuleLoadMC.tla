---- MODULE WorkspaceRuleLoadMC ----
EXTENDS WorkspaceRuleLoad
PublishAny(request) == TRUE
TrustStale == rules > 0
WaitForOtherRoot == rules = directory
CommandWithoutRules == TRUE
CaseFoldedSiblingApplies == TRUE
====
