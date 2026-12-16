# Ask AI through the hub

When `hub.yaml` has an `llm` block and its key variable is set, every book page the hub serves gets one extra script, `/_hub/host.js`. It tells the Ask AI panel to use the hub's same-origin endpoint `/api/llm/v1` with the reader's session.

1. The panel resolves its settings: **reader > hub > `book.json` > defaults**.
2. With the hub's settings it calls `/api/llm/v1/messages` (Anthropic) or `/api/llm/v1/chat/completions` (OpenAI-compatible, Azure OpenAI included) without a key.
3. The hub checks the session, the model allowlist, the reader's open requests (at most 3) and the daily quota, adds the key and streams the answer through to [[int:llm-provider]].
4. Usage from the provider's report is added to `llm_usage` in [[ds:hub-db]]. Over quota: `429 ERR_LLM_QUOTA` with `Retry-After`.

Prompts and answers are never logged or stored. Anonymous readers may use the proxy only with `llm.anonymous.enabled` (quota per IP). A reader can always choose *Use my own key instead*; requests then go from the browser straight to their endpoint. A book opened over `file://` behaves exactly as without a hub.
