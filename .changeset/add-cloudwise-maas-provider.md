---
"zoo-code": minor
---

Add CloudWise MaaS as a dynamic provider. The model catalog, context windows, image support and per-token pricing (including cache reads) come from the gateway's OpenRouter-compatible `/models` endpoint, so the picker stays in sync without a hardcoded list. Image and video generators and the `auto` router are filtered out because they have no usable context window.
