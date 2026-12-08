---
"@hellgato/windows-release": patch
---

Keep Stream Deck open when its installed model configuration already matches the current host. Reuse a verified installation on cold starts and reconnects while the host, bundle, installed files and registered models match.

Release the physical device when the Stream Deck process exits and reopen it when the editor returns, retaining the virtual USB connection.
