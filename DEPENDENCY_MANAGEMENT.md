# Dependency and CI policy

## Package manager

YCDesk uses npm workspaces as the authoritative package-management model for the root application repository.

- Node.js CI runtime: 22.16.0.
- The root `package-lock.json` is the single authoritative lockfile for the five root workspaces: `windows`, `linux`, `android`, `server`, and `server-gui`.
- Run `npm ci` from the repository root. Do not run `npm ci` inside a root workspace.
- Run workspace scripts from the root with `npm run <script> --workspace=<workspace-path>`.
- Do not add per-workspace `package-lock.json` files or a second root package-manager lockfile.

The repository-level `.npmrc` configures the npm registry and Electron download mirrors. Keep the generated root lockfile and the configured registry policy in sync.

## Standalone nested packages

These directories are not members of the root npm workspace and intentionally keep their own lockfiles:

- `windows/service`
- `linux/server`
- `server-gui/server`

When their manifests change, regenerate and verify each lockfile from the repository root using `npm install --package-lock-only --prefix <directory>` and `npm ci --prefix <directory>`.

## CI expectations

- Every root workspace CI job installs dependencies from the root lockfile.
- Tests run against their owning workspace; a placeholder command that exits successfully is not considered a test.
- Generated Gradle caches, build outputs, Electron distribution directories, and dependency directories are not committed.

## Local validation commands

Run these from the repository root after `npm ci`:

```sh
npm run lint -- --max-warnings 0
npm run test --workspace=windows -- --reporter verbose
npm run test --workspace=windows -- --config vitest.integration.config.js --reporter verbose
npm run test --workspace=linux -- --reporter verbose
npm run test --workspace=android
npm run test --workspace=server
```

Vitest configurations must exclude nested dependency and generated-output directories (for example, `**/node_modules/**`) so third-party package test files are never mistaken for YCDesk tests.
