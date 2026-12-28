# Contributing to depsight

Thanks for your interest. depsight is a GitHub-connected developer security dashboard for CVE tracking, license compliance, and dependency health. Live: [depsight.opentriologue.ai](https://depsight.opentriologue.ai).

## Issues

- Bug reports: include repro steps, expected vs. actual, the affected surface (Next.js UI, API routes, MCP server, Prisma schema, hosted instance).
- Feature requests: describe the use case before the proposed shape.

## Pull Requests

1. Fork, branch off `master` (e.g. `feat/<scope>`, `fix/<scope>`).
2. Keep changes scoped where possible.
3. Run the local checks:

   ```bash
   npm install
   npx prisma generate    # required before build on a fresh clone
   npm run build
   npm test
   ```

   CI runs more than that. To match it, also run:

   ```bash
   npm run lint
   npx tsc --noEmit
   npm run test:coverage            # CI's test command: global and per-file coverage floors, so it can fail where npm test passes
   (cd mcp && npm ci && npx tsc --noEmit && npm test)   # the MCP package has its own lockfile, typecheck and tests
   node scripts/check-compose-isolation.mjs             # the compose isolation guard of CI's Lint job
   ```

   Four more CI jobs cannot be matched by those commands alone. `Advisory dedupe (Postgres)` runs the three Postgres-backed test files (`tests/unit/advisory-dedupe-db.test.ts`, `tests/unit/api-token-hash-db.test.ts` and `tests/unit/health-route-db.test.ts`), whose database half is skipped locally unless `DEPSIGHT_TEST_DATABASE_URL` points at a server, for example the dev stack's Postgres once `make dev-up` has it up (needs docker); see [tests/README.md](tests/README.md). `Restore drill (Postgres)` runs `scripts/restore-drill.sh` against a real Postgres (needs docker). `Backup scripts (shellcheck, stub tests)` runs `shellcheck scripts/*.sh docker/entrypoint.dev.sh` and then `bash scripts/backup.test.sh`, `bash scripts/restore.test.sh` and `bash scripts/entrypoint.dev.test.sh`, which stub `docker`, `npm` and `npx`, so only `shellcheck` has to be installed. The fourth, `Docker image CSP frame-ancestors`, runs `scripts/check-frame-ancestors-image.sh` against the built image (needs docker, its stub tests run in the `Backup scripts` job); without docker the same two assertions are `bash scripts/check-frame-ancestors-image.sh --manifest .next/standalone/.next/routes-manifest.json` (the header a local `DEPSIGHT_FRAME_ANCESTORS="https://a.example https://b.example" npm run build` bakes) and `bash scripts/check-frame-ancestors-image.sh --invalid-build` (an invalid value must fail `npm run build`). The npm audit gate is a separate workflow (`.github/workflows/audit.yml`, `scripts/audit-gate.mjs` over both lockfile trees), not part of `ci.yml`.

4. For Prisma schema changes, edit `prisma/schema.prisma`; the schema is applied with `npm run db:push` (no migrations directory; the script runs the SQL in `prisma/pre-push/` before `prisma db push`, and so does the `.relay.yml` deploy hook; a new unique key over existing rows needs that step, since a bare push refuses it). A rollback never reverts the schema, so keep the change additive or split it over two releases, see [docs/rollback.md](docs/rollback.md).
5. Open the PR with a clear summary, motivation, and test plan.

## Dev Setup

```bash
git clone https://github.com/LanNguyenSi/depsight.git
cd depsight
docker compose -f docker-compose.dev.yml up   # or: make dev (adds -p depsight-dev and --build)
```

The `app` container's entrypoint (`docker/entrypoint.dev.sh`) already runs
`npm install`, `npx prisma generate`, and `npm run db:push` against the
`db` service before starting `npm run dev`, so no host-side install or push
step is needed for this flow. When it is given a command instead
(`docker compose run --rm app <command>`, which is how the `make test`, `lint`,
`format`, `format-check` and `build` targets run), the entrypoint execs that
command after the same setup steps and does not start the dev server. A host-side `npm run db:push` (not a bare `npx prisma db push`) is only
needed if you run Prisma commands directly against Postgres from the host
(outside the `app` container); in that case set `DATABASE_URL` in `.env` to
match the `db` service's credentials (`postgresql://dev:dev@localhost:5432/depsight_dev`).
The `.env.example` default already holds those credentials (its comment says
it matches `docker-compose.dev.yml`), so copying it to `.env` is all this step
needs; its URL differs from the one `docker-compose.dev.yml` gives the `app`
container only in the host: `localhost` for a client on the host, `db` inside
the compose network.

## Style

Match the surrounding code. Prefer small, reviewable diffs.

The formatting tools are pinned devDependencies (prettier, husky, lint-staged), so `npx` never fetches a moving version: `npm run format` and `npm run format:check` run the pinned prettier over the repo config (`prettier.config.js`). `make hooks` sets up the pre-commit hook with the husky 9 that is already installed, so run `npm install` (or `make install`) first: it runs that husky (`.husky/_` plus `core.hooksPath`) and copies `.husky-pre-commit` to `.husky/pre-commit`, which runs the pinned lint-staged (`lint-staged.config.js`) over the staged files only. `make hooks` and the hook run on the host, not in the dev container, and lint-staged 17 needs Node 22.22.1 or later there.
