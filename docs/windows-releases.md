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

To close a repository issue on publication, end its Windows changeset summary
with `(release issue #123)`. The workflow closes it after verifying the public
stable release and its assets.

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

Run **Windows Rust build** directly to produce an Actions artifact containing
the installer, checksum and build manifest. The workflow extracts the verified
Stream Deck MSI to prepare the reference layout. See the [Windows build
guide](../apps/stream-dog/rust/README.md#build-and-run) for tool versions and
local packaging commands.
