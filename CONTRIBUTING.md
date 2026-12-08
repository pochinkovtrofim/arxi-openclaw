# Contributing to Ro Runtime

Thank you for your interest in Ro Runtime (`arxi-openclaw`), the open-source
agent runtime powering [Ro](https://rorobotai.com).

## Scope

This repository maintains only the Linux agent runtime and the plugins Ro ships
(`extensions/`). Features for unrelated platforms, native apps, Control UI, or
unused third-party channel/provider plugins are out of scope here.

## Pull Requests

- Keep each pull request focused on a single fix or runtime seam.
- Add or update focused unit/integration tests that prove the changed behavior.
- Never commit secrets, personal data, owner identifiers, or private logs.
- Verify your changes before opening a PR:

```bash
pnpm install --frozen-lockfile
pnpm tsgo:core
pnpm tsgo:extensions
pnpm build
pnpm test -- <affected test files>
```

Internal Ro team members also run the composed Ro verification suites documented
in [`.github/ARXI_CI.md`](.github/ARXI_CI.md) before landing.

## Security

Do not open public issues or pull requests for undisclosed security
vulnerabilities. Follow [SECURITY.md](SECURITY.md) instead.

## License

By contributing to this repository, you agree that your contributions will be
licensed under the [MIT License](LICENSE).
