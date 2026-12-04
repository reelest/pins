# Repository Guidelines

## Project Structure & Module Organization

TypeScript source lives in `src/`. Shared DOM capture, matching, routing, plugin, and state logic is in `src/core/`; the reviewer toolbar is in `src/overlay/`; Node persistence and API clients are in `src/node/`; HTTP handlers and storage are in `src/server/`. Browser and Cloudflare entry points are `src/browser.ts` and `src/cloudflare/worker.ts`. Tests and their shared fixtures are in `src/test/`. Build output goes to `dist/`; do not edit generated files there.

## Build, Test, and Development Commands

- `npm install` installs dependencies.
- `npm run typecheck` runs strict TypeScript checking without emitting files.
- `npm run build` compiles TypeScript and bundles the browser script into `dist/pins.js`.
- `npm test` builds the project, then runs the compiled Node test suite.
- `node dist/server/main.js init` creates a room token; `node dist/server/main.js serve --port 8787` starts the local server after a build.

## Coding Style & Naming Conventions

Follow the existing TypeScript style: two-space indentation, single quotes, semicolons, and explicit types at module boundaries. Use `camelCase` for functions and variables, `PascalCase` for types and classes, and keep modules focused by subsystem. No formatter or linter is configured; keep changes consistent with nearby code.

## Testing Guidelines

Tests use Node’s built-in test runner with `jsdom` for DOM behavior. Add or update `*.test.ts` files under `src/test/` for behavior changes, using `helpers.ts` and `harness.ts` where appropriate. Run `npm test`; tests that start local HTTP servers need permission to bind to `127.0.0.1`.

## Commits and Pull Requests

This checkout has no Git history, so no repository-specific commit convention can be confirmed. Use a short imperative commit subject (for example, `Fix chained text edits`). In pull requests, summarize behavior changes, note test results, link related issues, and include screenshots for visible toolbar changes.

## Security and Configuration

Keep room tokens and `auth_id` values private. Use the documented `.pinsrc` and `PINS_AUTH_ID` configuration locally, and never commit credentials or production environment files. Treat user comments and pin data as untrusted input at API and rendering boundaries.
