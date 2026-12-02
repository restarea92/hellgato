# Versioning

Use `pnpm changeset` for a shipped change. Write a short user-facing English summary. Documentation, tests, website content and automation-only fixes need no version bump.

- `@hellgato/windows-release` is the private Windows app version marker. App-only changes select this package.
- `hellgato` and `@hellgato/core` form one fixed SDK version group, independent of the app version. An SDK bump also adds an app patch because the desktop bundle includes it; an explicit larger app bump wins.
- Choose patch for a compatible fix, minor for a compatible feature, major for a breaking public contract, including before 1.0.

Pending changesets accumulate until the **Version management** workflow refreshes one draft metadata PR on `changeset-release/main`. An empty `.changeset` directory apart from configuration and this README means there is no pending version change. GitHub's directory timestamp shows its latest touching commit, not the installed application version. The root workspace and adapter package versions are not the Windows release number. Source versions also do not establish that a matching package has been published to npm.

```sh
pnpm release:status
pnpm release:version
pnpm release:metadata:check
pnpm test:version
```

`release:version` consumes pending changesets and generates versions, changelogs, lockfile entries, app metadata and Windows release notes. With no pending changes it is a no-op. Review that PR before merging; do not hand-edit generated version fields.

Merging the reviewed Windows version bump triggers the stable GitHub installer release. See [release operations](../docs/windows-releases.md) for verification and manual recovery. A merged SDK version bump triggers the npm SDK workflow. It tests the exact tarballs and stages them for approval on npm.

Configure GitHub Actions as the npm trusted publisher on both packages with repository `restarea92/hellgato`, workflow `npm-sdk.yml`, and an empty environment. Leave direct publication and dist-tag permissions disabled.

To stage the current stable SDK version, run **npm SDK** on `main` with the exact SDK `version`. Match the package versions, stage IDs and integrity values in the job output to npm **Account → Staged Packages**. Approve `@hellgato/core` before `hellgato` with npm 2FA. If a submission fails or is already pending, check the npm list before running the workflow again.

The SDK examples use the 0.2.1 API on Node 24. Check registry availability with `npm view hellgato versions`. To use an unpublished checkout, run `pnpm build:npm` and `pnpm pack:npm`, then install both generated tarballs together in the consumer project.
