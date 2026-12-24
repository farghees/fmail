import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "tests", ".tmp-inbound-transient-"));
after(() => rmSync(directory, { recursive: true, force: true }));
// The bundled worker keeps a handle open past the test run; sweep again when the process exits.
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));

// The parser is replaced so each test chooses how it fails.
const mocks = {
	"@/lib/email/parse": `
		export class MimeLimitError extends Error {}
		globalThis.__MimeLimitError = MimeLimitError;
		export async function parseRawMime(raw) { return globalThis.__parse(raw); }`,
};
const mockPlugin = {
	name: "mocks",
	setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	},
};
await build({
	entryPoints: [join(root, "src/lib/email/inbound-attachments.ts")],
	outfile: join(directory, "attachments.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	plugins: [mockPlugin],
});
const { inboundAttachmentLimitReasonFromRaw } = await import(pathToFileURL(join(directory, "attachments.mjs")).href);

const raw = new ArrayBuffer(8);

test("a mail that can never parse within the limits is still rejected with its reason", async () => {
	globalThis.__parse = async () => { throw new globalThis.__MimeLimitError("Message rejected: EMAXPARTCOUNT."); };
	assert.equal(await inboundAttachmentLimitReasonFromRaw(raw), "Message rejected: EMAXPARTCOUNT.");
});

test("an unexpected parser failure is not turned into a permanent reject", async (t) => {
	t.mock.method(console, "warn", () => {});
	globalThis.__parse = async () => { throw new RangeError("Array buffer allocation failed"); };
	await assert.rejects(inboundAttachmentLimitReasonFromRaw(raw), /allocation failed/);
});

test("a message within the limits passes", async () => {
	globalThis.__parse = async () => ({ attachments: [] });
	assert.equal(await inboundAttachmentLimitReasonFromRaw(raw), null);
});

// The native email() handler: a thrown check is a temporary SMTP failure (sender retries); setReject would bounce for good.
await build({
	stdin: { contents: `export { default } from "./worker.ts";`, resolveDir: root, sourcefile: "worker-entry.ts" },
	outfile: join(directory, "worker.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js" },
	logLevel: "silent",
	plugins: [{
		name: "stubs",
		setup(builder) {
			// Only the attachment check is replaced: it throws the way the real one now does for a transient parse fault.
			builder.onResolve({ filter: /inbound-attachments$/ }, () => ({ path: "attachments", namespace: "stub" }));
			// Routing and forwarding are decided per test through globals.
			builder.onResolve({ filter: /email\/incoming$/ }, () => ({ path: "incoming", namespace: "stub" }));
			builder.onResolve({ filter: /^(vinext\/|cloudflare:workers$)/ }, ({ path }) => ({ path, namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
				loader: "js",
				contents: path === "attachments"
					? "export const inboundAttachmentLimitReason = () => null; export const inboundAttachmentLimitReasonFromRaw = async () => { if (globalThis.__checkPasses) return null; throw new RangeError('Array buffer allocation failed'); };"
					: path === "incoming"
					? "export const resolveIncomingMail = async () => globalThis.__decision ?? null; export const forwardMessage = async () => globalThis.__forwarded ?? false;"
					: path === "cloudflare:workers"
						? "export class DurableObject {} export const env = {};"
						: "export default { fetch() {} };",
			}));
		},
	}],
});
const worker = (await import(pathToFileURL(join(directory, "worker.mjs")).href)).default;

test("email(): a transient parse fault throws to the SMTP session and never calls setReject", async (t) => {
	t.mock.method(console, "warn", () => {});
	t.mock.method(console, "error", () => {});
	const calls = [];
	const message = {
		from: "a@sender.test", to: "me@acme.test", rawSize: 20,
		raw: new Response("Subject: hi\r\n\r\nbody").body,
		headers: new Headers(),
		setReject: (reason) => calls.push(reason),
		forward: async () => {},
	};
	const env = { DB: { prepare() { throw new Error("db unavailable"); } }, BUCKET: {}, INBOUND_QUEUE: { send: async () => { throw new Error("must not be queued"); } } };
	await assert.rejects(worker.email(message, env, {}), /allocation failed/);
	assert.deepEqual(calls, []);
});

function incoming(t, { decision, forwarded = false }) {
	t.mock.method(console, "error", () => {});
	globalThis.__checkPasses = true;
	globalThis.__decision = decision;
	globalThis.__forwarded = forwarded;
	t.after(() => { delete globalThis.__checkPasses; delete globalThis.__decision; delete globalThis.__forwarded; });
	const calls = { rejected: [], queued: [], stored: [] };
	const message = {
		from: "a@sender.test", to: "me@acme.test", rawSize: 20,
		raw: new Response("Subject: hi\r\n\r\nbody").body,
		headers: new Headers(),
		setReject: (reason) => calls.rejected.push(reason),
		forward: async () => {},
	};
	const env = { DB: {}, BUCKET: { put: async (key) => { calls.stored.push(key); } }, INBOUND_QUEUE: { send: async (payload) => { calls.queued.push(payload); } } };
	return { calls, message, env };
}

test("email(): a failed forward with no mailbox is a temporary failure, nothing is queued or rejected", async (t) => {
	const { calls, message, env } = incoming(t, { decision: { action: "forward", forwardTo: "team@elsewhere.test", keepCopy: false } });
	await assert.rejects(worker.email(message, env, {}), /no mailbox/);
	assert.deepEqual(calls, { rejected: [], queued: [], stored: [] });
});

test("email(): a failed forward that has a mailbox is still stored and queued", async (t) => {
	const { calls, message, env } = incoming(t, { decision: { action: "forward", forwardTo: "team@elsewhere.test", keepCopy: false, mailbox: { mailboxId: "m1" } } });
	await worker.email(message, env, {});
	assert.equal(calls.queued.length, 1);
});

test("email(): a forward that went through is done", async (t) => {
	const { calls, message, env } = incoming(t, { decision: { action: "forward", forwardTo: "team@elsewhere.test", keepCopy: false }, forwarded: true });
	await worker.email(message, env, {});
	assert.deepEqual(calls, { rejected: [], queued: [], stored: [] });
});
