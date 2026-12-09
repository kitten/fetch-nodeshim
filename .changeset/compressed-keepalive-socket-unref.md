---
'fetch-nodeshim': patch
---

Prevent decoded response streams from calling `.unref()` on reused keep-alive sockets after the underlying response has ended.
