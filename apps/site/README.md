# Public website

Source for [hellgato-streamdog.vercel.app](https://hellgato-streamdog.vercel.app). Keep the existing light palette and pixel mascots; download links point directly to versioned GitHub releases, with no mirrored installers.

From the repository root:

```sh
node scripts/sync-release-metadata.mjs
node apps/site/build.mjs
```

Deploy `dist` to **hellgato-streamdog** after site changes. The page reads the latest stable Windows version and installer from GitHub, so publishing a release requires no Vercel deployment. If GitHub metadata is unavailable, the download button opens GitHub's latest release page.
