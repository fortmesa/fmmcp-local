# How document tools work in this client

This server is a **relay**. Tools published by the FortMesa MCP endpoint are forwarded with their
JSON Schemas verbatim (`src/local-mcp/proxy.ts`); this side owns zero remote schemas. Documents are
the one exception, and only partly so. **Local**: `grc_documents_read method=download` and `grc_documents_write method=upload`. These move
bytes between your filesystem and the FortMesa API, which a remote server cannot do for you.
`download` writes to the `filePath` you give it; `upload` reads `filePath`, derives the stored name
from its basename, and POSTs it as multipart. **Relayed**: everything else, `list` / `get` / `generate` / `download_url` / `upload_url` /
`upload_status` / `update` / delete included. Their behaviour and their descriptions come from the
server, so they can change without a client release.
**Two upload styles, and when each applies.** `upload` is the one to prefer — one call, bytes moved
for you. `upload_url` + `upload_status` is the three-step alternative: ask for a URL, PUT the bytes
straight to object storage yourself, then poll until the document reports complete. Use it for large
files or when something else is doing the transfer. A revision of an existing file merges onto the
existing document, so `upload_status` may answer with a **different** document id than the one you
polled — follow it rather than treating it as an error.

**Scrub record (FMDEV-1347).** The server records on every stored version whether its upload scrubber
changed the file: `scrub.state` is `modified`, `unchanged` or `off`. `upload` returns it from the API
response; `download` returns the fetched version's record from the detail it already reads, else the
state from the `X-FortMesa-Scrub` header. Both reduce it to its declared fields through
`src/local-mcp/tools/scrub.ts` (kinds and counts only, the gateway's rules); the relayed methods get
the gateway's copy. No `scrub` key means unknown. A `modified` upload's `fileSize` is the size sent,
not the size stored. A file the scrubber cannot make safe is refused with a 422 and nothing is stored;
the error carries the server's reason plus a hint (`src/shared/tool-helpers.ts`, `isScrubRefusal`) telling
the agent not to retry the same file and to leave the "Scrub file uploads" setting to the user. It matches
the BE's `scrub_refused` code first (the hint text is the fallback) and relays its `reason`, `format` and
`kinds` only where they fit their shapes, as the record does.

**URLs are time-limited.** `download_url` and `upload_url` return a signed URL valid for 60 minutes,
fetched with an ordinary HTTP client — no object-storage credentials and no special networking. They
are not single-use; treat one as a bearer credential and do not log or share it.

**`downloadedAt` means "a download URL was last issued for this document"** — not that anyone
fetched the bytes. The server cannot observe the object fetch itself.
