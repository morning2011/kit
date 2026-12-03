---
'@sveltejs/kit': patch
---

fix: respond with 400 Bad Request when a remote function argument or request body can't be deserialized, and isolate malformed `query.batch` payloads so the remaining calls in the batch still return their results
