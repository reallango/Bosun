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

## Database schema version and rollbacks

`src/lib/db/migrations/index.ts` is the source of truth. The image workflow derives the
version from the last migration, passes it as `SCHEMA_VERSION`, and the Dockerfile labels
the image `org.bosun.schema-version`. A test fails if that derivation and `SCHEMA_VERSION`
disagree.

Settings → Updates records the schema version of the build the cluster ran before a
rollout. A rollback is refused before the backup and before any package rollback when the
target build's version is older than the database's current version: the older build would
refuse to start. Going back then needs a database export taken before the update, restored
together with the old image. When the target's version cannot be determined (a record from
an older build, or an image without the label), the confirmation warns that the rollback
will fail if that build does not know the current database version.

When a node fails during an update after the database has moved past the previous build,
the host script does not restore the previous image. It keeps the new container in place
and reports why. If the database version cannot be read, it restores as before. The first
update from a build without this change still behaves the old way.
