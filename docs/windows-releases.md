# Windows Rust releases

Changesets accumulates version changes into one draft metadata PR. When its
Windows version increases on merge to `main`, **Windows release** builds the exact
merged commit, verifies the installer and checksum, and publishes `v<version>`
as the latest stable GitHub release. Ordinary merges and unchanged versions
leave the published release alone. When the same PR also increases the SDK
version, the separate npm SDK workflow stages the packages for approval on npm.

The release contains `Hellgato-<version>-Setup.exe`, the matching `.sha256`
sidecar, and `build-manifest.json`. Publication requires GitHub's SHA-256 asset
digests to match the verified build.

## Recovery

If publication fails after the build, rerun the failed jobs to reuse the same
artifact. To start a manual run, dispatch **Windows release** on `main` with the
full merged version commit SHA and matching version. Choose **draft** to build
and inspect the installer. To publish the reviewed draft, dispatch again with
the same SHA and version, choose **publish**, and enter the numeric **original
artifact ID** from the installer artifact link on the draft-producing Windows
release run. GitHub keeps that artifact for 14 days. Promotion verifies its
bytes against the completed draft and skips the build. Leaving the artifact ID
empty starts a fresh build.

An existing tag, draft, or asset that conflicts with the selected build needs
maintainer review. Keep the original artifact for a partial draft. A rebuild can
produce different bytes even at the same commit.

**Windows Rust build** can also be run by itself to produce an installer
artifact. The runner extracts the reviewed Stream Deck MSI to generate the
reference layout. The Windows input tool builds the startup proxy, generates its plan, and verifies the staged bundle. The build uses Rust, Node, MSVC and Inno Setup. The installer ships the Node and Rust runtime.
