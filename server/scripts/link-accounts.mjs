// Links existing CommonTime users to Voedgoem accounts, once, when moving to shared accounts.
// Usage: node scripts/link-accounts.mjs <voedgoem-server folder> --local|--remote [--apply]
// Without --apply it only prints the plan. Safe to run again: linked users are skipped.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// CommonTime username -> Voedgoem username, confirmed by the owner to be the same person.
const SAME_PERSON = {
  generaly: "generaly", groomp: "groomp", max: "max", jafta: "jafta", martin: "martin", marjoleindol: "marjoleindol",
  lisa: "lsi", scoot: "scootman"
};

const planner = join(dirname(fileURLToPath(import.meta.url)), "..");
const [folder, ...flags] = process.argv.slice(2);
const target = flags.includes("--remote") ? "--remote" : flags.includes("--local") ? "--local" : null;
if (!folder || !target) throw new Error("Usage: node scripts/link-accounts.mjs <voedgoem-server folder> --local|--remote [--apply]");
const voedgoem = resolve(folder);
const wrangler = join(voedgoem, "node_modules", "wrangler", "bin", "wrangler.js");

function sql(cwd, database, command) {
  const run = spawnSync(process.execPath, [wrangler, "d1", "execute", database, target, "--json", "--command", command], {
    cwd, encoding: "utf8", env: { ...process.env, CI: "1" }
  });
  // The command can hold password hashes, so it is left out of the error.
  if (run.status !== 0) throw new Error(`Query on ${database} failed: ${(run.stderr || run.stdout).replaceAll(command, "<sql>")}`);
  return JSON.parse(run.stdout.slice(run.stdout.indexOf("[")))[0].results;
}
const quote = value => `'${String(value).replaceAll("'", "''")}'`;

/** Same hash, written the way Voedgoem stores it. */
function convertHash(username, stored) {
  const [scheme, digest, iterations, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2" || digest !== "sha256" || !hash) throw new Error(`${username} has a password format that cannot be moved.`);
  const base64 = text => Buffer.from(text, "base64url").toString("base64");
  return `pbkdf2$${iterations}$${base64(salt)}$${base64(hash)}`;
}

const accounts = new Map(sql(voedgoem, "voedgoem", `SELECT "id", "username", "isDisplay" FROM "users"`).map(row => [row.username.toLowerCase(), row]));
const users = sql(planner, "availability-planner", `SELECT "id", "username", "passwordHash" FROM "User" WHERE "accountId" IS NULL`);

// Check everything before changing anything.
const plan = users.map(user => {
  const name = user.username.toLowerCase();
  const mapped = Object.hasOwn(SAME_PERSON, name) ? SAME_PERSON[name] : null;
  if (mapped) {
    const account = accounts.get(mapped);
    if (!account || account.isDisplay) throw new Error(`Voedgoem account ${mapped} for ${user.username} was not found.`);
    return { user, account };
  }
  if (accounts.has(name)) throw new Error(`${user.username} exists on both sites. Confirm it is the same person and add it to SAME_PERSON.`);
  if (!/^[A-Za-z0-9_]{2,20}$/.test(user.username)) throw new Error(`${user.username} is not a valid Voedgoem username.`);
  return { user, account: { id: randomUUID(), username: user.username }, passwordHash: convertHash(user.username, user.passwordHash) };
});

for (const { user, account, passwordHash } of plan) {
  console.log(passwordHash ? `${user.username}: new Voedgoem account, same password` : `${user.username}: link to ${account.username}, Voedgoem password`);
}
if (!plan.length) console.log("Every CommonTime user is already linked.");
else if (!flags.includes("--apply")) console.log("Nothing was changed. Add --apply to do this.");
else {
  const created = plan.filter(item => item.passwordHash);
  if (created.length) {
    sql(voedgoem, "voedgoem", `INSERT INTO "users" ("id", "username", "passwordHash") VALUES ${created.map(({ account, passwordHash }) => `(${quote(account.id)}, ${quote(account.username)}, ${quote(passwordHash)})`).join(", ")}`);
  }
  try {
    const cases = column => plan.map(({ user, account }) => `WHEN ${quote(user.id)} THEN ${quote(account[column])}`).join(" ");
    sql(planner, "availability-planner", `UPDATE "User" SET "accountId" = CASE "id" ${cases("id")} END, "username" = CASE "id" ${cases("username")} END WHERE "id" IN (${plan.map(({ user }) => quote(user.id)).join(", ")})`);
  } catch (error) {
    if (created.length) sql(voedgoem, "voedgoem", `DELETE FROM "users" WHERE "id" IN (${created.map(({ account }) => quote(account.id)).join(", ")})`);
    throw error;
  }
  console.log(`Linked ${plan.length} users.`);
}
