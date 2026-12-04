# pins

`@reelest/pins` is a review and feedback tool for plain HTML sites. Reviewers use a browser overlay to select an element or the page, leave threaded comments, and make simple text or style edits. Each pin and its conversation are stored as JSON. Agents use the `pins` CLI to sync feedback, inspect a pin, check its page match, make code changes, and reply.

The reusable agent workflow is in [`skills/pins/SKILL.md`](skills/pins/SKILL.md). It is included in the npm package so a project can copy it into its agent skills directory.

## How it works

- The browser overlay loads from `pins.js` and talks to a local Node server or a Cloudflare Worker.
- The server assigns pin and comment IDs and timestamps. It stores pins within the room identified by the submitted room token.
- A room token is a shared room credential. It permits room-scoped sync and overlay operations. `pins auth <token> "<name>"` registers a room member and returns an `auth_id` (`<token>.<user_id>`). The server validates both parts; member-authenticated actions use that identity.
- Agents use shell commands and do not need an SDK or event stream client. `pins next` waits on the server's event stream and returns the next pin with unread activity for that member.
- Matching uses captured DOM markers and a shared matcher in the browser and CLI. If a pin is stale, inspect it and ask for clarification instead of guessing.

## Local setup

Requires Node.js 18 or newer. Install dependencies, build, and run the tests:

```sh
npm install
npm test
```

Create a room and start the local server in the project directory:

```sh
node dist/server/main.js init
node dist/server/main.js serve --port 8787
```

After publishing, the same commands are available as `pins-server init` and `pins-server serve` after `npm install -g @reelest/pins`.

Copy `.pinsrc.example` to `.pinsrc`, set its `token` to the room token and `site` to the website's local URL, then register a member:

```sh
cp .pinsrc.example .pinsrc
node dist/cli/index.js auth "$PINS_TOKEN" "Reviewer"
```

Put the room token in `.pinsrc` (or `PINS_TOKEN`) for sync and overlay operations. Keep the returned auth ID private and pass it to member commands, for example `pins next "$PINS_AUTH_ID"`. The CLI reads `server`, `site`, and `token` from `.pinsrc`; `PINS_SERVER`, `PINS_SITE`, and `PINS_TOKEN` override those settings.

Add the overlay to the site and open it with the room token:

```html
<script src="http://localhost:8787/pins.js" data-server="http://localhost:8787"></script>
```

Visit the site with `#toolbar=<room-token>`. The overlay keeps the toolbar available for that tab. Treat the token as a shared secret.

## CLI quick reference

Run the compiled CLI as `node dist/cli/index.js`, or install/link the package to use `pins` directly.

```sh
pins list                         # local .pins/ files; no network
pins list --sync                  # sync from configured room, then list
pins list --sync --as "$AUTH_ID" # sync and mark comments read for this member
pins sync                         # pull configured room into .pins/
pins show <pin_id>                # print local pin JSON
pins next "$AUTH_ID"              # background agent: wait for unread activity
pins check <pin_id>               # sync and match against the configured site
pins comment "$AUTH_ID" --thread <comment_id> "Looks good"
pins update "$AUTH_ID" <pin_id> --status acknowledged
```

`pins list` and `pins show` are local-only. Interactive agents such as Codex can use `pins list --sync --as "$AUTH_ID"` for an on-demand check; it syncs and marks comments delivered to that member as read. Background agents with task notifications should use `pins next "$AUTH_ID"`, which waits indefinitely for new eligible activity and returns the pin to the waiting task. `pins sync` uses the configured room token without marking comments read. Each member has independent read state. The project `.pins/` directory is gitignored by default; commit it when review history should be versioned.

Pin statuses are `open`, `acknowledged`, `resolved`, and `deleted`. Agents can set a status in the detail screen or with `pins update`; new comments, including nested replies, reopen acknowledged or resolved pins. Deleting a pin keeps its thread as a tombstone but discards its unpruned match data, lasso, restore info and cached screenshots; it is never matched or sent to `pins next`, and lists hide it unless you choose the Deleted status filter. Restore it with `pins update ... --status open`. `pins next` watches for unread thread activity. If started with a pagination cursor, it drops that cursor after an event so a new reply on an older pin is not skipped.

## Storage and deployment

The local server stores room metadata in `.pins/_rooms.json` and each pin in `.pins/<pin_id>.json`. Set `PINS_DIR` to change the data directory. Legacy `pins-server.json` data is migrated on startup.

The Cloudflare Worker uses Durable Object storage for room records and write coordination, and R2 for one object per pin under a room-specific key. Copy `wrangler.toml.example` to your ignored local `wrangler.toml`, then set its route and bucket names for your Cloudflare account. The example uses `pins.example.com`; replace it with a hostname in your active Cloudflare zone.

Set initial rooms with the `PINS_INITIAL_ROOMS` environment variable as a JSON array of `{ "id", "token" }` objects. The list has no artificial room-count cap. Here are five example project slots; replace the placeholder tokens with unique secrets:

```json
[
  { "id": "project-1", "token": "<secret-1>" },
  { "id": "project-2", "token": "<secret-2>" },
  { "id": "project-3", "token": "<secret-3>" },
  { "id": "project-4", "token": "<secret-4>" },
  { "id": "project-5", "token": "<secret-5>" }
]
```

Use a Cloudflare secret for this value because it contains room tokens:

```sh
npx wrangler secret put PINS_INITIAL_ROOMS
```

Paste the JSON array when prompted, for example `[ { "id": "team", "token": "<secret>" } ]`. At startup, missing rooms are added without replacing stored data. Changing a token for an existing room id rotates that room's credential and revokes the old token and auth IDs. The Worker only accepts room tokens in this environment list; removing an entry denies access while leaving its stored data untouched. For a local Node server, set the same variable in the process environment before starting it. Create the configured buckets and deploy with Wrangler:

```sh
npx wrangler r2 bucket create pins-data
npx wrangler r2 bucket create pins-data-preview
npm run build
npx wrangler deploy
```

For a self-hosted Node server, `pins-server init` creates a room in the local `.pins/` store and prints its room token. Alternatively, seed rooms from `PINS_INITIAL_ROOMS`. Keep tokens private and configure the site's overlay and each CLI client with the server URL and token. The public API does not expose room creation; deployers decide which rooms exist. Do not add an unauthenticated room-creation route.

## Core server contract

The protocol is room-scoped. A room has an opaque token, members, and pins. Initial room ids and tokens are configured with `PINS_INITIAL_ROOMS`, for example `[ { "id": "team", "token": "<secret>" } ]`. The Cloudflare Worker gates room API requests against that allowlist before passing them to the core handler. Every pin, comment thread, read revision, resolution, event, and screenshot request belongs to exactly one room. Pin IDs are globally unique in a store, but callers must still resolve and access them within the authenticated room.

- Send credentials as `Authorization: Bearer <credential>`. A room token allows reads and room-scoped overlay operations. Requests without a valid room token or auth ID receive `401`.
- The reference server's `POST /api/auth` accepts `{ "token": "<room-token>", "name": "<member>" }` and returns an auth ID shaped as `<room-token>.<numeric-user-id>`. Names are unique within a room, ignoring case and surrounding whitespace.
- Member actions (`next`, `read`, comments, comment edits, and pin status updates) require a valid auth ID. The server checks both the room token and that the member ID belongs to that room.
- `POST /api/sync` returns only the authenticated room's pins and members. `{ "deliver": true }` additionally marks comments read and therefore requires a member auth ID.
- `GET /api/events` streams events for the authenticated room only. Local `pins list` and `pins show` do not call the server.
- `POST /api/auth` currently creates a member on first use when the room token is valid. A provider that wants approval-only signup, external identities, or opaque auth IDs should enforce that policy in its own signup/auth adapter and map approved identities to the core member model. Those provider policies are outside this core server.

Room tokens are bearer secrets; anyone who has one can access that room. A third-party room provider can issue an ingestion URL and room token using its own signup and room-creation policies, while implementing this same room-scoped API contract. The reference server intentionally has no public provider signup or room-creation endpoint.

To publish the CLI and browser SDK together, install `@reelest/pins` or use its version-pinned browser bundle from an npm CDN:

```html
<script src="https://cdn.jsdelivr.net/npm/@reelest/pins@0.2.1/dist/pins.js"
        data-server="https://pins.example.com"
        data-navigate-type="server-side"
        data-navigate-mode="auto"></script>
```

The bundle is also available through UNPKG at `https://unpkg.com/@reelest/pins@0.2.1/dist/pins.js`. Pin an explicit package version in production. Publishing to npm does not automatically add the package to cdnjs; cdnjs has a separate package submission process.

### Cross-route navigation

Screen pins appear only on their captured route (including integer and GUID wildcard matches). Configure navigation on the script tag with `data-navigate-type` and `data-navigate-mode`. The type is `server-side` (full page load), `client-side` (History API navigation), or `none` (default; navigation is disabled). The mode is `auto` (selection navigates for any pin), `screen` (automatic navigation is limited to screen pins), or `manual` (the detail screen shows a Navigate to screen button). Mode defaults to `auto`.

## Development

- `npm run typecheck` checks TypeScript without emitting output.
- `npm run build` compiles TypeScript and bundles `dist/pins.js`.
- `npm test` builds, then runs the Node test suite with `node:test` and jsdom.
- Tests that start local HTTP servers bind to `127.0.0.1`; Cloudflare bindings and a real browser deployment need separate verification.

Screenshots are held in memory. `pins check` and `pins capture` require Playwright and Chromium. The overlay loads html2canvas from cdnjs for page screenshots. Pins on identical sibling elements can be reported stale when their uniqueness score is below `0.5`.

## Content Security Policy

Pins does not use Vercel Toolbar or Pusher. Add only the sources needed by the way the bundle is hosted:

- `script-src`: allow the Pins bundle origin (`https://pins.example.com` when served by your Worker, `https://cdn.jsdelivr.net` for jsDelivr, or `https://unpkg.com` for UNPKG) and `https://cdnjs.cloudflare.com` if reviewers use screenshots. html2canvas loads from cdnjs only when a screenshot is requested.
- `connect-src`: allow the configured Pins server or ingestion origin. The overlay uses `fetch` for API calls and its SSE stream, so the same origin is used for both.
- `style-src`: allow inline styles. The overlay injects a style element and inline style attributes; it does not currently copy a CSP nonce from the loader script.
- `img-src`: allow `data:` for screenshot previews. `blob:` is not currently required by the overlay.

Pins does not need `frame-src`, an external `font-src`, `wss://ws-us3.pusher.com`, or any `vercel.live` source. Preserve the site's existing policy and add only the relevant sources to its directives.

For example, when both the bundle and API use `pins.example.com` and screenshot capture is enabled, add these sources to the site's existing directives:

```text
script-src https://pins.example.com https://cdnjs.cloudflare.com;
connect-src https://pins.example.com;
style-src 'unsafe-inline';
img-src data:;
```

If the bundle comes from jsDelivr or UNPKG, use that CDN's origin in `script-src` instead of `https://pins.example.com`. Keep any existing sources such as `'self'` in the policy.

## npm releases

`.github/workflows/publish.yml` publishes `@reelest/pins` when a `v*` Git tag is pushed. It verifies that the tag version matches `package.json`, then publishes through npm Trusted Publishing and GitHub Actions OIDC without an npm token secret. Configure the npm package's trusted publisher with the exact GitHub owner, repository, and workflow filename `publish.yml`, and set `repository.url` to that exact GitHub repository in `package.json`. Trusted publishing needs npm 11.5.1+ and Node 22.14+; the workflow installs npm 11 on Node 24. npm requires a package to exist before its trusted publisher can be configured. If `@reelest/pins` does not exist yet, publish its first version manually from an authenticated npm session and configure the trusted publisher. For each later release, run `npm version patch` (or `minor` / `major`), then push the version commit and tag with `git push origin main --follow-tags`. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
