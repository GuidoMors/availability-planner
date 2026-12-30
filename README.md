# Availability Planner API

The API is a TypeScript Cloudflare Worker using Prisma ORM with Cloudflare D1. The React/Vite client is maintained in the sibling `commontime` repository and is deployed separately to Cloudflare Pages. The old SQLite file is retained locally as the source for a deliberate D1 data import; it is not used by the Worker.

## Requirements

- Node.js 22.13 or newer (includes the built-in SQLite module used by the data migration tools)
- A Cloudflare account for D1/Worker deployment

## Local development

From this repository root:

1. Install packages:
   ```bash
   npm install
   ```
2. Copy `server/.dev.vars.example` to `server/.dev.vars`. Accounts come from Voedgoem, so also run `voedgoem-server` locally on another port (`npm run dev -- --port 8788`); Wrangler connects the two.
3. Create a local D1 database and apply the schema:
   ```bash
   npm run db:migrate:local
   ```
4. Start the Worker:
   ```bash
   npm run dev
   ```
   Wrangler serves the local API at `http://localhost:8787`.
5. In `commontime`, run `npm install` and `npm run dev`. Vite proxies `/api` to the local Worker at port 8787.

Local D1 data is separate from `server/availability.db`. To use the imported schedules locally, export the SQLite data and execute the resulting SQL against local D1 as described in the migration section below.

## Create and deploy Cloudflare D1 + Worker

From the backend repository root:

1. Authenticate with Wrangler and create the database:
   ```bash
   npx wrangler login
   npx wrangler d1 create availability-planner
   ```
2. Copy the returned `database_id` into `server/wrangler.jsonc`, replacing the all-zero placeholder. Keep the binding name `DB` and database name `availability-planner`.
3. Configure the production values in `server/wrangler.jsonc`:
   - `CORS_ORIGINS`: the exact site origin (comma-separate additional trusted origins)
4. Apply any new D1 migrations:
   ```bash
   npm run db:migrate:remote
   ```
5. Deploy `voedgoem-api` first: this Worker binds to its `Accounts` entrypoint.
6. Deploy:
   ```bash
   npm run deploy
   ```

## Import existing SQLite data into D1

The existing `server/availability.db` is ignored by Git and stays unchanged by this procedure. Back it up before migrating. The importer refuses to export a database with missing tables or foreign-key violations.

1. Create the remote D1 database and apply the schema as above.
2. From the backend repository root, export a data-only SQL file:
   ```bash
   npm run db:export-sqlite
   ```
   It creates ignored `server/d1-import.sql`; this contains account and schedule data, so do not commit or share it.
3. Import the data:
   ```bash
   npx wrangler d1 execute availability-planner --remote --config server/wrangler.jsonc --file=server/d1-import.sql
   ```
   For local development, use `--local` in place of `--remote`:
   ```bash
   npx wrangler d1 execute availability-planner --local --config server/wrangler.jsonc --file=server/d1-import.sql
   ```
4. Verify row counts before switching the Pages site to the Worker. For example:
   ```bash
   npx wrangler d1 execute availability-planner --remote --config server/wrangler.jsonc --command="SELECT (SELECT COUNT(*) FROM \"User\") AS users, (SELECT COUNT(*) FROM \"StandardSlot\") AS standard_slots, (SELECT COUNT(*) FROM \"PlannerGroup\") AS groups;"
   ```
   Compare these values with the table counts printed by the export script. Also test login/session behavior, schedules, groups, and representative shared views before directing users to the new API. Keep the SQLite and PostgreSQL source copies unchanged until the D1 import has been verified.

The D1 migration creates the schema and Worker rate-limit table; the export script imports rows only and does not overwrite schema or migration records.

## Accounts

Accounts, passwords, recovery keys and sessions live in Voedgoem (`voedgoem-server/src/accounts-entrypoint.ts`). This Worker calls them over the `ACCOUNTS` service binding. A planner `User` row is linked by `accountId` and is created on someone's first visit. The `passwordHash`, `recoveryKeyHash` and `user_sessions` data in this database is no longer used.

`server/scripts/link-accounts.mjs` links the users from before this change. It prints a plan unless `--apply` is given:
```bash
node server/scripts/link-accounts.mjs <voedgoem-server folder> --remote
```

## Dutch time

A week is the date of its Monday, a day has 96 quarters, and all of them are Dutch time (Europe/Amsterdam). `server/src/dutch-time.ts` turns them into moments.

## Folders and quests

Only administrators make groups and folders. An administrator who makes a group owns it and can give it to a member.

The class `Planner` in `server/src/index.ts` is the way in for Urchin, over a service binding. When a GM accepts a group for a quest, Urchin makes a group here (`questId`) in the folder *Urchin*, owned by that GM. Its members, folder and end are decided in Urchin, so the site refuses to change those. Deploy this Worker before an Urchin version that needs a new method.

## Administration

The `groomp` account is promoted to administrator by the admin-users migration. Apply migrations to existing databases before deployment; the SQLite data export also grants administrator status to `groomp` after inserting imported users, so the documented export-then-import workflow preserves the promotion.

Administrators see an **Admin** page with the folders and a list of registered usernames, join dates, and recovery-key status. They can generate a replacement recovery key for any account. This needs admin rights on Voedgoem too, because the key opens the account on both sites. Each generated key is displayed once and only its SHA-256 hash is stored; generating a replacement invalidates the prior key. Administrators should share keys privately with the account owner.

## Useful commands

- `npm run typecheck` — check Worker and generated Prisma Client types
- `node --test --experimental-strip-types server/src/*.test.mjs` — run the tests
- `npm run build` — Prisma generation and Wrangler dry-run bundle
- `npm run db:generate` — regenerate the Prisma Client
- `npm run db:migrate:local` / `npm run db:migrate:remote` — apply D1 migrations
- `npm run db:export-sqlite` — export the local SQLite data for import
- `npm run deploy` — deploy the Worker

For Cloudflare Pages build settings and frontend configuration, see the separate `commontime` repository README.

The group schedule API includes the names, colours, and selected-group members of overlapping group reservations. Deploy the Worker before a frontend version that uses these details.

Weekly and alternating-week group reservations reject conflicts with other groups, including future specific-week bookings in the affected recurring weeks.
