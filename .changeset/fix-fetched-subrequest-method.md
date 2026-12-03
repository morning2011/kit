'@sveltejs/kit': patch
---

fix: record and replay serialized `load` fetches using the subrequest method instead of the page request method, so reads and mutations against the same url no longer reuse each other's responses during hydration
