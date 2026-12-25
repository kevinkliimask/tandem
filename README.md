# Tandem

A collaborative whiteboard built with [Blood Realtime](https://github.com/kevinkliimask/blood-realtime). Draw together, drag notes and see where other people are pointing.

**[Open the live demo](https://blood-tandem.vercel.app/)** · [How it works](#how-it-works) · [Run locally](#run-locally)

Choose **Create board** to start with a blank canvas. Double-click to add a note. Open **Share** and copy the editor link into a second browser profile to try live collaboration. A viewer link lets people pan, zoom and point. You can also paste either link or its 24-character ID into **Join**.

**Treat each link as an invitation.** Anyone with the ID can join with its permissions. IDs appear in the URL path (`/b/<id>`) and may appear in browser history and server logs. There are no accounts, link revocation or content moderation. Use sample content only. Redeploying the demo or losing its sandbox snapshot resets all boards.

## How it works

- [Board state](server/board.blood) uses one ordered feed for saved edits and a separate latest-value feed for presence. A pointer expires after five seconds of inactivity without disconnecting the person.
- [WebSocket delivery](server/live.blood) sends the initial board or the missing edits, then live changes. The [browser](web/app.ts) uses Blood Realtime's `socketStream` to resume from its last applied ID. The server retains up to 64 edits for two minutes. Older positions and new server generations require a snapshot.
- [Document writes](server/document.blood) use HTTP and check the item's last accepted version. A stale write reloads the winning edit. Concurrent changes to different items can both succeed. Each accepted document is atomically saved before publication.
- [Rooms](server/rooms.blood) have separate histories, documents and participants. The [start page](web/home.ts) creates two distinct [Cuid2](https://github.com/paralleldrive/cuid2) IDs per board. It never lists boards or subscribes to a feed. The [server](server/main.blood) checks the board, session, tab token and role for changes.

Each workspace has up to 16 boards. Each board supports 24 tabs and 256 items within 60 KiB of serialized data. The server accepts 32 WebSockets in total.

## Run locally

Use Git, curl, tar, shasum, Clang 16+, Node.js 22.14+ and [Bun](https://bun.sh/) on Apple silicon macOS or supported Linux. Run from the checkout root.

```sh
./setup
./build
./tandem
```

Open [localhost:39173](http://localhost:39173/). Set `TANDEM_PORT` to change the loopback port and `TANDEM_FILE` for the storage prefix. Keep the `.rooms` catalog and numbered documents together and outside version control. Use a fresh prefix for this version.

[Setup](setup) reads the Blood Realtime revision from [package.lock](package.lock), fetches the matching [TypeScript SDK](https://github.com/kevinkliimask/blood-realtime/tree/main/client) and uses its verified Blood 0.0.23 installer. [Build](build) checks the TypeScript project, bundles the browser code, tests and lints the Blood server, then compiles a release binary.

### Test collaboration

Install Chrome for the integration tests. Each test starts its own server on a temporary port with isolated data.

```sh
bun run test
```

[Socket tests](smoke.ts) cover access, concurrent edits, connection limits and recovery. Run `node --experimental-strip-types smoke.ts --expiry` for idle deadlines. [Chrome tests](browser.ts) cover two-way pointers, dragging, mobile viewing, shared guest identity, duplicate events and snapshot recovery.

## Deploy to Vercel

Connect the GitHub repository to a Vercel project with Node.js 26, Fluid compute and Sandbox access. Pushes to `main` deploy production. Other branches get isolated previews.

[The build](vercel-build.ts) compiles and tests the Blood server in a temporary Linux sandbox, verifies Nginx and bundles the browser using the same Blood Realtime revision. Generated files stay out of Git. [Vercel settings](vercel.json) run this build automatically.

[The gateway](api/live.ts) serves HTTP and WebSockets on the project domain. It checks the browser origin and forwards Tandem requests to a single named runtime sandbox per deployment. [Nginx](nginx.conf) passes the requests to the loopback Blood server. A session lasts 15 minutes. The next request resumes the latest filesystem snapshot, which expires after one day. [Sandbox usage limits](https://vercel.com/docs/sandbox/pricing) apply.

## License

[MIT](LICENSE)
