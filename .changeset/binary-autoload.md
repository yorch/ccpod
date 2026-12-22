---
'ccpod': patch
---

**Security:** the compiled `ccpod` binary no longer loads `bunfig.toml` or `.env` from the directory it is run in. Earlier binaries did, so running any `ccpod` command inside a malicious repository could execute code on the host or redirect the Docker client. Upgrade before using ccpod in a repository you do not trust.
