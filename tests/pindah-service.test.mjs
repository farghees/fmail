import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(root, "node_modules", "pindah-service-"));
after(() => rmSync(out, { recursive: true, force: true }));

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(){return globalThis.t.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.t.env}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.t.user} export async function requireUser(){return globalThis.t.user}",
	"@/lib/import/imap": "export const listImapFolders=(i)=>globalThis.t.listFolders(i); export const fetchImapFolderHeaders=(i)=>globalThis.t.headers(i);",
	// The real import job runs in the queue; here it only records a row whose status the test moves by hand.
	"@/lib/import/jobs": "export async function createImapImportJob(env,{userId,mailboxId,password,spec}){const id='imp_'+(++globalThis.t.seq);globalThis.t.passwords.push(password);globalThis.t.sqlite.prepare(\"INSERT INTO import_jobs(id,user_id,mailbox_id,kind,label,status,spec,created_at,updated_at) VALUES (?,?,?,'imap','x','queued',?,0,0)\").run(id,userId,mailboxId,JSON.stringify(spec));return {id}}",
	"@/app/api/accounts/create": "export async function createAccountResponse(){throw new Error('not used')}",
};
await build({
	stdin: {
		contents: `export * as svc from "./src/lib/pindah/service.ts";
			export * as list from "./src/app/api/pindah/route.ts";
			export * as detail from "./src/app/api/pindah/[id]/route.ts";
			export * as action from "./src/app/api/pindah/[id]/action/route.ts";
			export * as report from "./src/app/pindah-report/[token]/route.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(out, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	alias: { "@": join(root, "src") },
	logLevel: "silent",
	plugins: [{
		name: "mocks",
		setup(b) {
			b.onResolve({ filter: /^(next\/server|@\/db|@\/lib\/cloudflare|@\/lib\/auth\/cookies|@\/lib\/import\/(imap|jobs)|@\/app\/api\/accounts\/create)$/ }, (a) => ({ path: a.path, namespace: "mock" }));
			b.onLoad({ filter: /.*/, namespace: "mock" }, (a) => ({ contents: mocks[a.path], loader: "js" }));
		},
	}],
});
const { svc, list, detail, action, report } = await import(pathToFileURL(join(out, "entry.mjs")).href);

const HOUR = 3600_000;
const T0 = new Date("2026-12-01T00:00:00Z");
// Every migration file, as `wrangler d1 migrations apply` runs them (the journal omits some).
const migrationSql = readdirSync(join(root, "drizzle/migrations")).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(join(root, "drizzle/migrations", f), "utf8"));
const KEY = Buffer.alloc(32, 3).toString("base64");
const admin = { id: "u_admin", role: "admin", isPrimaryAdmin: true, canManageUsers: false, canManageMailboxes: false, createdByUserId: null };

let t;
beforeEach(() => {
	t?.sqlite.close();
	const sqlite = new DatabaseSync(":memory:");
	for (const sql of migrationSql) for (const stmt of sql.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
	const db = drizzle(async (sql, params, method) => {
		const q = sqlite.prepare(sql);
		if (method === "run") { q.run(...params); return { rows: [] }; }
		q.setReturnArrays(true);
		return { rows: q.all(...params) };
	});
	const sent = [];
	t = {
		sqlite, db, sent, seq: 0, passwords: [], user: admin,
		env: { MIGRATION_KEY: KEY, OUTBOUND_QUEUE: { send: async (m) => void sent.push(m) } },
		listFolders: async () => ["INBOX", "Sent", "Clients", "[Gmail]"],
		headers: async () => [],
	};
	globalThis.t = t;
	sqlite.exec(`INSERT INTO users(id,email,password_hash,name,role,is_primary_admin,created_at) VALUES ('u_admin','a@x.test','h','a','admin',1,0),('u_cust','c@x.test','h','c','user',0,0);
		INSERT INTO domains(id,user_id,hostname,zone_id,created_at) VALUES ('d1','u_admin','x.test','z',0);`);
	for (const n of [1, 2, 3]) sqlite.exec(`INSERT INTO mailboxes(id,user_id,domain_id,local_part,created_at) VALUES ('m${n}','u_cust','d1','box${n}',0)`);
});
after(() => t?.sqlite.close());

const row = (n, host = "imap.old.test") => ({ oldAddress: `box${n}@old.test`, host, port: 993, secure: true, username: `box${n}@old.test`, password: `pw-${n}-secret` });
async function newJob(rows = 3, host) {
	const id = await svc.createJob(t.env, "u_admin", { name: "Acme Sdn Bhd", domainId: "d1" });
	for (let n = 1; n <= rows; n++) await svc.addRow(t.env, admin, id, row(n, host), { mailboxId: `m${n}`, address: `box${n}@x.test` });
	return id;
}
const imports = () => t.sqlite.prepare("SELECT id,status FROM import_jobs ORDER BY id").all();
const finishImports = () => t.sqlite.exec("UPDATE import_jobs SET status='completed' WHERE status IN ('queued','running')");
const job = (id) => t.sqlite.prepare("SELECT * FROM migration_jobs WHERE id=?").get(id);
const rows = (id) => t.sqlite.prepare("SELECT * FROM migration_rows WHERE job_id=? ORDER BY old_address").all(id);
const at = (hours) => new Date(T0.getTime() + hours * HOUR);

test("passwords are stored encrypted only, and rows cannot be added after copy 1 starts", async () => {
	const id = await newJob(1);
	const [r] = rows(id);
	assert.match(r.password_enc, /^v1\./);
	assert.ok(!JSON.stringify(rows(id)).includes("pw-1-secret"));
	await svc.startCopy1(t.env, "u_admin", id);
	await assert.rejects(svc.addRow(t.env, admin, id, row(2), { mailboxId: "m2", address: "box2@x.test" }), /sebelum salinan 1/);
});

test("copy 1 is rate-limited to two rows per host and the rest start as earlier ones finish", async () => {
	const id = await newJob(3);
	await svc.startCopy1(t.env, "u_admin", id);
	assert.equal(imports().length, 2);
	assert.deepEqual(t.passwords, ["pw-1-secret", "pw-2-secret"], "the existing importer receives the decrypted password");
	await svc.runPindahTick(t.env, at(0.1));
	assert.equal(imports().length, 2, "still two active, third waits");
	finishImports();
	await svc.runPindahTick(t.env, at(0.2));
	assert.equal(imports().length, 3);
	const spec = JSON.parse(t.sqlite.prepare("SELECT spec FROM import_jobs WHERE id='imp_1'").get().spec);
	assert.equal(spec.importAll, true);
	assert.deepEqual(spec.sources.map((s) => s.destination.split(":")[0]), ["system", "system", "folder"]);
	assert.equal(t.sqlite.prepare("SELECT name FROM folders WHERE mailbox_id='m1'").get().name, "Clients");
});

test("a different host is not held back by another host's cap", async () => {
	const id = await svc.createJob(t.env, "u_admin", { name: "Mixed", domainId: "d1" });
	for (const [n, host] of [[1, "a.test"], [2, "a.test"], [3, "a.test"], [1, "b.test"]]) {
		await svc.addRow(t.env, admin, id, { ...row(n, host), oldAddress: `${n}@${host}` }, { mailboxId: `m${n}`, address: `box${n}@x.test` });
	}
	await svc.startCopy1(t.env, "u_admin", id);
	assert.equal(imports().length, 3, "two on a.test plus one on b.test");
});

test("copy 2 is scheduled 24 h after copy 1 finishes, never earlier, and then runs by itself", async () => {
	const id = await newJob(2);
	await svc.startCopy1(t.env, "u_admin", id);
	finishImports();
	await svc.runPindahTick(t.env, at(1));
	assert.equal(job(id).phase, "waiting");
	assert.equal(job(id).copy2_due_at, at(25).getTime() / 1000, "due exactly 24 h after copy 1 finished");
	await svc.runPindahTick(t.env, at(24));
	assert.equal(job(id).phase, "waiting", "23 h later it still waits");
	await svc.runPindahTick(t.env, at(25.1));
	assert.equal(job(id).phase, "copy2");
	assert.equal(imports().length, 4, "a fresh import per mailbox; the importer dedupes by Message-ID");
	assert.ok(t.sqlite.prepare("SELECT 1 FROM audit_logs WHERE action='pindah.copy2.auto'").get());
});

test("the admin can start copy 2 early, but not while copy 1 runs", async () => {
	const id = await newJob(1);
	await svc.startCopy1(t.env, "u_admin", id);
	await assert.rejects(svc.startCopy2(t.env, "u_admin", id), /Tunggu salinan 1/);
	finishImports();
	await svc.runPindahTick(t.env, at(1));
	await svc.startCopy2(t.env, "u_admin", id, at(2));
	assert.equal(job(id).phase, "copy2");
});

test("a wrong app password fails that row with the clear message and does not stop the others", async () => {
	t.listFolders = async (i) => { if (i.password === "pw-2-secret") throw new Error("IMAP command failed: A0001 NO [AUTHENTICATIONFAILED] Invalid credentials"); return ["INBOX"]; };
	const id = await newJob(2);
	await svc.startCopy1(t.env, "u_admin", id);
	const [r1, r2] = rows(id);
	assert.equal(r1.error, null);
	assert.equal(r2.error, "Kata laluan aplikasi salah / IMAP belum diaktifkan");
	finishImports();
	await svc.runPindahTick(t.env, at(1));
	assert.equal(job(id).phase, "waiting", "a failed row is settled, not stuck");
	// The admin fixes the password and retries.
	t.listFolders = async () => ["INBOX"];
	await svc.retryRow(t.env, "u_admin", id, r2.id, "new-pw");
	assert.equal(rows(id)[1].error, null);
	assert.ok(rows(id)[1].copy1_import_id);
	assert.equal(t.passwords.at(-1), "new-pw");
});

// Header blocks as an IMAP server would hand them to fetchImapFolderHeaders.
const hdr = (id, subject = "hello") => new TextEncoder().encode(`Message-ID: ${id}\r\nSubject: ${subject}\r\n\r\n`).buffer;
function insertFmail(mailbox, providerId) {
	t.sqlite.prepare("INSERT INTO messages(id,user_id,mailbox_id,direction,provider_message_id,from_addr,to_addr,subject,snippet,raw_r2_key,status,read,starred,created_at) VALUES (?,?,?,'inbound',?,'f','t','s','','k','received',0,0,0)").run(`msg_${mailbox}_${providerId}`, "u_cust", mailbox, providerId);
}

async function runVerifyQueue() {
	while (t.sent.length) await svc.processVerify(t.env, t.sent.shift());
}

async function reachVerify() {
	const id = await newJob(2);
	await svc.startCopy1(t.env, "u_admin", id);
	finishImports();
	await svc.runPindahTick(t.env, at(1));
	await svc.startCopy2(t.env, "u_admin", id, at(26));
	finishImports();
	await svc.runPindahTick(t.env, at(27));
	return id;
}

test("verification marks equal folders and lists what is missing; the verdict is Tiada Emel Hilang only when all pass", async () => {
	t.listFolders = async () => ["INBOX", "Sent"];
	t.headers = async ({ folder }) => (folder === "INBOX" ? [{ uid: "1", size: 10, header: hdr("<a@old>") }, { uid: "2", size: 10, header: hdr("<b@old>", "Invoice") }] : [{ uid: "1", size: 10, header: hdr("<s@old>") }]);
	const id = await reachVerify();
	assert.equal(job(id).phase, "verify");
	assert.equal(t.sent.length, 2, "one verify chain per mailbox");
	for (const mb of ["m1", "m2"]) for (const k of ["<a@old>", "<b@old>", "<s@old>"]) insertFmail(mb, k);
	await runVerifyQueue();
	let view = await svc.getJobView(t.env, id);
	assert.equal(view.verdict, "pass");
	assert.equal(view.rows[0].verify.folders.length, 2);
	assert.deepEqual(view.rows[0].verify.folders.map((f) => [f.folder, f.old, f.found, f.missing]), [["INBOX", 2, 2, 0], ["Sent", 1, 1, 0]]);

	// One message disappears from Fmail; re-running verify must catch it.
	t.sqlite.prepare("DELETE FROM messages WHERE mailbox_id='m2' AND provider_message_id='<b@old>'").run();
	await svc.startVerify(t.env, "u_admin", id);
	await runVerifyQueue();
	view = await svc.getJobView(t.env, id);
	assert.equal(view.verdict, "fail");
	const inbox = view.rows[1].verify.folders[0];
	assert.deepEqual([inbox.missing, inbox.missingList[0].messageId, inbox.missingList[0].subject], [1, "<b@old>", "Invoice"]);
	assert.ok(t.sqlite.prepare("SELECT 1 FROM audit_logs WHERE action='pindah.verify.start' AND actor_user_id='u_admin'").get(), "who verified is logged");
});

test("a folder the old server will not open (Gmail label parent) is reported but not counted as missing", async () => {
	t.listFolders = async () => ["INBOX"];
	t.headers = async () => { throw new Error("IMAP command failed: A0003 NO [NONEXISTENT] Unknown Mailbox"); };
	const id = await reachVerify();
	await runVerifyQueue();
	const view = await svc.getJobView(t.env, id);
	assert.equal(view.verdict, "pass");
	assert.match(view.rows[0].verify.folders[0].unreadable, /NONEXISTENT/);
});

test("a verification that cannot log in is an error, never a pass", async () => {
	t.listFolders = async () => ["INBOX"];
	t.headers = async () => { throw new Error("IMAP command failed: A0001 NO [AUTHENTICATIONFAILED] Invalid credentials"); };
	const id = await reachVerify();
	await runVerifyQueue();
	const view = await svc.getJobView(t.env, id);
	assert.equal(view.verdict, "pending");
	assert.equal(view.rows[0].verifyError, "Kata laluan aplikasi salah / IMAP belum diaktifkan");
});

const call = (mod, fn, body, params, url = "https://mail.test/x") => mod[fn](new Request(url, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), { params: Promise.resolve(params ?? {}) });

test("only the primary admin or an admin allowed to manage users may use the API", async () => {
	const id = await newJob(1);
	const cases = [
		[{ id: "u_cust", role: "user", isPrimaryAdmin: false, canManageUsers: true }, 403],
		[{ id: "u_x", role: "admin", isPrimaryAdmin: false, canManageUsers: false }, 403],
		[null, 401],
		[{ id: "u_y", role: "admin", isPrimaryAdmin: false, canManageUsers: true, canManageMailboxes: false, createdByUserId: "u_admin" }, 200],
		[admin, 200],
	];
	for (const [user, status] of cases) {
		t.user = user;
		assert.equal((await call(list, "GET")).status, status, `list as ${user?.id}`);
		assert.equal((await call(detail, "GET", null, { id })).status, status, `detail as ${user?.id}`);
		if (status !== 200) assert.equal((await call(action, "POST", { action: "copy1" }, { id })).status, status, `action as ${user?.id}`);
	}
	assert.equal(job(id).phase, "draft", "denied callers changed nothing");
});

test("report link: bad token 404, valid token 200 without any credential, revoked 404", async () => {
	t.listFolders = async () => ["INBOX"];
	t.headers = async () => [{ uid: "1", size: 10, header: hdr("<a@old>") }];
	const id = await reachVerify();
	for (const mb of ["m1", "m2"]) insertFmail(mb, "<a@old>");
	await runVerifyQueue();
	const fetchReport = (token, q = "") => call(report, "GET", null, { token }, `https://mail.test/pindah-report/${token}${q}`);
	assert.equal((await fetchReport("short")).status, 404);
	assert.equal((await fetchReport("A".repeat(43))).status, 404, "well-formed but unknown");
	t.user = admin;
	const { token } = await (await call(action, "POST", { action: "share" }, { id })).json();
	assert.match(token, /^[A-Za-z0-9_-]{43}$/);
	t.user = null; // the report needs no session
	const ok = await fetchReport(token);
	assert.equal(ok.status, 200);
	assert.match(ok.headers.get("content-security-policy"), /default-src 'none'/);
	const html = await ok.text();
	assert.match(html, /Tiada Emel Hilang ✅/);
	for (const secret of ["pw-1-secret", "imap.old.test", "password_enc", "v1."]) assert.ok(!html.includes(secret), `no ${secret}`);
	assert.match(await (await fetchReport(token, "?lang=en")).text(), /No Email Lost ✅/);
	t.user = admin;
	await call(action, "POST", { action: "revoke" }, { id });
	t.user = null;
	assert.equal((await fetchReport(token)).status, 404, "revoked link is dead");
});

test("completing a job deletes every stored credential and cancels what was still running", async () => {
	const id = await newJob(2);
	await svc.startCopy1(t.env, "u_admin", id);
	await svc.completeJob(t.env, "u_admin", id);
	assert.deepEqual(rows(id).map((r) => r.password_enc), [null, null]);
	assert.equal(job(id).phase, "completed");
	assert.ok(job(id).creds_deleted_at);
	assert.deepEqual(imports().map((i) => i.status), ["cancelled", "cancelled"]);
	await assert.rejects(svc.startVerify(t.env, "u_admin", id), /Pengesahan boleh dijalankan|dipadam/);
});

test("credentials are deleted 14 days after copy 2 and at the latest 30 days after creation", async () => {
	const id = await reachVerify();
	const copy2Done = job(id).copy2_finished_at * 1000;
	const expires = job(id).creds_expire_at * 1000;
	assert.equal(expires, copy2Done + 14 * 24 * HOUR);
	await svc.runPindahTick(t.env, new Date(expires - 1000));
	assert.ok(rows(id).every((r) => r.password_enc), "still there a second before");
	await svc.runPindahTick(t.env, new Date(expires + 1000));
	assert.ok(rows(id).every((r) => r.password_enc === null), "gone after");
	assert.equal(job(id).phase, "completed");

	const idle = await newJob(1);
	assert.equal(job(idle).creds_expire_at * 1000, new Date(job(idle).created_at * 1000).getTime() + 30 * 24 * HOUR);
	await svc.runPindahTick(t.env, new Date(job(idle).creds_expire_at * 1000 + 1000));
	assert.equal(rows(idle)[0].password_enc, null);
});
