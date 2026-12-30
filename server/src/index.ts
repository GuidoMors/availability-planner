import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaD1 } from "@prisma/adapter-d1";
import { PrismaClient } from "./generated/prisma/client";
import { z } from "zod";
import { WorkerApp, rateLimit, type WorkerEnv, type WorkerRequest as Request, type WorkerResponse as Response } from "./worker-app.js";
import { groupScheduleSlots, weekParity } from "./group-schedule.js";
import { WorkerEntrypoint } from "cloudflare:workers";
import { plannerUser, type Account, type AccountError } from "./accounts.js";
import { addDays, dutchWeekStart, sessionsOf } from "./dutch-time.js";

const prismaContext = new AsyncLocalStorage<PrismaClient>();
const prisma = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = prismaContext.getStore();
    if (!client) throw new Error("Prisma Client was accessed outside a Worker request.");
    const value = Reflect.get(client, property, client) as unknown;
    return typeof value === "function" ? value.bind(client) : value;
  }
});
const app = new WorkerApp();
const authLimiter = rateLimit(10, 15 * 60 * 1000);
const resetLimiter = rateLimit(5, 60 * 60 * 1000);

function asyncRoute(fn: (req: Request, res: Response, next: (error?: unknown) => void) => Promise<unknown>) {
  return (req: Request, res: Response, next: (error?: unknown) => void) => Promise.resolve(fn(req, res, next)).catch(next);
}
function requireAuth(req: Request, res: Response, next: (error?: unknown) => void) {
  if (!req.session.userId) return res.status(401).json({ error: "Please log in." });
  next();
}
function requireAdmin(req: Request, res: Response, next: (error?: unknown) => void) {
  if (!req.session.user?.isAdmin) return res.status(403).json({ error: "Administrator access is required." });
  next();
}
const accountError = (res: Response, failure: AccountError) => res.status(failure.status).json({ error: failure.error });
const usernameSchema = z.string().trim().min(2).max(24).regex(/^[a-zA-Z0-9_]+$/, "Use letters, numbers, and underscores only.");
const slotsSchema = z.array(z.object({ day: z.number().int().min(0).max(6), slot: z.number().int().min(0).max(95), available: z.boolean() })).max(672);
const weekSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const validWeekStart = (s: string) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.getUTCDay() === 1 && d.toISOString().slice(0, 10) === s;
};
async function getStandard(userId: string): Promise<boolean[][]> {
  // "available" = 1 stands in the text on purpose: only then the database uses the index with just those rows.
  const rows = await prisma.$queryRaw<{ day: number; slot: number }[]>`SELECT "day", "slot" FROM "StandardSlot" WHERE "userId" = ${userId} AND "available" = 1`;
  const grid = Array.from({ length: 7 }, () => Array<boolean>(96).fill(false));
  for (const r of rows) grid[r.day][r.slot] = true;
  return grid;
}
async function getEffectiveWeek(userId: string, weekStart: string): Promise<boolean[][]> {
  const grid = await getStandard(userId);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { biweeklyAnchorWeekStart: true } });
  if (user?.biweeklyAnchorWeekStart) {
    const biweekly = await prisma.biweeklySlot.findMany({ where: { userId, groupId: null, parity: weekParity(weekStart, user.biweeklyAnchorWeekStart) } });
    if (biweekly.length) {
      for (const row of biweekly) grid[row.day][row.slot] = row.groupId === null && row.available;
    }
  }
  const custom = await prisma.customWeek.findUnique({ where: { userId_weekStart: { userId, weekStart: new Date(`${weekStart}T00:00:00.000Z`) } }, include: { slots: true } });
  if (custom) for (const s of custom.slots) grid[s.day][s.slot] = s.available;
  return grid;
}
async function getBiweeklyWeek(userId: string, weekStart: string): Promise<boolean[][]> {
  const grid = await getStandard(userId);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { biweeklyAnchorWeekStart: true } });
  if (!user?.biweeklyAnchorWeekStart) return grid;
  const biweekly = await prisma.biweeklySlot.findMany({ where: { userId, groupId: null, parity: weekParity(weekStart, user.biweeklyAnchorWeekStart) } });
  if (biweekly.length) for (const slot of biweekly) grid[slot.day][slot.slot] = slot.available;
  return grid;
}
async function getCustomWeek(userId: string, weekStart: string): Promise<boolean[][]> {
  const grid = await getBiweeklyWeek(userId, weekStart);
  const custom = await prisma.customWeek.findUnique({ where: { userId_weekStart: { userId, weekStart: monday(weekStart) } }, include: { slots: true } });
  if (custom) for (const slot of custom.slots) grid[slot.day][slot.slot] = slot.available;
  return grid;
}
function flatten(grid: boolean[][]) {
  return grid.flatMap((day, d) => day.map((available, slot) => ({ day: d, slot, available })));
}

// The same colours as PAINT in commontime/src/schedule.ts. Dark letters have to be readable on them.
const GROUP_COLORS = ["#d8cf5e", "#dd9e62", "#8fc6ba", "#b8a5e3", "#f08c7f", "#a9b777", "#8db4e2", "#e3a5c8", "#c9aa5e", "#b3b3b5"];
/** Groups of a quest go here by themselves; admins cannot fill or remove it. */
const QUEST_FOLDER = "urchin";
const QUEST_ERROR = "This group belongs to a quest. Who is in it, and when it ends, is decided in Urchin.";
function hslToHex(h: number, s: number, l: number) {
  s /= 100; l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1))))).toString(16).padStart(2, "0");
  return `#${f(0)}${f(8)}${f(4)}`;
}
async function pickGroupColor() {
  const used = new Set((await prisma.plannerGroup.findMany({ select: { color: true } })).map(g => g.color.toLowerCase()));
  const free = GROUP_COLORS.find(c => !used.has(c));
  if (free) return free;
  // Palette exhausted: generate more distinct hues.
  for (let n = used.size; n < used.size + 1000; n++) {
    const c = hslToHex((n * 137.508) % 360, 55, 72);
    if (!used.has(c)) return c;
  }
  return GROUP_COLORS[0];
}
const monday = (weekStart: string) => new Date(`${weekStart}T00:00:00.000Z`);
const currentWeekStart = () => dutchWeekStart();
const participantWhere = (userId: string) => ({ OR: [{ ownerId: userId }, { members: { some: { userId } } }] });
async function isParticipant(userId: string, groupId: string) {
  return !!(await prisma.plannerGroup.findFirst({ where: { id: groupId, ...participantWhere(userId) }, select: { id: true } }));
}
const emptyGrid = () => Array.from({ length: 7 }, () => Array<boolean>(96).fill(false));
/** Group assignments are stored on the owner and shared with every participant. */
async function getGroupLayers(_userId: string, groupIds: string[], weekStart?: string, includeCustom = true, includeBiweekly = true): Promise<Map<string, boolean[][]>> {
  const layers = new Map<string, boolean[][]>(groupIds.map(id => [id, emptyGrid()]));
  if (!groupIds.length) return layers;
  const groups = await prisma.plannerGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, ownerId: true } });
  const ownerByGroup = new Map(groups.map(group => [group.id, group.ownerId]));
  const ownerIds = [...new Set(groups.map(group => group.ownerId))];
  const standard = await prisma.groupStandardSlot.findMany({ where: { userId: { in: ownerIds }, groupId: { in: groupIds } } });
  for (const r of standard) if (ownerByGroup.get(r.groupId) === r.userId) layers.get(r.groupId)![r.day][r.slot] = true;
  if (weekStart) {
    if (includeBiweekly) {
      const owners = await prisma.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, biweeklyAnchorWeekStart: true } });
      const anchorByOwner = new Map(owners.map(owner => [owner.id, owner.biweeklyAnchorWeekStart]));
      const schedules = await prisma.groupBiweeklySchedule.findMany({
        where: { groupId: { in: groupIds } },
        include: { slots: true }
      });
      for (const group of groups) {
        const anchor = anchorByOwner.get(group.ownerId);
        if (!anchor) continue;
        const schedule = schedules.find(row => row.groupId === group.id && row.parity === weekParity(weekStart, anchor));
        if (!schedule) continue;
        const grid = layers.get(group.id)!;
        for (const row of grid) row.fill(false);
        for (const slot of schedule.slots) grid[slot.day][slot.slot] = true;
      }
    }
    if (includeCustom) {
      const custom = await prisma.groupCustomSlot.findMany({ where: { userId: { in: ownerIds }, groupId: { in: groupIds }, weekStart: monday(weekStart) } });
      for (const r of custom) if (ownerByGroup.get(r.groupId) === r.userId) layers.get(r.groupId)![r.day][r.slot] = r.available;
    }
  }
  return layers;
}
async function groupLayerPayload(userId: string, groups: { id: string; name: string; color: string }[], weekStart: string, includeCustom = true) {
  const layers = await getGroupLayers(userId, groups.map(g => g.id), weekStart, includeCustom);
  return groups.map(g => ({ id: g.id, name: g.name, color: g.color, slots: flatten(layers.get(g.id)!) }));
}
async function getAllGroupAssignmentLayers(groupIds: string[]) {
  const layers = await getGroupLayers("", groupIds);
  if (!groupIds.length) return layers;
  const groups = await prisma.plannerGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, ownerId: true } });
  const [biweekly, custom] = await Promise.all([
    prisma.groupBiweeklySchedule.findMany({ where: { groupId: { in: groupIds } }, include: { slots: true } }),
    prisma.groupCustomSlot.findMany({
      where: { available: true, weekStart: { gte: monday(currentWeekStart()) }, OR: groups.map(group => ({ groupId: group.id, userId: group.ownerId })) },
      select: { groupId: true, day: true, slot: true }
    })
  ]);
  for (const schedule of biweekly) for (const slot of schedule.slots) layers.get(schedule.groupId)![slot.day][slot.slot] = true;
  for (const slot of custom) layers.get(slot.groupId)![slot.day][slot.slot] = true;
  return layers;
}
async function hasGroupAssignmentConflict(groupId: string, slots: { day: number; slot: number }[], weekStart?: string, ignoredGroupIds: string[] = [], recurringBiweekly = false) {
  if (!slots.length) return false;
  const group = await prisma.plannerGroup.findUnique({
    where: { id: groupId },
    select: { ownerId: true, members: { select: { userId: true } } }
  });
  if (!group) return true;
  const participants = [...new Set([group.ownerId, ...group.members.map(member => member.userId)])];
  const slotKeys = new Set(slots.map(slot => `${slot.day}:${slot.slot}`));
  for (const userId of participants) {
    const groups = await prisma.plannerGroup.findMany({ where: participantWhere(userId), select: { id: true } });
    const otherIds = groups.map(item => item.id).filter(id => id !== groupId && !ignoredGroupIds.includes(id));
    const layers = await getGroupLayers(userId, otherIds, weekStart, !recurringBiweekly);
    for (const layer of layers.values()) for (let d = 0; d < 7; d++) for (let s = 0; s < 96; s++) {
      if (layer[d][s] && slotKeys.has(`${d}:${s}`)) return true;
    }
    if (!weekStart && otherIds.length) {
      const groupOwners = await prisma.plannerGroup.findMany({ where: { id: { in: otherIds } }, select: { id: true, ownerId: true } });
      const [biweekly, custom] = await Promise.all([
        prisma.groupBiweeklySchedule.findMany({ where: { groupId: { in: otherIds } }, include: { slots: true } }),
        prisma.groupCustomSlot.findMany({
          where: { available: true, weekStart: { gte: monday(currentWeekStart()) }, OR: groupOwners.map(other => ({ groupId: other.id, userId: other.ownerId })), AND: [{ OR: slots }] },
          select: { day: true, slot: true }
        })
      ]);
      if (custom.length || biweekly.some(schedule => schedule.slots.some(slot => slotKeys.has(`${slot.day}:${slot.slot}`)))) return true;
    }
    if (recurringBiweekly && weekStart && otherIds.length) {
      const groupOwners = await prisma.plannerGroup.findMany({ where: { id: { in: otherIds } }, select: { id: true, ownerId: true } });
      const custom = await prisma.groupCustomSlot.findMany({
        where: { available: true, weekStart: { gte: monday(currentWeekStart()) }, OR: groupOwners.map(other => ({ groupId: other.id, userId: other.ownerId })), AND: [{ OR: slots }] },
        select: { weekStart: true }
      });
      if (custom.some(slot => weekParity(slot.weekStart.toISOString().slice(0, 10), monday(weekStart)) === 0)) return true;
    }
  }
  return false;
}
async function hasConflictingGroupAssignments(groups: { groupId: string; slots: { day: number; slot: number; available: boolean }[] }[]) {
  const records = await prisma.plannerGroup.findMany({
    where: { id: { in: groups.map(group => group.groupId) } },
    select: { id: true, ownerId: true, members: { select: { userId: true } } }
  });
  const assignmentByPersonSlot = new Set<string>();
  for (const assignment of groups) {
    const record = records.find(group => group.id === assignment.groupId);
    if (!record) return true;
    const participants = [...new Set([record.ownerId, ...record.members.map(member => member.userId)])];
    for (const slot of assignment.slots) if (slot.available) for (const userId of participants) {
      const key = `${userId}:${slot.day}:${slot.slot}`;
      if (assignmentByPersonSlot.has(key)) return true;
      assignmentByPersonSlot.add(key);
    }
  }
  return false;
}
app.get("/api/health", (_req, res) => res.json({ ok: true }));
// Accounts are shared with Voedgoem, which checks passwords and owns the login session.
const credentialsSchema = z.object({ username: z.string().max(100), password: z.string().max(200) });
app.post("/api/auth/register", authLimiter, asyncRoute(async (req, res) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter username and password." });
  const result = await req.env.ACCOUNTS.register(parsed.data, { ip: req.ip, origin: req.origin });
  if (!result.ok) return accountError(res, result);
  const user = await plannerUser(req.env.DB, result.account);
  res.setCookie(result.cookie).status(201).json({ user, recoveryKey: result.recoveryKey });
}));
app.post("/api/auth/login", authLimiter, asyncRoute(async (req, res) => {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter username and password." });
  const result = await req.env.ACCOUNTS.login(parsed.data, { ip: req.ip, origin: req.origin });
  if (!result.ok) return accountError(res, result);
  const user = await plannerUser(req.env.DB, result.account);
  res.setCookie(result.cookie).json({ user });
}));
app.post("/api/auth/logout", asyncRoute(async (req, res) => {
  const { cookie } = await req.env.ACCOUNTS.logout(req.session.token, req.origin);
  res.setCookie(cookie).status(204).end();
}));
app.get("/api/auth/me", (req, res) => res.json({ user: req.session.user }));
app.get("/api/admin/users", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const [users, withKey] = await Promise.all([
    prisma.user.findMany({ orderBy: { username: "asc" }, select: { id: true, username: true, createdAt: true, isAdmin: true, accountId: true } }),
    req.env.ACCOUNTS.accountsWithRecoveryKey()
  ]);
  const keys = new Set(withKey);
  res.json({ users: users.map(({ accountId, ...user }) => ({ ...user, hasRecoveryKey: accountId !== null && keys.has(accountId) })) });
}));
app.post("/api/admin/users/:id/recovery-key", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { accountId: true } });
  if (!user?.accountId) return res.status(404).json({ error: "User not found." });
  const result = await req.env.ACCOUNTS.createRecoveryKey(req.session.token!, user.accountId);
  if (!result.ok) return accountError(res, result);
  res.json({ recoveryKey: result.recoveryKey });
}));
app.post("/api/auth/recover", resetLimiter, asyncRoute(async (req, res) => {
  const parsed = credentialsSchema.extend({ recoveryKey: z.string().max(200) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter your username, recovery key, and a new password of at least 6 characters." });
  const result = await req.env.ACCOUNTS.resetPassword(parsed.data.username, parsed.data.recoveryKey, parsed.data.password);
  if (!result.ok) return accountError(res, result);
  res.json({ message: "Password updated. Sign in with your new password." });
}));

app.get("/api/schedule/standard", requireAuth, asyncRoute(async (req, res) => {
  const userId = req.session.userId!;
  const groups = await prisma.plannerGroup.findMany({ where: participantWhere(userId), select: { id: true, name: true, color: true }, orderBy: { createdAt: "asc" } });
  const layers = await getGroupLayers(userId, groups.map(group => group.id));
  res.json({ slots: flatten(await getStandard(userId)), groups: groups.map(group => ({ ...group, slots: flatten(layers.get(group.id)!) })) });
}));
app.put("/api/schedule/standard", requireAuth, asyncRoute(async (req, res) => {
  const parsed = slotsSchema.safeParse(req.body.slots);
  if (!parsed.success || parsed.data.length !== 672) return res.status(400).json({ error: "Send all 672 weekly slots." });
  const userId = req.session.userId!;
  const current = await getStandard(userId);
  const biweekly = await prisma.biweeklySlot.findMany({ where: { userId, groupId: null }, select: { parity: true, day: true, slot: true, available: true } });
  const custom = await prisma.customSlot.findMany({ where: { customWeek: { userId } }, select: { id: true, day: true, slot: true, available: true } });
  const incoming = new Map(parsed.data.map(slot => [`${slot.day}:${slot.slot}`, slot.available]));
  const biweeklyOverrides = biweekly.filter(row => row.available !== current[row.day][row.slot] && row.available !== incoming.get(`${row.day}:${row.slot}`));
  const redundantCustomIds = custom.filter(row => row.available === incoming.get(`${row.day}:${row.slot}`)).map(row => row.id);
  const statements = [
    req.env.DB.prepare('DELETE FROM "BiweeklySlot" WHERE "userId" = ?1 AND "groupId" IS NULL').bind(userId),
    req.env.DB.prepare(`
      UPDATE "StandardSlot"
      SET "available" = json_extract(slot.value, '$.available')
      FROM json_each(?1) AS slot
      WHERE "StandardSlot"."userId" = ?2
        AND "StandardSlot"."day" = json_extract(slot.value, '$.day')
        AND "StandardSlot"."slot" = json_extract(slot.value, '$.slot')
    `).bind(JSON.stringify(parsed.data), userId),
    ...(redundantCustomIds.length ? [
      req.env.DB.prepare(`
        DELETE FROM "CustomSlot"
        WHERE "id" IN (SELECT value FROM json_each(?1))
      `).bind(JSON.stringify(redundantCustomIds))
    ] : []),
    ...(biweeklyOverrides.length ? [
      req.env.DB.prepare(`
        INSERT INTO "BiweeklySlot" ("id", "userId", "groupId", "parity", "day", "slot", "available")
        SELECT json_extract(slot.value, '$.id'), ?1, NULL,
          json_extract(slot.value, '$.parity'),
          json_extract(slot.value, '$.day'),
          json_extract(slot.value, '$.slot'),
          json_extract(slot.value, '$.available')
        FROM json_each(?2) AS slot
      `).bind(userId, JSON.stringify(biweeklyOverrides.map(row => ({ ...row, id: crypto.randomUUID() }))))
    ] : [])
  ];
  await req.env.DB.batch(statements);
  res.json({ slots: flatten(await getStandard(userId)) });
}));
app.get("/api/schedule/custom/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const custom = await prisma.customWeek.findUnique({ where: { userId_weekStart: { userId: req.session.userId!, weekStart: new Date(`${weekStart}T00:00:00.000Z`) } }, include: { slots: true } });
  res.json({ weekStart, hasCustom: !!custom, baseSlots: flatten(await getBiweeklyWeek(req.session.userId!, weekStart)), slots: flatten(await getCustomWeek(req.session.userId!, weekStart)) });
}));
app.put("/api/schedule/custom/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string") return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  if (!weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const parsed = slotsSchema.safeParse(req.body.slots);
  if (!parsed.success || parsed.data.length !== 672) return res.status(400).json({ error: "Send all 672 slots." });
  const userId = req.session.userId!;
  const base = await getBiweeklyWeek(userId, weekStart);
  const custom = await prisma.customWeek.upsert({
    where: { userId_weekStart: { userId, weekStart: new Date(`${weekStart}T00:00:00.000Z`) } },
    create: { userId, weekStart: new Date(`${weekStart}T00:00:00.000Z`) },
    update: {}
  });
  await prisma.$transaction([
    prisma.customSlot.deleteMany({ where: { customWeekId: custom.id } }),
    prisma.customSlot.createMany({ data: parsed.data.filter(s => base[s.day][s.slot] !== s.available).map(s => ({ customWeekId: custom.id, ...s })) })
  ]);
  res.json({ weekStart, hasCustom: true, baseSlots: flatten(base), slots: flatten(await getCustomWeek(userId, weekStart)) });
}));
app.delete("/api/schedule/custom/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const custom = await prisma.customWeek.findUnique({ where: { userId_weekStart: { userId: req.session.userId!, weekStart: monday(weekStart) } }, select: { id: true } });
  if (custom) await prisma.customWeek.delete({ where: { id: custom.id } });
  res.status(204).end();
}));
app.get("/api/schedule/finished/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const row = await prisma.weekCompletion.findUnique({ where: { userId_weekStart: { userId: req.session.userId!, weekStart: monday(weekStart) } }, select: { id: true } });
  res.json({ weekStart, finished: !!row });
}));
app.put("/api/schedule/finished/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const parsed = z.object({ finished: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Send finished as true or false." });
  const userId = req.session.userId!;
  if (parsed.data.finished) {
    await prisma.weekCompletion.upsert({ where: { userId_weekStart: { userId, weekStart: monday(weekStart) } }, create: { userId, weekStart: monday(weekStart) }, update: {} });
  } else {
    await prisma.weekCompletion.deleteMany({ where: { userId, weekStart: monday(weekStart) } });
  }
  res.json({ weekStart, finished: parsed.data.finished });
}));
/** Which hours differ from the usual week, and why. */
async function getOverrides(userId: string, weekStart: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { biweeklyAnchorWeekStart: true } });
  const select = { day: true, slot: true, available: true };
  const [biweekly, customWeek] = await Promise.all([
    user?.biweeklyAnchorWeekStart ? prisma.biweeklySlot.findMany({ where: { userId, groupId: null, parity: weekParity(weekStart, user.biweeklyAnchorWeekStart) }, select }) : [],
    prisma.customWeek.findUnique({ where: { userId_weekStart: { userId, weekStart: monday(weekStart) } }, include: { slots: { select } } })
  ]);
  return { biweekly, specificWeek: customWeek?.slots || [] };
}
app.get("/api/schedule/layers/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const userId = req.session.userId!;
  const groups = await prisma.plannerGroup.findMany({ where: participantWhere(userId), select: { id: true, name: true, color: true }, orderBy: { createdAt: "asc" } });
  res.json({
    everyone: flatten(await getEffectiveWeek(userId, weekStart)),
    overrides: await getOverrides(userId, weekStart),
    groups: await groupLayerPayload(userId, groups, weekStart)
  });
}));
app.get("/api/schedule/biweekly/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const user = await prisma.user.findUnique({ where: { id: req.session.userId! }, select: { biweeklyAnchorWeekStart: true } });
  const groups = await prisma.plannerGroup.findMany({ where: participantWhere(req.session.userId!), select: { id: true, name: true, color: true }, orderBy: { createdAt: "asc" } });
  res.json({ weekStart, anchorWeekStart: user?.biweeklyAnchorWeekStart?.toISOString().slice(0, 10) || null, everyone: flatten(await getBiweeklyWeek(req.session.userId!, weekStart)), groups: await groupLayerPayload(req.session.userId!, groups, weekStart, false) });
}));
app.put("/api/schedule/biweekly/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const parsed = z.object({ everyone: slotsSchema, groups: z.array(z.object({ groupId: z.string().min(1), slots: slotsSchema })).max(100) }).safeParse(req.body);
  if (!parsed.success || parsed.data.everyone.length !== 672 || parsed.data.groups.some(g => g.slots.length !== 672)) return res.status(400).json({ error: "Send all 672 slots for everyone and each group." });
  const groupIds = parsed.data.groups.map(g => g.groupId);
  if (new Set(groupIds).size !== groupIds.length) return res.status(400).json({ error: "Each group can appear only once." });
  const userId = req.session.userId!;
  const groups = await prisma.plannerGroup.findMany({ where: { id: { in: groupIds }, ownerId: userId }, select: { id: true } });
  if (groups.length !== groupIds.length) return res.status(404).json({ error: "A group was not found or you are not its owner." });
  if (await hasConflictingGroupAssignments(parsed.data.groups)) return res.status(409).json({ error: "A member cannot be assigned to more than one group at the same time." });
  const currentUser = await prisma.user.findUnique({ where: { id: userId }, select: { biweeklyAnchorWeekStart: true } });
  const anchor = currentUser?.biweeklyAnchorWeekStart || monday(weekStart);
  const parity = weekParity(weekStart, anchor);
  const standard = await getStandard(userId);
  for (const group of parsed.data.groups) {
    const existing = await prisma.groupBiweeklySchedule.findUnique({ where: { groupId_parity: { groupId: group.groupId, parity } }, include: { slots: true } });
    const previous = new Set(existing?.slots.map(slot => `${slot.day}:${slot.slot}`) || []);
    const assigned = group.slots.filter(slot => slot.available && !previous.has(`${slot.day}:${slot.slot}`));
    if (await hasGroupAssignmentConflict(group.groupId, assigned, weekStart, groupIds) || await hasGroupAssignmentConflict(group.groupId, assigned, weekStart, groupIds, true)) return res.status(409).json({ error: "One or more selected times are already reserved for another group." });
  }
  const schedules = await Promise.all(parsed.data.groups.map(group => prisma.groupBiweeklySchedule.upsert({
    where: { groupId_parity: { groupId: group.groupId, parity } },
    create: { groupId: group.groupId, parity },
    update: {}
  })));
  const personalOverrides = parsed.data.everyone.filter(slot => slot.available !== standard[slot.day][slot.slot]);
  const operations = [
    ...(!currentUser?.biweeklyAnchorWeekStart ? [prisma.user.update({ where: { id: userId }, data: { biweeklyAnchorWeekStart: anchor } })] : []),
    prisma.biweeklySlot.deleteMany({ where: { userId, groupId: null, parity } }),
    ...(personalOverrides.length ? [prisma.biweeklySlot.createMany({ data: personalOverrides.map(({ day, slot, available }) => ({ userId, parity, day, slot, available, groupId: null })) })] : []),
    ...parsed.data.groups.flatMap((group, index) => [
      prisma.groupBiweeklySlot.deleteMany({ where: { scheduleId: schedules[index].id } }),
      prisma.groupBiweeklySlot.createMany({ data: group.slots.filter(slot => slot.available).map(slot => ({ scheduleId: schedules[index].id, day: slot.day, slot: slot.slot })) })
    ])
  ];
  await prisma.$transaction(operations);
  res.json({ weekStart, anchorWeekStart: anchor.toISOString().slice(0, 10), parity });
}));
app.delete("/api/schedule/biweekly/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const userId = req.session.userId!;
  const parsed = z.object({ groupId: z.string().min(1).optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid schedule target." });
  if (parsed.data.groupId) {
    const group = await prisma.plannerGroup.findFirst({ where: { id: parsed.data.groupId, ownerId: userId }, select: { id: true } });
    if (!group) return res.status(404).json({ error: "Group not found or you are not its owner." });
    await prisma.$transaction([
      prisma.groupBiweeklySchedule.deleteMany({ where: { groupId: group.id } }),
      prisma.biweeklySlot.deleteMany({ where: { userId, groupId: group.id } })
    ]);
  } else {
    await prisma.biweeklySlot.deleteMany({ where: { userId, groupId: null } });
  }
  res.status(204).end();
}));
app.get("/api/schedule/group/:groupId/standard", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.groupId;
  if (typeof groupId !== "string" || !(await isParticipant(req.session.userId!, groupId))) return res.status(404).json({ error: "Group not found." });
  const [layers, reservations] = await Promise.all([
    getGroupLayers(req.session.userId!, [groupId]),
    getAllGroupAssignmentLayers([groupId])
  ]);
  res.json({ slots: flatten(layers.get(groupId)!), locked: flatten(reservations.get(groupId)!) });
}));
app.put("/api/schedule/group/:groupId/standard", requireAuth, asyncRoute(async (req, res) => {
  const userId = req.session.userId!, groupId = req.params.groupId;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found." });
  const group = await prisma.plannerGroup.findFirst({ where: { id: groupId, ownerId: userId }, select: { id: true } });
  if (!group) return res.status(404).json({ error: "Group not found or you are not its owner." });
  const parsed = slotsSchema.safeParse(req.body.slots);
  if (!parsed.success || parsed.data.length !== 672) return res.status(400).json({ error: "Send all 672 weekly slots." });
  const assigned = parsed.data.filter(s => s.available).map(({ day, slot }) => ({ day, slot }));
  const previous = (await getGroupLayers(userId, [groupId])).get(groupId)!;
  const newlyAssigned = assigned.filter(slot => !previous[slot.day][slot.slot]);
  if (await hasGroupAssignmentConflict(groupId, newlyAssigned) || await hasGroupAssignmentConflict(groupId, newlyAssigned, currentWeekStart())) return res.status(409).json({ error: "One or more selected times are already reserved for another group." });
  await prisma.$transaction([
    prisma.groupStandardSlot.deleteMany({ where: { userId, groupId } }),
    prisma.groupStandardSlot.createMany({ data: assigned.map(({ day, slot }) => ({ userId, groupId, day, slot })) })
  ]);
  const layers = await getGroupLayers(userId, [groupId]);
  res.json({ slots: flatten(layers.get(groupId)!) });
}));
app.put("/api/schedule/group/:groupId/biweekly/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const userId = req.session.userId!, groupId = req.params.groupId, weekStart = req.params.weekStart;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found." });
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const group = await prisma.plannerGroup.findFirst({ where: { id: groupId, ownerId: userId }, select: { id: true } });
  if (!group) return res.status(404).json({ error: "Group not found or you are not its owner." });
  const parsed = slotsSchema.safeParse(req.body.slots);
  if (!parsed.success || parsed.data.length !== 672) return res.status(400).json({ error: "Send all 672 alternating-week slots." });
  const current = (await getGroupLayers(userId, [groupId], weekStart, false, true)).get(groupId)!;
  const assigned = parsed.data.filter(slot => slot.available && !current[slot.day][slot.slot]);
  if (await hasGroupAssignmentConflict(groupId, assigned, weekStart) || await hasGroupAssignmentConflict(groupId, assigned, weekStart, [], true)) return res.status(409).json({ error: "One or more selected times are already reserved for another group." });
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: { biweeklyAnchorWeekStart: true } });
  const anchor = owner?.biweeklyAnchorWeekStart || monday(weekStart);
  const parity = weekParity(weekStart, anchor);
  const schedule = await prisma.groupBiweeklySchedule.upsert({
    where: { groupId_parity: { groupId, parity } },
    create: { groupId, parity },
    update: {}
  });
  const operations = [
    ...(!owner?.biweeklyAnchorWeekStart ? [prisma.user.update({ where: { id: userId }, data: { biweeklyAnchorWeekStart: anchor } })] : []),
    prisma.groupBiweeklySlot.deleteMany({ where: { scheduleId: schedule.id } }),
    prisma.groupBiweeklySlot.createMany({ data: parsed.data.filter(slot => slot.available).map(slot => ({ scheduleId: schedule.id, day: slot.day, slot: slot.slot })) })
  ];
  await prisma.$transaction(operations);
  res.status(204).end();
}));
app.get("/api/schedule/group/:groupId/custom/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.groupId, weekStart = req.params.weekStart;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  if (typeof groupId !== "string" || !(await isParticipant(req.session.userId!, groupId))) return res.status(404).json({ error: "Group not found." });
  const [layers, base] = await Promise.all([getGroupLayers(req.session.userId!, [groupId], weekStart, true, true), getGroupLayers(req.session.userId!, [groupId], weekStart, false, true)]);
  res.json({ weekStart, slots: flatten(layers.get(groupId)!), baseline: flatten(base.get(groupId)!) });
}));
app.put("/api/schedule/group/:groupId/custom/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const userId = req.session.userId!, groupId = req.params.groupId, weekStart = req.params.weekStart;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found." });
  if (typeof weekStart !== "string") return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  if (!weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const group = await prisma.plannerGroup.findFirst({ where: { id: groupId, ownerId: userId }, select: { id: true } });
  if (!group) return res.status(404).json({ error: "Group not found or you are not its owner." });
  const parsed = slotsSchema.safeParse(req.body.slots);
  if (!parsed.success || parsed.data.length !== 672) return res.status(400).json({ error: "Send all 672 slots." });
  const standard = (await getGroupLayers(userId, [groupId], weekStart, false, true)).get(groupId)!;
  const current = (await getGroupLayers(userId, [groupId], weekStart, true, true)).get(groupId)!;
  const assigned = parsed.data.filter(s => s.available).map(({ day, slot }) => ({ day, slot }));
  const newlyAssigned = assigned.filter(slot => !current[slot.day][slot.slot]);
  if (await hasGroupAssignmentConflict(groupId, newlyAssigned, weekStart)) return res.status(409).json({ error: "One or more selected times are already reserved for another group." });
  await prisma.$transaction([
    prisma.groupCustomSlot.deleteMany({ where: { userId, groupId, weekStart: monday(weekStart) } }),
    prisma.groupCustomSlot.createMany({ data: parsed.data.filter(s => standard[s.day][s.slot] !== s.available).map(s => ({ userId, groupId, weekStart: monday(weekStart), day: s.day, slot: s.slot, available: s.available })) })
  ]);
  const layers = await getGroupLayers(userId, [groupId], weekStart, true, true);
  res.json({ weekStart, slots: flatten(layers.get(groupId)!) });
}));
app.delete("/api/schedule/group/:groupId/custom/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const userId = req.session.userId!, groupId = req.params.groupId, weekStart = req.params.weekStart;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found." });
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday in YYYY-MM-DD format." });
  const group = await prisma.plannerGroup.findFirst({ where: { id: groupId, ownerId: userId }, select: { id: true } });
  if (!group) return res.status(404).json({ error: "Group not found or you are not its owner." });
  await prisma.groupCustomSlot.deleteMany({ where: { userId, groupId, weekStart: monday(weekStart) } });
  res.status(204).end();
}));
app.get("/api/users/:username/schedule/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const weekStart = req.params.weekStart, username = req.params.username;
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday." });
  if (typeof username !== "string") return res.status(400).json({ error: "Enter a valid username." });
  const user = await req.env.DB.prepare('SELECT "id", "username" FROM "User" WHERE "username" = ?1 COLLATE NOCASE LIMIT 1')
    .bind(username).first<{ id: string; username: string }>();
  if (!user) return res.status(404).json({ error: "User not found." });
  const standard = await getStandard(user.id);
  const custom = await prisma.customWeek.findUnique({ where: { userId_weekStart: { userId: user.id, weekStart: new Date(`${weekStart}T00:00:00.000Z`) } } });
  const groups = await prisma.plannerGroup.findMany({ where: participantWhere(user.id), select: { id: true, name: true, color: true }, orderBy: { createdAt: "asc" } });
  res.json({ user: { username: user.username }, standard: flatten(standard), custom: flatten(await getEffectiveWeek(user.id, weekStart)), hasCustom: !!custom, overrides: await getOverrides(user.id, weekStart), groups: await groupLayerPayload(user.id, groups, weekStart) });
}));

app.get("/api/groups", requireAuth, asyncRoute(async (req, res) => {
  const groups = await prisma.plannerGroup.findMany({ where: { OR: [{ ownerId: req.session.userId! }, { members: { some: { userId: req.session.userId! } } }] }, include: { members: { include: { user: { select: { id: true, username: true } } } }, owner: { select: { id: true, username: true } } }, orderBy: { createdAt: "desc" } });
  // everybody sees the folders their own groups are in; admins see them all
  const folders = await prisma.groupFolder.findMany({
    where: req.session.user!.isAdmin ? {} : { id: { in: groups.flatMap(g => g.folderId ?? []) } },
    select: { id: true, name: true, _count: { select: { groups: true } } }, orderBy: { createdAt: "asc" }
  });
  res.json({
    groups: groups.map(g => ({ id: g.id, name: g.name, color: g.color, owner: g.owner, members: g.members.map(m => m.user), folderId: g.folderId, quest: g.questId === null ? null : { id: g.questId, link: g.questLink } })),
    folders: folders.map(f => ({ id: f.id, name: f.name, quests: f.id === QUEST_FOLDER, empty: f._count.groups === 0 }))
  });
}));
app.get("/api/admin/groups", requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const groups = await prisma.plannerGroup.findMany({ select: { id: true, name: true, color: true, folderId: true, questId: true, owner: { select: { id: true, username: true } }, members: { select: { userId: true } } }, orderBy: { name: "asc" } });
  res.json({ groups: groups.map(({ members, questId, ...g }) => ({ ...g, quest: questId !== null, people: new Set([g.owner.id, ...members.map(m => m.userId)]).size })) });
}));
app.post("/api/folders", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({ name: z.string().trim().min(1).max(40) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "The name of a folder has 1 to 40 characters." });
  const folder = await prisma.groupFolder.create({ data: { name: parsed.data.name }, select: { id: true, name: true } });
  res.status(201).json({ folder });
}));
app.delete("/api/folders/:id", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  if (req.params.id === QUEST_FOLDER) return res.status(409).json({ error: "The folder for quests fills itself and cannot be removed." });
  await prisma.$transaction([
    prisma.plannerGroup.updateMany({ where: { folderId: req.params.id }, data: { folderId: null } }),
    prisma.groupFolder.deleteMany({ where: { id: req.params.id } })
  ]);
  res.status(204).end();
}));
/** The folder an admin may put a group in, or an error for them. */
async function folderProblem(folderId: string | null) {
  if (folderId === null) return null;
  if (folderId === QUEST_FOLDER) return "The folder for quests fills itself.";
  return await prisma.groupFolder.findUnique({ where: { id: folderId }, select: { id: true } }) ? null : "This folder does not exist any more.";
}
app.put("/api/groups/:id/folder", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({ folderId: z.string().min(1).nullable() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a folder." });
  const group = await prisma.plannerGroup.findUnique({ where: { id: req.params.id }, select: { id: true, questId: true } });
  if (!group) return res.status(404).json({ error: "Group not found." });
  const problem = group.questId !== null ? QUEST_ERROR : await folderProblem(parsed.data.folderId);
  if (problem) return res.status(409).json({ error: problem });
  await prisma.plannerGroup.update({ where: { id: group.id }, data: { folderId: parsed.data.folderId } });
  res.status(204).end();
}));
app.post("/api/groups", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({ name: z.string().trim().min(1).max(60), folderId: z.string().min(1).nullable().default(null) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Group name must be 1–60 characters." });
  const problem = await folderProblem(parsed.data.folderId);
  if (problem) return res.status(409).json({ error: problem });
  const group = await prisma.plannerGroup.create({ data: { name: parsed.data.name, folderId: parsed.data.folderId, color: await pickGroupColor(), ownerId: req.session.userId! } });
  res.status(201).json({ group: { id: group.id, name: group.name, color: group.color } });
}));
app.delete("/api/groups/:id", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.id;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found or you are not its owner." });
  const group = await prisma.plannerGroup.findUnique({ where: { id: groupId } });
  if (!group || group.ownerId !== req.session.userId) return res.status(404).json({ error: "Group not found or you are not its owner." });
  if (group.questId !== null) return res.status(409).json({ error: QUEST_ERROR });
  await prisma.plannerGroup.delete({ where: { id: group.id } });
  res.status(204).end();
}));
app.patch("/api/groups/:id", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.id;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found or you are not its owner." });
  const parsed = z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter a valid group color." });
  const group = await prisma.plannerGroup.findUnique({ where: { id: groupId } });
  if (!group || group.ownerId !== req.session.userId) return res.status(404).json({ error: "Group not found or you are not its owner." });
  const updated = await prisma.plannerGroup.update({ where: { id: group.id }, data: { color: parsed.data.color } });
  res.json({ group: { id: updated.id, name: updated.name, color: updated.color } });
}));
app.post("/api/groups/:id/transfer", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.id;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found or you are not its owner." });
  const parsed = z.object({ userId: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a member to transfer ownership to." });
  const group = await prisma.plannerGroup.findUnique({ where: { id: groupId }, include: { members: true } });
  if (!group || group.ownerId !== req.session.userId) return res.status(404).json({ error: "Group not found or you are not its owner." });
  if (group.questId !== null) return res.status(409).json({ error: QUEST_ERROR });
  const newOwnerId = parsed.data.userId;
  if (newOwnerId === group.ownerId || !group.members.some(member => member.userId === newOwnerId)) return res.status(400).json({ error: "The new owner must be a current member of the group." });
  const [oldOwner, newOwner] = await Promise.all([
    prisma.user.findUnique({ where: { id: group.ownerId }, select: { biweeklyAnchorWeekStart: true } }),
    prisma.user.findUnique({ where: { id: newOwnerId }, select: { biweeklyAnchorWeekStart: true } })
  ]);
  const oldAnchor = oldOwner?.biweeklyAnchorWeekStart, newAnchor = newOwner?.biweeklyAnchorWeekStart;
  // Group alternating-week parity is relative to the owner's anchor, so keep the same weeks scheduled.
  const needsAnchor = !!oldAnchor && !newAnchor;
  const flip = !!oldAnchor && !!newAnchor && Math.abs(Math.round((newAnchor.getTime() - oldAnchor.getTime()) / 604800000)) % 2 === 1;
  await prisma.$transaction([
    prisma.groupStandardSlot.deleteMany({ where: { groupId, userId: newOwnerId } }),
    prisma.groupCustomSlot.deleteMany({ where: { groupId, userId: newOwnerId } }),
    prisma.groupStandardSlot.updateMany({ where: { groupId, userId: group.ownerId }, data: { userId: newOwnerId } }),
    prisma.groupCustomSlot.updateMany({ where: { groupId, userId: group.ownerId }, data: { userId: newOwnerId } }),
    ...(needsAnchor ? [prisma.user.update({ where: { id: newOwnerId }, data: { biweeklyAnchorWeekStart: oldAnchor } })] : []),
    ...(flip ? [
      prisma.groupBiweeklySchedule.updateMany({ where: { groupId, parity: 0 }, data: { parity: 2 } }),
      prisma.groupBiweeklySchedule.updateMany({ where: { groupId, parity: 1 }, data: { parity: 0 } }),
      prisma.groupBiweeklySchedule.updateMany({ where: { groupId, parity: 2 }, data: { parity: 1 } })
    ] : []),
    prisma.groupMember.deleteMany({ where: { groupId, userId: newOwnerId } }),
    prisma.groupMember.create({ data: { groupId, userId: group.ownerId } }),
    prisma.plannerGroup.update({ where: { id: groupId }, data: { ownerId: newOwnerId } })
  ]);
  res.json({ message: "Ownership transferred." });
}));
app.post("/api/groups/:id/members", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.id;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found or you are not its owner." });
  const parsed = z.object({ username: usernameSchema }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter a valid username." });
  const group = await prisma.plannerGroup.findUnique({ where: { id: groupId } });
  if (!group || group.ownerId !== req.session.userId) return res.status(404).json({ error: "Group not found or you are not its owner." });
  if (group.questId !== null) return res.status(409).json({ error: QUEST_ERROR });
  const user = await req.env.DB.prepare('SELECT "id" FROM "User" WHERE "username" = ?1 COLLATE NOCASE LIMIT 1')
    .bind(parsed.data.username).first<{ id: string }>();
  if (!user) return res.status(404).json({ error: "User not found." });
  await prisma.groupMember.upsert({ where: { groupId_userId: { groupId: group.id, userId: user.id } }, create: { groupId: group.id, userId: user.id }, update: {} });
  res.status(201).json({ message: "Member added." });
}));
app.delete("/api/groups/:id/members/:userId", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.id, memberId = req.params.userId;
  if (typeof groupId !== "string" || typeof memberId !== "string") return res.status(404).json({ error: "Group not found or you are not allowed to remove this member." });
  const group = await prisma.plannerGroup.findUnique({ where: { id: groupId } });
  const isOwner = group?.ownerId === req.session.userId;
  const leavingSelf = memberId === req.session.userId;
  if (!group || (!isOwner && !leavingSelf)) return res.status(404).json({ error: "Group not found or you are not allowed to remove this member." });
  if (group.questId !== null) return res.status(409).json({ error: QUEST_ERROR });
  await prisma.$transaction([
    prisma.groupMember.deleteMany({ where: { groupId: group.id, userId: memberId } }),
    prisma.groupStandardSlot.deleteMany({ where: { groupId: group.id, userId: memberId } }),
    prisma.groupCustomSlot.deleteMany({ where: { groupId: group.id, userId: memberId } })
  ]);
  res.status(204).end();
}));
app.get("/api/groups/:id/schedule/:weekStart", requireAuth, asyncRoute(async (req, res) => {
  const groupId = req.params.id, weekStart = req.params.weekStart;
  if (typeof groupId !== "string") return res.status(404).json({ error: "Group not found." });
  if (typeof weekStart !== "string" || !weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) return res.status(400).json({ error: "weekStart must be a Monday." });
  const group = await prisma.plannerGroup.findFirst({
    where: { id: groupId, OR: [{ ownerId: req.session.userId! }, { members: { some: { userId: req.session.userId! } } }] },
    include: { owner: { select: { id: true, username: true } }, members: { include: { user: { select: { id: true, username: true } } } } }
  });
  if (!group) return res.status(404).json({ error: "Group not found." });
  const users = [group.owner, ...group.members.map(m => m.user)].filter((u, i, a) => a.findIndex(v => v.id === u.id) === i);
  const userIds = users.map(user => user.id);
  const participantGroups = await prisma.plannerGroup.findMany({
    where: { OR: [{ ownerId: { in: userIds } }, { members: { some: { userId: { in: userIds } } } }] },
    select: { id: true, name: true, color: true, ownerId: true, members: { select: { userId: true } } },
    orderBy: [{ name: "asc" }, { id: "asc" }]
  });
  const [layers, grids] = await Promise.all([
    getGroupLayers(req.session.userId!, participantGroups.map(item => item.id), weekStart),
    Promise.all(users.map(async user => ({ ...user, grid: await getEffectiveWeek(user.id, weekStart) })))
  ]);
  const scheduledGroups = participantGroups.map(item => ({
    id: item.id,
    name: item.name,
    color: item.color,
    participantIds: [item.ownerId, ...item.members.map(member => member.userId)],
    grid: layers.get(item.id)!
  }));
  scheduledGroups.sort((a, b) => Number(b.id === group.id) - Number(a.id === group.id));
  const slots = groupScheduleSlots(grids, scheduledGroups, group.id);
  const completions = await prisma.weekCompletion.findMany({ where: { userId: { in: userIds }, weekStart: monday(weekStart) }, select: { userId: true } });
  const finishedIds = new Set(completions.map(row => row.userId));
  res.json({ group: { id: group.id, name: group.name, color: group.color }, members: grids.map(g => g.username), finishedMembers: users.filter(u => finishedIds.has(u.id)).map(u => u.username), slots });
}));

export interface QuestGroupInput { id: string; name: string; /** the address of its page; left out when it stays the same */ link?: string; gm: Account; players: Account[] }
export interface QuestWeek {
  /** The GM first. `free` has a character for each quarter of the week, from Monday 00:00: "1" when they can. */
  people: { accountId: string; name: string; finished: boolean; free: string }[];
  /** Moments in milliseconds. */
  sessions: { start: number; end: number }[];
}
export interface QuestSession { start: number; end: number; by: string }
const WEEKS_AHEAD = 26;

/**
 * The way in for Urchin: groups of a quest, when its people can, and the sessions their GM planned here.
 * Reachable only through a service binding from another Worker in the same Cloudflare account, never over public HTTP.
 */
export class Planner extends WorkerEntrypoint<WorkerEnv> {
  private async run<T>(work: () => Promise<T>): Promise<T> {
    const client = new PrismaClient({ adapter: new PrismaD1(this.env.DB) });
    try { return await prismaContext.run(client, work); } finally { await client.$disconnect(); }
  }

  /** Makes the group of a quest, or brings its name and members up to date. The GM is the owner from the start. */
  async saveQuest(input: QuestGroupInput): Promise<void> {
    await this.run(async () => {
      const gm = await plannerUser(this.env.DB, input.gm), ids: string[] = [];
      for (const player of input.players) ids.push((await plannerUser(this.env.DB, player)).id);
      const name = input.name.trim().slice(0, 60) || "Quest", link = input.link && /^https?:\/\//.test(input.link) ? { questLink: input.link } : {};
      const known = await prisma.plannerGroup.findUnique({ where: { questId: input.id }, select: { id: true } });
      const group = await prisma.plannerGroup.upsert({
        where: { questId: input.id },
        create: { questId: input.id, ...link, name, folderId: QUEST_FOLDER, ownerId: gm.id, color: known ? undefined : await pickGroupColor() },
        update: { ...link, name },
        include: { members: { select: { userId: true } } }
      });
      const wanted = new Set(ids.filter(id => id !== group.ownerId)), now = new Set(group.members.map(member => member.userId));
      const gone = [...now].filter(id => !wanted.has(id));
      if (gone.length) await prisma.groupMember.deleteMany({ where: { groupId: group.id, userId: { in: gone } } });
      for (const userId of wanted) if (!now.has(userId)) await prisma.groupMember.upsert({ where: { groupId_userId: { groupId: group.id, userId } }, create: { groupId: group.id, userId }, update: {} });
    });
  }

  async removeQuest(id: string): Promise<void> {
    await this.run(() => prisma.plannerGroup.deleteMany({ where: { questId: id } }));
  }

  /** Null when the quest has no group here yet. */
  async week(id: string, weekStart: string): Promise<QuestWeek | null> {
    if (!weekSchema.safeParse(weekStart).success || !validWeekStart(weekStart)) throw new Error("weekStart must be a Monday.");
    return this.run(async () => {
      const person = { select: { id: true, username: true, accountId: true } };
      const group = await prisma.plannerGroup.findUnique({ where: { questId: id }, include: { owner: person, members: { include: { user: person } } } });
      if (!group) return null;
      const users = [group.owner, ...group.members.map(member => member.user)], userIds = users.map(user => user.id);
      const groups = await prisma.plannerGroup.findMany({ where: { OR: [{ ownerId: { in: userIds } }, { members: { some: { userId: { in: userIds } } } }] }, select: { id: true, ownerId: true, members: { select: { userId: true } } } });
      const [layers, completions, grids] = await Promise.all([
        getGroupLayers("", groups.map(item => item.id), weekStart),
        prisma.weekCompletion.findMany({ where: { userId: { in: userIds }, weekStart: monday(weekStart) }, select: { userId: true } }),
        Promise.all(userIds.map(userId => getEffectiveWeek(userId, weekStart)))
      ]);
      const finished = new Set(completions.map(row => row.userId));
      return {
        people: users.map((user, index) => {
          // Urchin hears that somebody has something else, never what
          const others = groups.filter(item => item.id !== group.id && (item.ownerId === user.id || item.members.some(member => member.userId === user.id))).map(item => layers.get(item.id)!);
          return { accountId: user.accountId ?? "", name: user.username, finished: finished.has(user.id), free: grids[index].flatMap((row, day) => row.map((can, slot) => can && !others.some(grid => grid[day][slot]) ? "1" : "0")).join("") };
        }),
        sessions: sessionsOf([{ weekStart, grid: layers.get(group.id)! }])
      };
    });
  }

  /** The next session of each quest that has a group here; null when nothing is planned. Quests without a group are left out. */
  async nextSessions(ids: string[]): Promise<Record<string, QuestSession | null>> {
    if (!ids.length) return {};
    return this.run(async () => {
      const groups = await prisma.plannerGroup.findMany({ where: { questId: { in: ids.slice(0, 50) } }, select: { id: true, questId: true, ownerId: true, owner: { select: { username: true, biweeklyAnchorWeekStart: true } }, standardSlots: true, groupBiweeklySchedules: { include: { slots: true } }, customSlots: { where: { weekStart: { gte: monday(currentWeekStart()) } } } } });
      const now = Date.now(), first = currentWeekStart();
      return Object.fromEntries(groups.map(group => {
        const weeks = Array.from({ length: WEEKS_AHEAD }, (_, index) => {
          const weekStart = addDays(first, index * 7), grid = emptyGrid(), anchor = group.owner.biweeklyAnchorWeekStart;
          const schedule = anchor && group.groupBiweeklySchedules.find(item => item.parity === weekParity(weekStart, anchor));
          for (const slot of schedule ? schedule.slots : group.standardSlots.filter(item => item.userId === group.ownerId)) grid[slot.day][slot.slot] = true;
          for (const slot of group.customSlots) if (slot.userId === group.ownerId && slot.weekStart.toISOString().slice(0, 10) === weekStart) grid[slot.day][slot.slot] = slot.available;
          return { weekStart, grid };
        });
        const next = sessionsOf(weeks).find(session => session.end > now);
        return [group.questId!, next ? { ...next, by: group.owner.username } : null];
      }));
    });
  }
}

export default {
  async fetch(request: globalThis.Request, env: WorkerEnv): Promise<globalThis.Response> {
    const client = new PrismaClient({ adapter: new PrismaD1(env.DB) });
    try {
      return await prismaContext.run(client, () => app.fetch(request, env));
    } catch (error) {
      console.error("Worker request failed", error);
      return globalThis.Response.json({ error: "An unexpected server error occurred." }, { status: 500 });
    } finally {
      await client.$disconnect();
    }
  }
};
