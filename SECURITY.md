# Security policy

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

- Open a private security advisory on the repository, or
- contact the repository owner directly.

If the problem is in a particular installation (a server someone runs) and not in the code, contact the owner of
that installation.

Include what you need for the problem to be reproduced: the version (`GET /api/system`, or the commit), the
configuration that matters (listener profiles, the setting involved), the steps, and what an attacker gains.
Do not include real API keys, passwords, tunnel tokens or private data; redact them.

Please give the maintainers reasonable time to fix the problem before you publish details.

## Supported versions

Only the latest version is supported. Fixes are made on the current code; there are no backports to older
versions. Update to the latest version before reporting, if you can.

## More

[docs/SECURITY.md](docs/SECURITY.md) describes the threat model, how authentication, keys, secrets, listeners,
rate limits, the agent sandbox and worker isolation work, what is not provided, and a hardening checklist for
people who run a server.
