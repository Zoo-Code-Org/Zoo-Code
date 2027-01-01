---- MODULE OpenAiCyberCatalogMC ----
\* Each fault changes one field or adds an incompatible model.
EXTENDS OpenAiCyberCatalog
CONSTANT Fault
Models == IF Fault = "incompatible" THEN {"gpt-6-cyber", "gpt-6.2-cyber"} ELSE {"gpt-6-cyber"}
\* PR #3234 finding 1. Each field fault affects GPT-6 Cyber only.
Broken(m, field) == Fault = field /\ m = "gpt-6-cyber"
CyberFixture ==
    [m \in Models |->
     [window |-> IF Broken(m, "window") THEN 272000 ELSE 1050000,
      images |-> m = "gpt-6-cyber" /\ ~Broken(m, "images"),
      threshold |-> IF Broken(m, "threshold") THEN 271999 ELSE 272000,
      longMults |-> IF Broken(m, "long-mults")
                    THEN [input |-> "1x", output |-> "1x", writes |-> "1x", reads |-> "1x"]
                    ELSE [input |-> "2x", output |-> "1.5x", writes |-> "2x", reads |-> "2x"],
      pricingTier |-> IF Broken(m, "pricing-tier") THEN "priority" ELSE "default",
      longTiers |-> IF Broken(m, "long-tier") THEN {"default", "priority"} ELSE {"default"}]]
====
