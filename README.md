# Floor Ledger

Inventory, recipes, jobs, and assembly-sync tracker for a small manufacturing
floor. Two views: an **Admin Console** (inventory, recipes, orders, jobs,
requests, workers, activity log) and a **Worker Floor** view for logging
production against open jobs.

This is a Next.js port of a single-file HTML artifact. The app's logic was
kept as-is rather than rewritten into React components — see
[Architecture](#architecture) below for why, and what that means if you want
to extend it.

## Getting started

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

To build for production:

```bash
npm run build
npm start
```

Default admin password is `admin123` — change it from the app itself
(Admin Console → sign in → **Activity Log** tab → **Security** →
"Change Admin Password") or by editing `blankState()` in
`public/scripts/floor-ledger-app.js`.

## Deploying

This is a standard Next.js app — deploys as-is to Vercel, Netlify, or any
Node host:

```bash
vercel
```

or push to GitHub and import the repo in the Vercel dashboard.

## Architecture

The original artifact is ~1,750 lines of vanilla JavaScript that renders the
whole UI by direct DOM manipulation (`document.createElement`,
`innerHTML`, event handlers wired up by hand) — there's no React, no
virtual DOM, no component tree. Rather than rewrite that logic into React
components (high risk of subtly breaking business logic like the BOM
explosion engine, cutting-yield recipes, and job versioning, for a purely
cosmetic gain), this port keeps the script byte-for-byte and gives it a
proper place to live in a Next.js project:

```
app/
  layout.tsx        — <html>/<head>, fonts, global metadata
  page.tsx           — renders the static shell divs the app mounts into,
                        then loads the scripts below via next/script
  globals.css        — the app's original stylesheet, unchanged
public/
  scripts/
    storage-shim.js       — see below
    floor-ledger-app.js   — the original app logic, unchanged
app/
  api/
    storage/route.ts  — server-side get/set/delete backed by Vercel KV
```

`page.tsx` renders three empty containers (`#layout`, `#modal-root`,
`#toast-root`) plus the topbar/ticker markup, then loads
`floor-ledger-app.js` client-side. From that point on, the script owns those
containers directly — React never re-renders into them, so there's no
conflict between the two rendering models.

### Storage

The original artifact ran inside Claude.ai and persisted state through a
platform-provided `window.storage.get/set` API (a hosted key-value store).
That API doesn't exist outside Claude.ai, so `storage-shim.js` re-implements
the same `get(key, shared)` / `set(key, value, shared)` contract — now on
top of `app/api/storage/route.ts`, a server-side route backed by a real
Redis database via the **Vercel Marketplace → Upstash** integration
(Vercel's own standalone "KV" product was discontinued; Upstash Redis
through the Marketplace is the current path), instead of `localStorage`.
This means:

- Data is shared across every device/browser hitting this deployment — the
  actual fix for the "why doesn't my other device see the same data"
  problem.
- One-time setup in the Vercel dashboard: Project → **Storage** → browse
  the **Marketplace Database Providers** → **Upstash** → create a Redis
  database → connect it to this project. Vercel auto-injects credentials
  as env vars; no code changes needed (the route checks both common naming
  schemes the integration might use).
- The `shared` flag is still accepted for signature-compatibility but
  effectively always shared now, same as it always was for this app (the
  app itself only ever calls `get`/`set` with `shared: true`).

**Known limitation — not yet hardened:** `/api/storage` has no
authentication of its own. The app's admin/worker login checks all happen
client-side (a password/PIN typed into a form, checked in JavaScript), so
anyone who finds the deployed URL and knows to hit `/api/storage?key=mrp_state_v2`
directly can read or overwrite all data — including the stored admin
passwords, which are plain text — without ever going through a login
screen. That was already somewhat true with a public artifact link, but a
real public URL raises the stakes. If this matters for your use case (and
for a live factory system holding real admin credentials, it probably
does), the fix is to move authentication server-side: hash passwords, issue
a signed session cookie on login, and check that cookie in the API route
before allowing reads/writes. Worth doing before this becomes the system
of record.

### Why not "real" React components?

You certainly can incrementally port panels (Inventory, Recipes, Jobs, etc.)
into React components over time — the code is organized into clearly
separated `render*Panel()` functions that map naturally onto components. The
trickiest parts to preserve carefully during any such migration are:

- `explodeOrder()` — the recursive BOM (bill of materials) explosion engine
- `createJob()` / `completeJob()` / `submitCuttingRun()` / `undoLastEntry()`
  — job execution against a **snapshotted** recipe, so editing a recipe
  later never changes jobs already in flight
- The Excel import/export parsing (`parseImportRows`, `parseItemsRows`,
  `applyImportGroups`) built on SheetJS

## Tech

- [Next.js 14](https://nextjs.org/) (App Router)
- [SheetJS (xlsx)](https://sheetjs.com/) for Excel import/export, loaded via CDN
- No other runtime dependencies — the app logic is plain JavaScript
