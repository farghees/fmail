import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-relay-inbound-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { handleRelayInbound, RELAY_MAX_BYTES } from "./src/lib/email/relay-intake.ts";
			export { registerRelayDomain, getRelaySecret, RelayError } from "./src/lib/domains/relay.ts";
			export { signInboundRelay } from "./src/lib/email/intake-signature.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "relay-inbound-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { handleRelayInbound, RELAY_MAX_BYTES, registerRelayDomain, getRelaySecret, RelayError, signInboundRelay, SqliteDatabase, applyMigrations } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const SECRET = "ab".repeat(32);
const KEY = Buffer.alloc(32, 7).toString("base64");
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const RAW = new TextEncoder().encode("Subject: hi\r\nFrom: a@sender.test\r\nTo: info@acme.my\r\n\r\nbody\r\n").buffer;

async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'owner@one.test', 'Owner', 'x', 'user', 1)").run();
	const queued = [], stored = new Map();
	const env = {
		DB: database,
		MIGRATION_KEY: KEY,
		BUCKET: { head: async () => null, put: async (k, v) => { stored.set(k, v); }, delete: async () => {} },
		INBOUND_QUEUE: { send: async (m) => { queued.push(m); } },
	};
	const { id } = await registerRelayDomain(env, { hostname: "acme.my", userId: "u1", secret: SECRET });
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m1', 'u1', ?, 'info', 1)").run(id);
	return { env, database, queued, domainId: id };
}

async function signed({ domain = "acme.my", signAs = domain, secret = SECRET, from = "a@sender.test", to = "info@acme.my", raw = RAW, ts = Math.floor(Date.now() / 1000), headers = b64("{}") } = {}) {
	const signature = await signInboundRelay(secret, raw, signAs, from, to, headers, String(ts));
	return new Request("https://mail.test/api/inbound/relay", {
		method: "POST",
		body: raw,
		headers: { "x-relay-domain": domain, "x-mailflare-from": from, "x-mailflare-to": to, "x-mailflare-headers": headers, "x-mailflare-timestamp": String(ts), "x-mailflare-signature": signature },
	});
}

test("a correctly signed message for a real mailbox is stored through the native intake", async (t) => {
	const { env, queued } = await fixture(t);
	const res = await handleRelayInbound(env, await signed());
	assert.equal(res.status, 200);
	assert.equal((await res.json()).action, "store");
	assert.equal(queued.length, 1);
	assert.equal(queued[0].to, "info@acme.my");
});

test("the secret is stored sealed, never in plain text", async (t) => {
	const { env, database } = await fixture(t);
	const row = database.db.prepare("SELECT secret_enc FROM domain_relays").get();
	assert.ok(!row.secret_enc.includes(SECRET));
	assert.equal(await getRelaySecret(env, "acme.my"), SECRET);
	assert.equal(await getRelaySecret(env, "other.my"), null);
});

test("a wrong secret, an unknown domain and a missing signature are all 401", async (t) => {
	const { env, queued } = await fixture(t);
	assert.equal((await handleRelayInbound(env, await signed({ secret: "cd".repeat(32) }))).status, 401);
	assert.equal((await handleRelayInbound(env, await signed({ domain: "nobody.my", to: "info@nobody.my" }))).status, 401);
	const noSig = await signed();
	noSig.headers.delete("x-mailflare-signature");
	assert.equal((await handleRelayInbound(env, noSig)).status, 401);
	assert.equal(queued.length, 0);
});

test("a tampered body or recipient fails the signature", async (t) => {
	const { env, queued } = await fixture(t);
	const req = await signed();
	const tampered = new Request(req.url, { method: "POST", headers: req.headers, body: new TextEncoder().encode("Subject: other\r\n\r\nx") });
	assert.equal((await handleRelayInbound(env, tampered)).status, 401);
	const swap = await signed();
	swap.headers.set("x-mailflare-to", "boss@acme.my");
	assert.equal((await handleRelayInbound(env, swap)).status, 401);
	assert.equal(queued.length, 0);
});

test("older than 5 minutes, or from the future, is refused", async (t) => {
	const { env } = await fixture(t);
	const now = Math.floor(Date.now() / 1000);
	assert.equal((await handleRelayInbound(env, await signed({ ts: now - 301 }))).status, 401);
	assert.equal((await handleRelayInbound(env, await signed({ ts: now + 301 }))).status, 401);
	assert.equal((await handleRelayInbound(env, await signed({ ts: now - 200 }))).status, 200);
});

test("the same signed request cannot be replayed inside the window", async (t) => {
	const { env, queued } = await fixture(t);
	const ts = Math.floor(Date.now() / 1000);
	assert.equal((await handleRelayInbound(env, await signed({ ts }))).status, 200);
	assert.equal((await handleRelayInbound(env, await signed({ ts }))).status, 409);
	assert.equal(queued.length, 1);
});

test("a domain with a valid secret cannot deliver to another domain's mailbox", async (t) => {
	const { env, database, queued } = await fixture(t);
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d2', 'u1', 'native.my', 'zone9', 'active', 1)").run();
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m2', 'u1', 'd2', 'info', 1)").run();
	const res = await handleRelayInbound(env, await signed({ to: "info@native.my" }));
	assert.equal(res.status, 403);
	assert.equal(queued.length, 0);
});

test("a message over 25 MiB is refused like any untrusted request (401), by declared length and by actual size, stored nowhere", async (t) => {
	const { env, queued } = await fixture(t);
	const declared = await signed();
	declared.headers.set("content-length", String(RELAY_MAX_BYTES + 1));
	assert.equal((await handleRelayInbound(env, declared)).status, 401);
	const big = new Uint8Array(RELAY_MAX_BYTES + 1).buffer;
	assert.equal((await handleRelayInbound(env, await signed({ raw: big }))).status, 401);
	assert.equal(queued.length, 0);
});

test("a chunked upload with no Content-Length is cut off at the cap instead of being read to the end", async (t) => {
	const { env, queued } = await fixture(t);
	let pulled = 0;
	const chunk = new Uint8Array(1024 * 1024);
	const body = new ReadableStream({ pull(controller) { pulled += 1; if (pulled > 200) controller.close(); else controller.enqueue(chunk); } });
	const base = await signed();
	const req = new Request(base.url, { method: "POST", headers: base.headers, body, duplex: "half" });
	assert.equal(req.headers.get("content-length"), null);
	assert.equal((await handleRelayInbound(env, req)).status, 401);
	assert.ok(pulled <= 27, `stopped after ${pulled} MiB, not 200`);
	assert.equal(queued.length, 0);
});

test("an unknown domain gets the same 401 whatever the size", async (t) => {
	const { env } = await fixture(t);
	const big = new Uint8Array(RELAY_MAX_BYTES + 1).buffer;
	assert.equal((await handleRelayInbound(env, await signed({ domain: "nobody.my", to: "x@nobody.my", raw: big }))).status, 401);
});

test("the domain is signed: a signature made for another domain with the same secret, or without the domain, is refused", async (t) => {
	const { env, queued } = await fixture(t);
	await registerRelayDomain(env, { hostname: "twin.my", userId: "u1", secret: SECRET });
	assert.equal((await handleRelayInbound(env, await signed({ domain: "twin.my", signAs: "acme.my", to: "info@twin.my" }))).status, 401);
	assert.equal((await handleRelayInbound(env, await signed({ signAs: "twin.my" }))).status, 401);
	assert.equal(queued.length, 0);
});

test("two copies of one request racing: exactly one is accepted (atomic replay guard), and old guard rows are swept", async (t) => {
	const { env, database, queued } = await fixture(t);
	const ts = Math.floor(Date.now() / 1000);
	const [a, b] = await Promise.all([handleRelayInbound(env, await signed({ ts })), handleRelayInbound(env, await signed({ ts }))]);
	assert.deepEqual([a.status, b.status].sort(), [200, 409]);
	assert.equal(queued.length, 1);
	database.db.prepare("INSERT INTO relay_seen (signature, seen_at) VALUES ('old', 1)").run();
	assert.equal((await handleRelayInbound(env, await signed({ ts: ts + 1 }))).status, 200);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM relay_seen WHERE signature = 'old'").get().n, 0);
});

test("rate limits: per client IP before the signature is checked, per domain after it; limiter errors fail open", async (t) => {
	const { env, queued } = await fixture(t);
	const calls = [];
	env.RELAY_IP_RATE_LIMIT = { limit: async ({ key }) => { calls.push(key); return { success: !calls.includes("deny-ip") }; } };
	const ip = await signed(); ip.headers.set("cf-connecting-ip", "203.0.113.9");
	assert.equal((await handleRelayInbound(env, ip)).status, 200);
	assert.deepEqual(calls, ["relay-ip:203.0.113.9"]);
	env.RELAY_IP_RATE_LIMIT = { limit: async () => ({ success: false }) };
	assert.equal((await handleRelayInbound(env, await signed({ ts: Math.floor(Date.now() / 1000) + 1 }))).status, 429);
	env.RELAY_IP_RATE_LIMIT = undefined;
	env.RELAY_DOMAIN_RATE_LIMIT = { limit: async ({ key }) => { calls.push(key); return { success: false }; } };
	assert.equal((await handleRelayInbound(env, await signed({ ts: Math.floor(Date.now() / 1000) + 2 }))).status, 429);
	assert.ok(calls.includes("relay-domain:acme.my"));
	const before = queued.length;
	env.RELAY_DOMAIN_RATE_LIMIT = { limit: async () => { throw new Error("down"); } };
	t.mock.method(console, "warn", () => {});
	assert.equal((await handleRelayInbound(env, await signed({ ts: Math.floor(Date.now() / 1000) + 3 }))).status, 200);
	assert.equal(queued.length, before + 1);
	// a bad signature never spends the per-domain budget: nobody can burn a victim's budget
	const spent = [];
	env.RELAY_DOMAIN_RATE_LIMIT = { limit: async ({ key }) => { spent.push(key); return { success: true }; } };
	assert.equal((await handleRelayInbound(env, await signed({ secret: "cd".repeat(32) }))).status, 401);
	assert.deepEqual(spent, []);
});

test("the header map arrives as base64 of UTF-8 JSON (non-ASCII safe) and is handed to the intake; garbage falls back to the message's own headers", async (t) => {
	const { env, queued } = await fixture(t);
	const map = JSON.stringify({ subject: "Tuan Haji — cenderamata 🎁", "x-long": "a".repeat(5000) });
	assert.equal((await handleRelayInbound(env, await signed({ headers: b64(map) }))).status, 200);
	assert.equal(queued[0].headers.subject, "Tuan Haji — cenderamata 🎁");
	assert.equal((await handleRelayInbound(env, await signed({ headers: "%%%not base64", ts: Math.floor(Date.now() / 1000) + 1 }))).status, 200);
	assert.equal(queued[1].headers.subject, "hi");
});

test("an unknown mailbox is a permanent refusal (422), not stored", async (t) => {
	const { env, queued } = await fixture(t);
	const res = await handleRelayInbound(env, await signed({ to: "ghost@acme.my" }));
	assert.equal(res.status, 422);
	assert.equal((await res.json()).action, "reject");
	assert.equal(queued.length, 0);
});

test("registering is idempotent for the owner, replaces the secret, and never touches a native domain or another owner", async (t) => {
	const { env, database, domainId } = await fixture(t);
	const again = await registerRelayDomain(env, { hostname: "ACME.my", userId: "u1", secret: "cd".repeat(32) });
	assert.deepEqual(again, { id: domainId, created: false });
	assert.equal(await getRelaySecret(env, "acme.my"), "cd".repeat(32));
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM domains WHERE hostname = 'acme.my'").get().n, 1);
	assert.equal(database.db.prepare("SELECT zone_id, status FROM domains WHERE id = ?").get(domainId).zone_id, "manual");
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u2', 'o2@one.test', 'Two', 'x', 'user', 1)").run();
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d2', 'u1', 'native.my', 'zone9', 'active', 1)").run();
	await assert.rejects(registerRelayDomain(env, { hostname: "native.my", userId: "u1", secret: SECRET }), (e) => e instanceof RelayError && e.status === 409);
	await assert.rejects(registerRelayDomain(env, { hostname: "acme.my", userId: "u2", secret: SECRET }), (e) => e instanceof RelayError && e.status === 409);
	await assert.rejects(registerRelayDomain(env, { hostname: "nouser.my", userId: "ghost", secret: SECRET }), (e) => e instanceof RelayError && e.status === 404);
	await assert.rejects(registerRelayDomain(env, { hostname: "bad_host", userId: "u1", secret: SECRET }), (e) => e.status === 400);
	await assert.rejects(registerRelayDomain(env, { hostname: "new.my", userId: "u1", secret: "short" }), (e) => e.status === 400);
});
