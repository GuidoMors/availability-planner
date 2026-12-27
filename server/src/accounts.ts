import type { D1Database } from "@cloudflare/workers-types";

export interface Account { id: string; username: string }
interface Credentials { username: string; password: string }
interface Client { ip: string; origin: string | null }
export type AccountError = { ok: false; status: number; error: string; retryAfter: string | null };
type Result<T> = ({ ok: true } & T) | AccountError;

/** The `Accounts` entrypoint of the voedgoem-api Worker (voedgoem-server/src/accounts-entrypoint.ts). */
export interface AccountsService {
  login(credentials: Credentials, client: Client): Promise<Result<{ account: Account; cookie: string }>>;
  register(credentials: Credentials, client: Client): Promise<Result<{ account: Account; recoveryKey: string; cookie: string }>>;
  resetPassword(username: string, recoveryKey: string, password: string): Promise<Result<object>>;
  session(token: string): Promise<Account | null>;
  logout(token: string | null, origin: string | null): Promise<{ cookie: string }>;
  accountsWithRecoveryKey(): Promise<string[]>;
  createRecoveryKey(adminToken: string, accountId: string): Promise<Result<{ recoveryKey: string }>>;
}

export interface PlannerUser { id: string; username: string; isAdmin: boolean }

/** Finds the planner user of a shared account, and creates it on the first visit. */
export async function plannerUser(db: D1Database, account: Account): Promise<PlannerUser> {
  const find = () => db.prepare('SELECT "id", "username", "isAdmin" FROM "User" WHERE "accountId" = ?1')
    .bind(account.id).first<{ id: string; username: string; isAdmin: number }>();
  let row = await find();
  if (!row) {
    // Never link by username alone: that could hand over someone else's schedule.
    // DO NOTHING on the account covers two first requests at once. passwordHash is unused but NOT NULL.
    await db.batch([
      db.prepare(`INSERT INTO "User" ("id", "username", "passwordHash", "accountId", "createdAt") VALUES (?1, ?2, '', ?3, ?4) ON CONFLICT("accountId") DO NOTHING`)
        .bind(crypto.randomUUID(), account.username, account.id, new Date().toISOString()),
      db.prepare(`
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 671)
        INSERT INTO "StandardSlot" ("id", "userId", "day", "slot", "available")
        SELECT lower(hex(randomblob(16))), u."id", n.i / 96, n.i % 96, 0 FROM "User" u, n WHERE u."accountId" = ?1
        ON CONFLICT("userId", "day", "slot") DO NOTHING
      `).bind(account.id)
    ]);
    row = await find();
    if (!row) throw new Error("The planner user could not be created.");
  }
  return { ...row, isAdmin: row.isAdmin === 1 };
}
