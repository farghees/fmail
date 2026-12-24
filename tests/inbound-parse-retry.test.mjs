import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "tests", ".tmp-parse-retry-"));
after(() => rmSync(directory, { recursive: true, force: true }));

// parse.ts wrapped so a test can inject a transient fault (memory, runtime) ahead of the real parser.
const shim = `
	import * as real from ${JSON.stringify(join(root, "src/lib/email/parse.ts"))};
	export const MimeLimitError = real.MimeLimitError;
	export const buildSnippet = real.buildSnippet;
	export async function parseRawMime(raw) {
		if (globalThis.__parseFault) throw globalThis.__parseFault;
		return real.parseRawMime(raw);
	}`;
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { intakeIncomingMail } from "./src/lib/email/intake.ts";
			export { processInboundMessage } from "./src/lib/email/inbound.ts";
			export { parseRawMime, MimeLimitError } from "./src/lib/email/parse.ts";
		`,
		resolveDir: root,
		sourcefile: "parse-retry-entry.ts",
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
		name: "parse-shim",
		setup(builder) {
			// Only inbound.ts gets the shim; the entry's own export of parseRawMime stays the real one.
			builder.onResolve({ filter: /^@\/lib\/email\/parse$/ }, ({ importer }) => (importer.endsWith("/email/inbound.ts") ? { path: "shim", namespace: "shim" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "shim" }, () => ({ contents: shim, loader: "js", resolveDir: root }));
		},
	}],
});
const { SqliteDatabase, applyMigrations, intakeIncomingMail, processInboundMessage, parseRawMime, MimeLimitError } =
	await import(pathToFileURL(join(directory, "entry.mjs")).href);

const enc = new TextEncoder();
const mail = (extra = "") => enc.encode(`From: a@ext.test\r\nTo: me@one.test\r\nSubject: hi\r\nMessage-ID: <1@ext.test>\r\n${extra}\r\nbody\r\n`).buffer;
// 30 nested multipart levels: past postal-mime's depth cap, under every preflight limit.
const nested = (() => {
	let body = "Content-Type: text/plain\r\n\r\ndeep\r\n";
	for (let level = 30; level >= 1; level -= 1) body = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${body}\r\n--b${level}--\r\n`;
	return enc.encode(`From: a@ext.test\r\nTo: me@one.test\r\nSubject: deep\r\nMessage-ID: <2@ext.test>\r\n${body}`).buffer;
})();

async function setup(t, rule = "") {
	const database = new SqliteDatabase(":memory:");
	t.after(() => { delete globalThis.__parseFault; database.db.close(); });
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'admin', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('box', 'admin', 'one', 'me', 1);
		${rule}
	`);
	const objects = new Map();
	const queued = [];
	const env = {
		DB: database,
		BUCKET: {
			put: async (key, value) => { objects.set(key, value); },
			get: async (key) => objects.has(key) ? { arrayBuffer: async () => objects.get(key) } : null,
			head: async (key) => objects.has(key) ? {} : null,
			delete: async (key) => { objects.delete(key); },
		},
		INBOUND_QUEUE: { send: async (payload) => { queued.push(payload); } },
	};
	return { env, database, objects, queued };
}
const quiet = (t) => { for (const level of ["error", "warn", "info"]) t.mock.method(console, level, () => {}); };

test("postal-mime's nesting cap is a MimeLimitError, rejected at once", async () => {
	await assert.rejects(parseRawMime(nested), (error) => error instanceof MimeLimitError && /EMAXNESTINGDEPTH/.test(error.message) && error.message.startsWith("Message rejected: "));
});

test("queue: a transient parse fault rethrows and keeps the raw mail so it retries and then goes to dead/", async (t) => {
	quiet(t);
	const { env, objects, queued, database } = await setup(t);
	const result = await intakeIncomingMail(env, { from: "a@ext.test", to: "me@one.test", raw: mail(), headers: {} }, { forward: async () => false });
	assert.equal(result.action, "store");
	globalThis.__parseFault = new RangeError("Array buffer allocation failed");
	await assert.rejects(processInboundMessage(env, queued[0]), /allocation failed/);
	assert.ok(objects.has(queued[0].rawR2Key), "the raw object is still there");
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
	delete globalThis.__parseFault;
	await processInboundMessage(env, queued[0]);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM messages").get().n, 1, "the retry stores it");
});

test("queue: mail that can never parse within the limits is still dropped", async (t) => {
	quiet(t);
	const { env, objects, queued, database } = await setup(t);
	await intakeIncomingMail(env, { from: "a@ext.test", to: "me@one.test", raw: nested, headers: {} }, { forward: async () => false });
	await processInboundMessage(env, queued[0]);
	assert.ok(!objects.has(queued[0].rawR2Key));
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

const noMailboxRule = `INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, action, forward_to, keep_copy, enabled, priority, created_at)
	VALUES ('r', 'admin', 'one', 'domain', NULL, '*', 'forward', 'team@elsewhere.test', 0, 1, 10, 1);`;

test("intake: a failed forward with no mailbox to keep it throws instead of accepting mail nobody can store", async (t) => {
	quiet(t);
	const { env, queued, objects } = await setup(t, noMailboxRule);
	await assert.rejects(intakeIncomingMail(env, { from: "a@ext.test", to: "ghost@one.test", raw: mail(), headers: {} }, { forward: async () => false }), /no mailbox/);
	assert.equal(queued.length, 0);
	assert.equal(objects.size, 0);
	const done = await intakeIncomingMail(env, { from: "a@ext.test", to: "ghost@one.test", raw: mail(), headers: {} }, { forward: async () => true });
	assert.equal(done.action, "forward", "a forward that went through is still fine");
});
