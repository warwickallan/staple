# GH-36 step 1 report

The new workflow builds on pushes to `main`, relevant pull requests, and manual runs. It derives the imported Paperclip version from Git history and appends `-staple.<12 SHA characters>`. It builds the workspace and packages the public dependency closure of `paperclipai` and `@paperclipai/server`. One 30-day artifact contains every tarball, `SHA256SUMS`, and a manifest with the source SHA, upstream version, build time, run URL, sizes, and digests.

The helper reuses upstream's `public-install-closure.mjs`, `release-package-map.mjs`, `build-npm.sh`, `prepare-server-ui-dist.sh`, `prepare-bundled-package.mjs`, `materializePublishManifest`, and `pack-staged-packages.mjs`. It follows the release script's build, version, stage, and pack steps. It cannot call `release.sh --dry-run` directly because that path fetches release and registry state and only previews payloads; it does not retain the tarballs.

The final check installs all tarballs into a fresh folder. Its npm configuration points the `@paperclipai` scope at a closed local port, and it checks that every installed Staple package has the expected version and a lockfile `file:` reference to its exact tarball. It then runs the installed CLI's `--version` and requires the Staple version.

Locally, the three Node tests, syntax check, and whitespace check passed. The sparse checkout has no dependencies, so I could not run the build, npm install, or GitHub workflow. No independent review was performed.

## FIX-1

The manifest now records the GitHub event, ref, and checked-out head SHA from workflow environment values. Versions use `-staple.g<sha12>`, including when the SHA begins with a zero. Pull requests changing the package helper or its tests trigger the workflow. The install check examines top-level and nested Paperclip lockfile entries, rejecting registry resolutions and packages without a matching tarball. Archive metadata follows the package name returned by the packer. The four local Node tests, syntax check, and whitespace check passed. The sparse checkout cannot run the build, install check, or workflow.
