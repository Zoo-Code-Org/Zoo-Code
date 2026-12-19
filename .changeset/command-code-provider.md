---
"zoo-code": minor
---

Add a Command Code provider. Command Code exposes an OpenAI-compatible Provider API at `https://api.commandcode.ai/provider/v1`, so the provider reuses the shared `RouterProvider` path: the model catalog is fetched from `/provider/v1/models` (filtered to models that can serve `/chat/completions`), and requests forward reasoning content, tool calls, and usage. Settings add `commandCodeApiKey` and `commandCodeModelId`, with `deepseek/deepseek-v4.1-flash` as the fallback model.

Also append a compact inline hint to each model in the chat model picker — context window, max output, and a shortened range of reasoning levels — so the choice no longer depends on the model name alone without turning the list into stacked blocks.

The chat input now carries a reasoning-effort picker next to the model picker for any model that advertises `supportsReasoningEffort`, so effort can be changed without opening Settings. A model profile patch may now set `reasoningEffort` (validated against the shared schema, `null` still clears it) and `enableReasoningEffort`, while every other non-model key stays rejected.

The reasoning trigger shows a short effort label so the chat toolbar stays compact, its popover lists a localized "Default" option that clears the stored effort, and Command Code models carry the display name from the catalog instead of the raw model id.

The chat composer is reorganised into a compact Command Code-style row: attach, mode and profile on the left, model, reasoning effort, auto-approve and a round send button on the right, with the floating action column removed.
