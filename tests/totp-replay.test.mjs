import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "tests", ".tmp-totp-replay-"));
after(() => rmSync(directory, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { verifySecondFactor, confirmMfaEnrollment, disableMfa, beginMfaEnrollment } from "./src/lib/auth/mfa.ts";
			export { totp, totpCounter } from "./src/lib/auth/totp.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "totp-replay-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
	plugins: [{
		// Only getBranding (enrolment QR code) reaches next/headers, and no test here calls it.
		name: "next-headers",
		setup(builder) {
			builder.onResolve({ filter: /^next\/headers$/ }, () => ({ path: "next-headers", namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "js", contents: "export async function headers() { throw new Error('no request'); }" }));
		},
	}],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const SECRET = "JBSWY3DPEHPK3PXP";
const T0 = 1_800_000_030_000; // start of a 30 s step
const seed = (totpEnabled = 1) => `INSERT INTO users (id, email, password_hash, name, role, totp_secret, totp_enabled, created_at) VALUES ('u1', 'u1@example.com', 'hash', 'U', 'user', '${SECRET}', ${totpEnabled}, 1);`;
const user = { id: "u1", totpSecret: SECRET, totpEnabled: true };
const at = (t, ms) => t.mock.method(Date, "now", () => ms);
const code = (ms) => app.totp(SECRET, ms);
const step = (database) => database.db.prepare("SELECT totp_last_used_step AS s FROM users WHERE id = 'u1'").get().s;

async function setup(t, sql = seed()) {
	const database = new app.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await app.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(sql);
	return { env: { DB: database }, database };
}

test("a TOTP code works once and is refused when replayed in its window", async (t) => {
	const { env } = await setup(t);
	at(t, T0);
	const c = await code(T0);
	assert.equal(await app.verifySecondFactor(env, user, c), "totp");
	assert.equal(await app.verifySecondFactor(env, user, c), null);
	at(t, T0 + 25_000);
	assert.equal(await app.verifySecondFactor(env, user, c), null, "still inside the window");
});

test("only one of several concurrent uses of the same code succeeds", async (t) => {
	const { env } = await setup(t);
	at(t, T0);
	const c = await code(T0);
	const results = await Promise.all(Array.from({ length: 5 }, () => app.verifySecondFactor(env, user, c)));
	assert.deepEqual(results.filter(Boolean), ["totp"]);
});

test("a step at or below the last used one is refused, a later step is accepted", async (t) => {
	const { env } = await setup(t);
	at(t, T0);
	assert.equal(await app.verifySecondFactor(env, user, await code(T0)), "totp");
	assert.equal(await app.verifySecondFactor(env, user, await code(T0 - 30_000)), null, "earlier step in the skew window");
	assert.equal(await app.verifySecondFactor(env, user, await code(T0 + 30_000)), "totp", "next step");
	assert.equal(await app.verifySecondFactor(env, user, await code(T0)), null, "now behind the last used step");
});

test("a wrong code never consumes the step", async (t) => {
	const { env, database } = await setup(t);
	at(t, T0);
	assert.equal(await app.verifySecondFactor(env, user, "000000"), null);
	assert.equal(step(database) ?? null, null);
	assert.equal(await app.verifySecondFactor(env, user, await code(T0)), "totp");
	assert.equal(step(database), app.totpCounter(T0));
});

test("the code that confirmed enrolment cannot sign in afterwards", async (t) => {
	const { env } = await setup(t, seed(0));
	at(t, T0);
	const c = await code(T0);
	const confirmed = await app.confirmMfaEnrollment(env, { id: "u1", totpSecret: SECRET, totpEnabled: false }, c);
	assert.equal(confirmed.ok, true);
	assert.equal(await app.verifySecondFactor(env, user, c), null);
	assert.equal(await app.verifySecondFactor(env, user, await code(T0 + 30_000)), "totp");
});

test("turning TOTP off or restarting enrolment clears the stored step", async (t) => {
	const { env, database } = await setup(t);
	at(t, T0);
	await app.verifySecondFactor(env, user, await code(T0));
	assert.ok(step(database) > 0);
	await app.disableMfa(env, "u1");
	assert.equal(step(database), null);
});

test("an existing 2FA user (column added by the migration, still NULL) signs in with the next valid code", async (t) => {
	// Replay the live upgrade: everything up to 0096 applied, a 2FA user already there, then 0097 on top.
	const before = join(directory, "before-0097");
	mkdirSync(join(before, "meta"), { recursive: true });
	for (const name of readdirSync(join(root, "drizzle/migrations"))) {
		if (name.endsWith(".sql") && !name.startsWith("0097_")) cpSync(join(root, "drizzle/migrations", name), join(before, name));
	}
	const journal = JSON.parse(readFileSync(join(root, "drizzle/migrations/meta/_journal.json"), "utf8"));
	journal.entries = journal.entries.filter((entry) => !entry.tag.startsWith("0097_"));
	writeFileSync(join(before, "meta", "_journal.json"), JSON.stringify(journal));

	const database = new app.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await app.applyMigrations(database, before);
	database.db.exec(seed());
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM pragma_table_info('users') WHERE name = 'totp_last_used_step'").get().n, 0);
	const ran = await app.applyMigrations(database, join(root, "drizzle/migrations"));
	assert.deepEqual(ran, ["0097_totp_used_step.sql"]);
	assert.equal(step(database), null);
	at(t, T0);
	assert.equal(await app.verifySecondFactor({ DB: database }, user, await code(T0)), "totp");
	// Upstream 0.5.7 adds users.totp_last_step in its own migration; ours must not collide with it.
	assert.doesNotThrow(() => database.db.exec("ALTER TABLE `users` ADD `totp_last_step` integer"));
});

test("every dialect ships the migration, its journal entry and its bundle", () => {
	for (const [dir, file, bundle] of [
		["drizzle/migrations", "0097_totp_used_step", null],
		["drizzle/migrations-pg", "0021_totp_used_step", "bundle-postgres.json"],
		["drizzle/migrations-mysql", "0021_totp_used_step", "bundle-mysql.json"],
	]) {
		assert.match(readFileSync(join(root, dir, `${file}.sql`), "utf8"), /totp_last_used_step/);
		assert.ok(JSON.parse(readFileSync(join(root, dir, "meta/_journal.json"), "utf8")).entries.some((entry) => entry.tag === file), `${dir} journal`);
		if (bundle) {
			const migration = JSON.parse(readFileSync(join(root, "src/lib/migrations", bundle), "utf8")).migrations.find((m) => m.name === `${file}.sql`);
			assert.ok(migration?.statements.some((statement) => /totp_last_used_step/.test(statement)), `${bundle} carries it`);
		}
	}
});

// Login MFA, step-up, device sign-in and the passkey-gated flows all call verifySecondFactor, so only mfa.ts may
// match a code, and it records the step.
test("no route verifies a TOTP code without recording its step", () => {
	const hits = [];
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.tsx?$/.test(name) && /\b(verifyTotp|matchTotpStep)\(/.test(readFileSync(path, "utf8"))) hits.push(path);
		}
	};
	walk(join(root, "src"));
	assert.deepEqual(hits.map((p) => p.split("/src/")[1]), ["lib/auth/mfa.ts", "lib/auth/totp.ts"]);
	assert.match(readFileSync(join(root, "src/app/api/auth/passkey/setup/verify/route.ts"), "utf8"), /totpLastUsedStep: null/);
});
