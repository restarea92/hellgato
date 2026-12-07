---
"@hellgato/windows-release": patch
---

Send one full-screen JPEG per frame to each connected Mirabox device, using the key and touch strip positions in its adapter. The shared Mirabox worker requires full-frame streaming and has no per-key or per-strip fallback.

- Full-frame output is verified on N4 Pro E. Other SDK-listed N4 Pro variants, XL and M3 are expected to work with a matching HGA.
- The pinned SDK does not support full-frame streaming on N4 (including CN and EN), N1, N3, the 293 and 293s families, M18, K1 Pro, H1 Pro or the Mini family. The full-screen JPEG test on N4 CN produced a black screen.
