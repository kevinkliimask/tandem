# Tandem

A collaborative whiteboard built with [Blood Realtime](https://github.com/kevinkliimask/blood-realtime). Draw together, drag notes and see where other people are pointing.

**[Open the live demo](https://blood-tandem.vercel.app/)** · [How it works](#how-it-works) · [Run locally](#run-locally)

Open the demo in two browser profiles or a private window. Double-click to add a sticky note, then move it while watching the second window. Tabs in the same profile share a guest name and color but have independent cursors.

The shared board is public and anyone can edit it. Use sample content only. Boards can disappear when the demo is redeployed or a snapshot expires. Use **Share** to copy a link that can wake the demo after a session ends.

## How it works

- [Board state](server/board.blood) uses one ordered feed for saved edits and a separate latest-value feed for presence. A pointer expires after five seconds of inactivity without disconnecting the person.
- [WebSocket delivery](server/live.blood) sends the initial board or the missing edits, then live changes. The [browser](web/app.js) uses Blood Realtime's `socketStream` to resume from its last applied ID. The server retains up to 64 edits for two minutes. Older positions and new server generations require a snapshot.
- [Document writes](server/document.blood) use HTTP and check the item's last accepted version. A stale write reloads the winning edit. Concurrent changes to different items can both succeed. Each accepted document is atomically saved before publication.
- [Rooms](server/rooms.blood) have separate histories, documents and participants. Click the board title to create one. Editor and viewer links grant access to anyone who holds them. Viewers can point and pan. The [server](server/main.blood) checks the board, session, tab token and role for changes. There are no user accounts or link revocation.

Each workspace has one shared board and up to 15 named boards. Each board supports 24 tabs and 256 items within 60 KiB of serialized data. The server accepts 32 WebSockets in total.

## Run locally

Use Git, curl, tar, shasum, Clang 16+ and Node.js 22+ on Apple silicon macOS or supported Linux. Run from the checkout root.

```sh
./setup
./build
./tandem
```

Open [localhost:39173](http://localhost:39173/). Set `TANDEM_PORT` to change the loopback port and `TANDEM_FILE` for the shared document path. Keep the document, its `.rooms` catalog and numbered documents together and outside version control.

[Setup](setup) reads the Blood Realtime revision from [package.lock](package.lock), fetches the compiled [TypeScript SDK](https://github.com/kevinkliimask/blood-realtime/tree/main/client) and uses its verified Blood 0.0.23 installer. [Build](build) checks the dependency graph, tests and lints the server, then compiles a release binary.

### Test collaboration

Install [Bun](https://bun.sh/) and Chrome for the integration tests. Each test starts its own server on a temporary port with isolated data.

```sh
bun install --frozen-lockfile
node smoke.mjs
node browser.mjs
```

[Socket tests](smoke.mjs) cover access, concurrent edits, connection limits and recovery. Add `--expiry` for idle deadlines. [Chrome tests](browser.mjs) cover two-way pointers, dragging, mobile viewing, shared guest identity, duplicate events and snapshot recovery.

## Deploy to Vercel

Use a current Vercel CLI with Sandbox support. Run `vercel link` once, check the selected project, then run `./deploy` to publish to production. Set `VERCEL_CLI` to select a specific CLI binary. The script compiles on a temporary Linux sandbox, verifies the Nginx config and bundles the executables. Use the script for each deployment because the generated assets are excluded from Git.

The [launcher](api/launch.js) redirects visitors to one named sandbox per deployment. [Nginx](nginx.conf) forwards the application headers and WebSocket upgrade to a loopback Blood server. A session lasts 15 minutes. On the next visit the launcher starts the server from the latest filesystem snapshot. The demo retains one snapshot with a one-day expiry. [Sandbox usage limits](https://vercel.com/docs/sandbox/pricing) apply.

## License

[MIT](LICENSE)
