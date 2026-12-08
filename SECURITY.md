# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Ro Runtime (`arxi-openclaw`) or in
Ro's services, please report it privately to:

- Email: [help@rorobotai.com](mailto:help@rorobotai.com)

Please include:

- A clear description of the vulnerability and its potential impact.
- Minimal reproduction steps or a proof of concept.
- Affected files, commits, or runtime configuration.

Please do not disclose security vulnerabilities publicly until we have had a
chance to investigate and ship a fix.

## Scope

In scope for this repository:

- Core runtime execution, tool boundaries, and sandboxing (`src/`, `packages/`).
- Credential custody, OAuth/token handling, and secret redaction.
- The shipped plugins under `extensions/`.

For how Ro isolates per-owner virtual machines and handles personal data in
production, see [How Ro works](https://rorobotai.com/how-ro-works).
