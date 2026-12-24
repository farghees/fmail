import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

// Pindah runs the ordinary IMAP import on behalf of a customer, started by an administrator who has no access to the
// customer's mailbox. The access re-check and private drafts (upstream 0.5.6) must not break or hide that copy.
const { app, newDatabase } = await loadApp("pindah-import-owner", `export { createImapImportJob, processImportJob } from "./src/lib/import/jobs.ts";`, {
	mocks: { "./imap": "export async function fetchImapMessages(input){return globalThis.pindahImap(input)}" },
});

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('admin', 'admin@example.com', 'h', 'Admin', 'admin', 1), ('cust', 'cust@x.my', 'h', 'Customer', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'admin', 'x.my', 'z', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb', 'cust', 'd1', 'cust', 1);`;
const raw = new TextEncoder().encode("From: cust@x.my\r\nTo: b@y.my\r\nSubject: Draf\r\nMessage-ID: <1@old>\r\nDate: Tue, 01 Dec 2026 00:00:00 +0000\r\n\r\nIsi\r\n").buffer;
const spec = { host: "imap.old.my", port: 993, secure: true, username: "cust@old.my", limit: 100, importAll: true, sources: [{ folder: "Drafts", destination: "system:drafts" }] };

async function run(t, extra) {
	const { env, sqlite } = await newDatabase(t, SEED);
	env.BUCKET = { put: async () => {}, get: async () => null, delete: async () => {} };
	env.OUTBOUND_QUEUE = { send: async () => {} };
	globalThis.pindahImap = async () => ({ messages: [{ filename: "Drafts-1.eml", raw, read: true, starred: false }], total: 1, nextOffset: null });
	const job = await app.createImapImportJob(env, { userId: "admin", mailboxId: "mb", password: "p", spec: { ...spec, ...extra } });
	await app.processImportJob(env, { kind: "import.run", jobId: job.id, imapPassword: "p" });
	return { job: { ...sqlite.prepare("SELECT status, error, user_id, imported FROM import_jobs").get() }, message: sqlite.prepare("SELECT user_id, status, private_draft FROM messages").get() };
}

test("a Pindah copy runs for an administrator without mailbox access, and its drafts belong to the customer", async (t) => {
	const { job, message } = await run(t, { forMailboxOwner: true });
	assert.deepEqual(job, { status: "completed", error: null, user_id: "admin", imported: 1 });
	assert.deepEqual({ ...message }, { user_id: "cust", status: "draft", private_draft: 1 });
});

test("without the Pindah flag the same administrator is still refused", async (t) => {
	const { job, message } = await run(t, {});
	assert.equal(job.status, "failed");
	assert.match(job.error, /no longer have access/);
	assert.equal(message, undefined);
});

test("mail imported before the upgrade is handed to the mailbox owner, other people's drafts are not", async (t) => {
	const { sqlite } = await newDatabase(t, SEED);
	sqlite.exec(`INSERT INTO migration_jobs (id, name, created_by_user_id, creds_expire_at, created_at, updated_at) VALUES ('j', 'n', 'admin', 1, 1, 1);
		INSERT INTO migration_rows (id, job_id, old_address, host, username, target_address, target_mailbox_id, created_at) VALUES ('r', 'j', 'o', 'h', 'u', 't', 'mb', 1);`);
	const add = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, raw_r2_key, private_draft, created_at) VALUES (?, 'admin', 'mb', 'outbound', 'f', 't', 'draft', ?, 1, 1)");
	add.run("imported", "imports/imported.eml");
	add.run("written", null);
	sqlite.exec(readFileSync(new URL("../drizzle/migrations/0105_pindah_message_owner.sql", import.meta.url), "utf8"));
	const owner = (id) => sqlite.prepare("SELECT user_id FROM messages WHERE id = ?").get(id).user_id;
	assert.equal(owner("imported"), "cust");
	assert.equal(owner("written"), "admin");
});
