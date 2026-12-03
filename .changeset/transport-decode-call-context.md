---
'@sveltejs/kit': minor
---

feat: pass a per-call context to transport `decode` functions when decoding remote function responses

When multiple remote calls were in flight concurrently, custom transport
decoders had no way to know which call a payload belonged to. SvelteKit now
creates a unique call context for every remote request, `query.batch` call and
`query.live` connection and passes it as the optional second argument to each
transporter's `decode(data, context)` and to the context-aware
`parse(data, context)` helper. All remote response parsing entry points
(`remote_request`, the `query.live` SSE iterator and the prerender cache) use
the same attribution semantics. The original one-argument `decode(data)` /
`parse(data)` usage is unchanged.
