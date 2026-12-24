import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-relay-transient-"));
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
	plugins: [{
		// The attachment check is the one place a parser fault surfaces; it is switched on and off per test.
		name: "attachment-check",
		setup(builder) {
			builder.onResolve({ filter: /inbound-attachments$/ }, () => ({ path: "attachments", namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
				loader: "js",
				contents: "export const inboundAttachmentLimitReasonFromRaw = async () => { if (globalThis.__attachmentFault) throw new RangeError('Array buffer allocation failed'); return null; };",
			}));
		},
	}],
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


test("a transient fault is a 503 the relay retries, never a 4xx the relay bounces", async (t) => {
	t.mock.method(console, "error", () => {});
	t.mock.method(console, "warn", () => {});
	const { env, queued } = await fixture(t);
	globalThis.__attachmentFault = true;
	t.after(() => { globalThis.__attachmentFault = false; });
	const res = await handleRelayInbound(env, await signed());
	assert.equal(res.status, 503);
	assert.equal(queued.length, 0);
});

test("the retry of the same signed request after a transient fault is accepted, not a 409 replay", async (t) => {
	t.mock.method(console, "error", () => {});
	t.mock.method(console, "warn", () => {});
	const { env, database, queued } = await fixture(t);
	const ts = Math.floor(Date.now() / 1000);
	globalThis.__attachmentFault = true;
	t.after(() => { globalThis.__attachmentFault = false; });
	assert.equal((await handleRelayInbound(env, await signed({ ts }))).status, 503);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM relay_seen").get().n, 0, "the guard row is released");
	globalThis.__attachmentFault = false;
	assert.equal((await handleRelayInbound(env, await signed({ ts }))).status, 200);
	assert.equal(queued.length, 1);
	assert.equal((await handleRelayInbound(env, await signed({ ts }))).status, 409, "a finished request is still not replayable");
});

test("a failing queue is also a 503 and releases the guard", async (t) => {
	t.mock.method(console, "error", () => {});
	t.mock.method(console, "warn", () => {});
	const { env, database } = await fixture(t);
	env.INBOUND_QUEUE = { send: async () => { throw new Error("queue unavailable"); } };
	assert.equal((await handleRelayInbound(env, await signed())).status, 503);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM relay_seen").get().n, 0);
});

test("a failed forward with no mailbox to keep the message is a 503 that releases the guard", async (t) => {
	t.mock.method(console, "error", () => {});
	t.mock.method(console, "warn", () => {});
	const { env, database, queued, domainId } = await fixture(t);
	database.db.prepare("INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, action, forward_to, keep_copy, enabled, priority, created_at) VALUES ('r', 'u1', ?, 'domain', NULL, '*', 'forward', 'team@elsewhere.test', 0, 1, 10, 1)").run(domainId);
	const res = await handleRelayInbound(env, await signed({ to: "ghost@acme.my" }));
	assert.equal(res.status, 503);
	assert.equal(queued.length, 0);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM relay_seen").get().n, 0);
});
