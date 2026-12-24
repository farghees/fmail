import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-inbound-dead-letter-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { deadLetterInboundMail, DEAD_INBOUND_PREFIX } from "./src/lib/email/dead-letter.ts";
			export { settleInboundFailure, inboundRetryDelaySeconds, isFinalInboundAttempt, INBOUND_MAX_RETRIES } from "./worker-utils.ts";
			export { sweepOrphanedRawMail } from "./src/lib/email/raw-sweeper.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "dead-letter-entry.ts",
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
const { deadLetterInboundMail, DEAD_INBOUND_PREFIX, settleInboundFailure, inboundRetryDelaySeconds, isFinalInboundAttempt, INBOUND_MAX_RETRIES, sweepOrphanedRawMail, SqliteDatabase, applyMigrations } =
	await import(pathToFileURL(join(outDir, "entry.mjs")).href);

function bucket(initial) {
	const objects = new Map(Object.entries(initial));
	return {
		objects,
		async get(key) {
			const value = objects.get(key);
			return value ? { arrayBuffer: async () => value.body } : null;
		},
		async put(key, body, options) {
			objects.set(key, { body, options });
		},
		async delete(keys) {
			for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
		},
		async list({ prefix = "" } = {}) {
			const found = [...objects.keys()].filter((key) => key.startsWith(prefix));
			return { objects: found.map((key) => ({ key, uploaded: new Date(0) })), truncated: false };
		},
	};
}
const obj = (text = "raw") => ({ body: new TextEncoder().encode(text).buffer });
const payload = { from: "a@example.com", to: "me@example.org", rawR2Key: "inbound/abc.eml" };

test("raw mail is copied to dead/ with its envelope and error in metadata; the inbound/ original stays", async () => {
	const BUCKET = bucket({ "inbound/abc.eml": obj() });
	const key = await deadLetterInboundMail({ BUCKET }, payload, new Error("D1 down"));
	assert.equal(key, `${DEAD_INBOUND_PREFIX}abc.eml`);
	assert.ok(BUCKET.objects.has("inbound/abc.eml"), "a stored message may reference the original");
	const moved = BUCKET.objects.get(key);
	assert.equal(new TextDecoder().decode(moved.body), "raw");
	assert.equal(moved.options.customMetadata.to, "me@example.org");
	assert.equal(moved.options.customMetadata.from, "a@example.com");
	assert.equal(moved.options.customMetadata.error, "D1 down");
});

test("metadata is printable ASCII on one line and far below R2's 2 KB limit", async () => {
	const BUCKET = bucket({ "inbound/abc.eml": obj() });
	const hostile = { from: `"Zo\u00eb"\r\n <a@b.test>${"x".repeat(900)}`, to: "me@example.org\nBcc: x", rawR2Key: "inbound/abc.eml" };
	await deadLetterInboundMail({ BUCKET }, hostile, new Error(`boom\r\n\u0000${"e".repeat(2000)}`));
	const meta = BUCKET.objects.get("dead/abc.eml").options.customMetadata;
	for (const [name, value] of Object.entries(meta)) assert.match(value, /^[\x20-\x7e]*$/, name);
	assert.ok(meta.from.length <= 254 && meta.to.length <= 254 && meta.error.length <= 300);
	const size = Object.entries(meta).reduce((total, [name, value]) => total + name.length + value.length, 0);
	assert.ok(size < 1200, `metadata is ${size} bytes`);
});

test("a raw object that is already gone is not an error", async () => {
	assert.equal(await deadLetterInboundMail({ BUCKET: bucket({}) }, payload, new Error("x")), null);
});

test("the original is kept when the copy fails", async () => {
	const BUCKET = bucket({ "inbound/abc.eml": obj() });
	BUCKET.put = async () => { throw new Error("R2 put failed"); };
	await assert.rejects(deadLetterInboundMail({ BUCKET }, payload, new Error("x")));
	assert.ok(BUCKET.objects.has("inbound/abc.eml"));
});

test("the daily sweep removes old orphans under inbound/ but never touches dead/", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const BUCKET = bucket({ "inbound/orphan.eml": obj(), "dead/abc.eml": obj() });
	const removed = await sweepOrphanedRawMail({ DB: database, BUCKET }, new Date());
	assert.equal(removed, 1);
	assert.ok(!BUCKET.objects.has("inbound/orphan.eml"));
	assert.ok(BUCKET.objects.has("dead/abc.eml"));
});

function fakeMessage(attempts) {
	const calls = [];
	return { calls, attempts, body: payload, ack: () => calls.push(["ack"]), retry: (options) => calls.push(["retry", options]) };
}

test("backoff doubles from 10 s and is capped at an hour", () => {
	assert.deepEqual([1, 2, 3].map(inboundRetryDelaySeconds), [10, 20, 40]);
	assert.equal(inboundRetryDelaySeconds(30), 3600);
});

test("only the attempt after max_retries is final", () => {
	assert.equal(isFinalInboundAttempt(INBOUND_MAX_RETRIES), false);
	assert.equal(isFinalInboundAttempt(INBOUND_MAX_RETRIES + 1), true);
});

test("INBOUND_MAX_RETRIES matches max_retries of the inbound consumer in the shipped config", () => {
	const config = readFileSync(join(root, "wrangler.jsonc.example"), "utf8");
	const consumer = config.slice(config.indexOf('"consumers"'));
	const inbound = consumer.slice(consumer.indexOf("-inbound"));
	assert.equal(Number(/"max_retries":\s*(\d+)/.exec(inbound)[1]), INBOUND_MAX_RETRIES);
});

test("final attempt copies the raw mail to dead/ then acks", async (t) => {
	t.mock.method(console, "error", () => {});
	const BUCKET = bucket({ "inbound/abc.eml": obj() });
	const msg = fakeMessage(INBOUND_MAX_RETRIES + 1);
	await settleInboundFailure(msg, { BUCKET }, new Error("D1 down"));
	assert.deepEqual(msg.calls, [["ack"]]);
	assert.ok(BUCKET.objects.has("dead/abc.eml"));
	assert.ok(BUCKET.objects.has("inbound/abc.eml"));
});

test("final attempt whose copy fails falls back to a retry and never acks", async (t) => {
	t.mock.method(console, "error", () => {});
	const BUCKET = bucket({ "inbound/abc.eml": obj() });
	BUCKET.put = async () => { throw new Error("R2 down"); };
	const msg = fakeMessage(INBOUND_MAX_RETRIES + 1);
	await settleInboundFailure(msg, { BUCKET }, new Error("D1 down"));
	assert.equal(msg.calls.some((c) => c[0] === "ack"), false);
	assert.equal(msg.calls.filter((c) => c[0] === "retry").length, 1);
	assert.ok(BUCKET.objects.has("inbound/abc.eml"));
});

test("an earlier attempt retries with backoff and leaves the raw mail where it is", async () => {
	const BUCKET = bucket({ "inbound/abc.eml": obj() });
	const msg = fakeMessage(2);
	await settleInboundFailure(msg, { BUCKET }, new Error("D1 down"));
	assert.deepEqual(msg.calls, [["retry", { delaySeconds: 20 }]]);
	assert.ok(BUCKET.objects.has("inbound/abc.eml"));
	assert.ok(!BUCKET.objects.has("dead/abc.eml"));
});

test("the queue handler in worker.ts routes failed inbound mail through settleInboundFailure", () => {
	const source = readFileSync(join(root, "worker.ts"), "utf8");
	assert.match(source, /await settleInboundFailure\(/);
});
