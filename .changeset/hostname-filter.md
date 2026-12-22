---
'ccpod': minor
---

`network.filter: hostname` (with `policy: restricted`) filters outbound traffic by host name instead of IP address, and blocks DNS lookups as a way out. HTTP and HTTPS go through a small proxy inside the container; everything else is blocked, including SSH. `allow` also takes `*.example.com` and `host:port` there. The default stays `address`.

This needs the new image: ccpod refuses to start on one without support, and `ccpod run --rebuild` updates it. Profiles with their own copy of the official Dockerfile need `ccpod image init --force` first.
