---
'ccpod': minor
---

**Changes for existing profiles (security):** each project now has its own installed plugins. Before, all projects of a profile shared one volume, so code in one project could alter a plugin that the next project ran with its login.

- **What you will notice:** the first `ccpod run` in each project installs the plugins listed under `plugins:` again. Plugins you installed by hand (`/plugin`) are not carried over, because they may have been altered: add them to `plugins:` in the profile, or install them again where you need them. Marketplaces you added yourself are not carried over either: add `claude plugin marketplace add <source>` to `init:` in the profile. ccpod reminds you once per profile.
- **To keep sharing them,** set the new `pluginIsolation: per-profile` in the profile. Do so only if you trust all of its projects.
- `ccpod plugins list` and `ccpod plugins update` act on the current project; the new `--all` covers every project of the profile. `ccpod plugins update --reset --all` also removes the old shared volume; stop its containers first (`ccpod down`, or `ccpod prune` for stopped ones).
- `ccpod prune` also removes the plugins of projects whose directory no longer exists. It keeps the old shared volume and prints the command to remove it. `ccpod profile delete` removes all of the profile's plugins volumes.
