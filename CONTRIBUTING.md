# Contributing

Start with a [bug report](https://github.com/Kellphy/peerplay/issues/new?template=bug-report.yml) or [feature request](https://github.com/Kellphy/peerplay/issues/new?template=feature-request.yml) for behavior changes. Small documentation fixes can go straight to a pull request. Follow the [code of conduct](CODE_OF_CONDUCT.md) and use the [private reporting instructions](SECURITY.md) for security issues.

## Local checks

Use **Node 24** or newer with npm. From a source checkout:

```sh
npm ci
npm ci --prefix server
npm test
npm run typecheck
npm pack --dry-run
```

## Before opening a pull request

- Source is TypeScript with erasable syntax only (no `enum`, `namespace` or constructor parameter properties); relative imports use the `.ts` extension. Node runs it directly.
- Add or update a test for behavior changes. Tests use `node --test`; no test framework is needed. Modules the tests import must not import `peerjs`.
- Keep the [architecture](docs/architecture.md) in mind: games are pure, the host is authoritative, the service has no game logic.
- Check the tarball listing: expect `package.json`, `README.md`, `LICENSE`, `CHANGELOG.md`, `src/`, `examples/`, `assets/` and `docs/*.md`. Keep tests, internal notes and review artifacts out.
- Describe what changed, how you checked it and any limits. Keep unrelated edits out of the diff.

## Maintainer release process

Update the version in `package.json` and the lockfile, the changelog, the README badge and its [SVG](assets/version.svg). Wait for CI to pass, then push a matching `v` tag (for example, `v0.1.0`). [The release workflow](.github/workflows/release.yml) reruns CI on the tag, checks the version, signs build provenance for the package tarball and attaches it to a GitHub release. Distribution is through GitHub; the workflow doesn't publish to npm.
