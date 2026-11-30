# Releasing Bosun

Bosun's release version is the `version` in `package.json`. It is what people see on
Settings → General and Settings → Updates; it is separate from the commit the image was
built from.

## The version scheme

While Bosun is pre-1.0 the version is `0.MINOR.PATCH`:

- **MINOR** for features. A dev → main release with new behaviour bumps it, for example
  `0.1.0` → `0.2.0`.
- **PATCH** for fixes only, for example `0.2.0` → `0.2.1`.

The image workflow passes the version into the image as `BOSUN_VERSION`, exposes it on
`/api/health`, and labels the image `org.opencontainers.image.version`. Images built from
`main` also get a `:<version>` tag next to the branch and commit tags.

## Dev keeps moving by commit

The `dev` channel is a moving build: each push to `dev` publishes a new image, and nodes on
the Dev channel update to the newest commit. You do **not** bump `package.json` on every dev
change. Update checks keep comparing commits; the version number is for people.

## Opening a dev → main pull request

A pull request into `main` is a release. Bump `package.json` in that PR or the `version`
check blocks it:

```bash
npm version minor --no-git-tag-version   # features
npm version patch --no-git-tag-version   # fixes only
```

The check requires a valid semver version that is strictly greater than the version on
`main`. It does not change the file for you.

When the PR lands on `main`, the image workflow builds and publishes `:<version>`. A release
job then creates the `v<version>` tag and a GitHub Release with generated notes, unless that
tag already exists. It uses the workflow's `GITHUB_TOKEN` with `contents: write` on that job
only.
