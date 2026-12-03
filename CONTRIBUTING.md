# Contributing to Moon-Pie

Thank you for helping. This page is the short version; [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) has the
details (layout, build order, tests, ports, conventions, how to add a route, a worker or a model).

## Setting up

```sh
npm install
npm run build
npm test
```

Node 22.5 or newer. No GPU is needed to build or test.

## Rules

1. **The architecture document is the contract.** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes what
   every part must do. If your change alters behaviour described there, change the document in the same commit.
2. **Tests.** New behaviour comes with a test; a bug fix comes with a test that fails without it. A security
   claim names the test that proves it. `npm test` must pass.
3. **Type check.** `npm run typecheck` must pass. The code is strict TypeScript; do not weaken a type to make an
   error go away.
4. **No secrets.** Never commit a key, token, password, a data directory or anything from a `secrets/` folder.
   Never print a secret in a log, a test, an error message or an example. Examples use placeholders such as
   `mp_...`.
5. **Security boundaries stay intact.** No `/internal/*` routes. Every route names its listener profiles and its
   auth rule. Admin actions are audited. Server-side fetches go through the guarded fetch. Agent commands go
   through the sandbox. See [docs/SECURITY.md](docs/SECURITY.md).
6. **Config changes are documented by the schema.** Give every new config key a default and a `.describe()`,
   then run `node docs/gen-config-reference.mjs`. Do not edit `docs/CONFIGURATION.md` by hand.
7. **Documentation is part of the change.** Update the page that describes what you changed, write commands you
   actually ran, and run `node docs/check-links.mjs`.
8. **Keep changes focused.** One topic per change. Do not reformat code you are not changing.

## Before you open a pull request

```sh
npm run typecheck
npm test
node docs/gen-config-reference.mjs --check
node docs/check-links.mjs
```

Describe what the change does and why, how you tested it, and anything you could not test (for example "not run
on a real GPU").

## Reporting bugs and security problems

Ordinary bugs: open an issue with the version (`GET /api/system`), what you did, what you expected and what
happened. Include `X-MoonPie-Request-Id` of a failing request if you have one. Remove keys and private prompts
from anything you paste.

Security problems: do not open a public issue. See [SECURITY.md](SECURITY.md).

## Licence

Moon-Pie is released under the [MIT licence](LICENSE). By contributing you agree that your contribution is
released under the same licence.
