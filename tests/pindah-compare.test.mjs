import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(root, "node_modules", "pindah-compare-"));
after(() => rmSync(out, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `export * from "./src/lib/pindah/compare.ts"; export * from "./src/lib/pindah/crypto.ts"; export * from "./src/lib/pindah/report.ts";`,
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
});
const m = await import(pathToFileURL(join(out, "entry.mjs")).href);
const msg = (uid, messageId, subject = "s", size = 100) => ({ uid: String(uid), size, messageId, subject });

test("a folder is equal when every old message is in Fmail, wherever it was filed", () => {
	const keys = new Set(["<a@x>", "<b@x>"]);
	const result = m.compareFolder("INBOX", "inbox", [msg(1, "<a@x>"), msg(2, "<b@x>")], keys);
	assert.deepEqual([result.old, result.found, result.missing, result.missingList.length], [2, 2, 0, 0]);
});

test("missing messages are counted and listed with Message-ID and subject", () => {
	const keys = new Set(["<a@x>"]);
	const result = m.compareFolder("Clients", "custom", [msg(1, "<a@x>"), msg(2, "<gone@x>", "Invoice 7", 4096)], keys);
	assert.equal(result.missing, 1);
	assert.equal(result.found, 1);
	assert.deepEqual(result.missingList, [{ messageId: "<gone@x>", subject: "Invoice 7", size: 4096 }]);
});

test("messages without a Message-ID are matched on the importer's folder-uid-size key", () => {
	const old = msg(7, null, "no id", 321);
	assert.equal(m.importKey("Sent", old), "import:Sent-7.eml:321");
	assert.equal(m.compareFolder("Sent", "sent", [old], new Set(["import:Sent-7.eml:321"])).missing, 0);
	assert.equal(m.compareFolder("Sent", "sent", [old], new Set()).missing, 1);
});

test("the missing list is capped but the count is not", () => {
	const many = Array.from({ length: 80 }, (_, i) => msg(i + 1, `<m${i}@x>`));
	const result = m.compareFolder("INBOX", "inbox", many, new Set());
	assert.equal(result.missing, 80);
	assert.equal(result.missingList.length, m.MAX_MISSING_LISTED);
});

test("verdict passes only when every verified row has nothing missing", () => {
	const ok = { old: 1, found: 1, missing: 0, missingList: [], folder: "a", destination: "inbox" };
	const bad = { ...ok, found: 0, missing: 1 };
	assert.equal(m.verdictOf([]), "pending");
	assert.equal(m.verdictOf([{ verified: true, folders: [ok] }, { verified: false, folders: [] }]), "pending");
	assert.equal(m.verdictOf([{ verified: true, folders: [ok] }, { verified: true, folders: [ok, bad] }]), "fail");
	assert.equal(m.verdictOf([{ verified: true, folders: [ok] }, { verified: true, folders: [ok] }]), "pass");
});

test("folder plan: system folders first, custom next, All Mail last, Gmail parent dropped", () => {
	const plan = m.planFolders(["[Gmail]", "[Gmail]/All Mail", "Clients", "[Gmail]/Sent Mail", "INBOX", "[Gmail]/Starred", "[Gmail]/Spam", "[Gmail]/Trash", "Drafts"]);
	assert.deepEqual(plan.map((p) => `${p.folder}:${p.destination}`), [
		"INBOX:inbox", "[Gmail]/Sent Mail:sent", "Drafts:drafts", "[Gmail]/Spam:spam", "[Gmail]/Trash:trash",
		"Clients:custom", "[Gmail]/All Mail:archived", "[Gmail]/Starred:archived",
	]);
});

test("auth failures read as the app-password message; other errors pass through", () => {
	for (const raw of ["IMAP command failed: A0001 NO [AUTHENTICATIONFAILED] Invalid credentials", "IMAP command failed: A0001 NO LOGIN failed", "A1 NO [ALERT] Application-specific password required"]) {
		assert.equal(m.friendlyImportError(raw), "Kata laluan aplikasi salah / IMAP belum diaktifkan");
	}
	assert.match(m.friendlyImportError("IMAP connection closed unexpectedly"), /Tidak dapat bersambung/);
	assert.equal(m.friendlyImportError("something odd"), "something odd");
});

const key = Buffer.alloc(32, 7).toString("base64");

test("credentials round-trip and never appear in the ciphertext", async () => {
	const sealed = await m.encryptSecret(key, "app-pass word", "row_1");
	assert.ok(!sealed.includes("app-pass"));
	assert.equal(await m.decryptSecret(key, sealed, "row_1"), "app-pass word");
	assert.notEqual(sealed, await m.encryptSecret(key, "app-pass word", "row_1"), "fresh IV each time");
});

test("a wrong key, another row id or tampered data fails to decrypt", async () => {
	const sealed = await m.encryptSecret(key, "secret", "row_1");
	await assert.rejects(m.decryptSecret(Buffer.alloc(32, 9).toString("base64"), sealed, "row_1"), /could not be decrypted/);
	await assert.rejects(m.decryptSecret(key, sealed, "row_2"), /could not be decrypted/);
	const [v, iv, data] = sealed.split(".");
	const flipped = Buffer.from(data, "base64"); flipped[0] ^= 1;
	await assert.rejects(m.decryptSecret(key, `${v}.${iv}.${flipped.toString("base64")}`, "row_1"), /could not be decrypted/);
});

test("a missing or malformed MIGRATION_KEY is refused", async () => {
	await assert.rejects(m.encryptSecret(undefined, "x", "r"), /MIGRATION_KEY is not set/);
	await assert.rejects(m.encryptSecret(Buffer.alloc(16).toString("base64"), "x", "r"), /32 bytes/);
});

test("the report escapes data, shows no credentials and switches language", () => {
	const report = {
		name: `Acme <script>alert(1)</script>`, domainHostname: "acme.my", generatedAt: "2026-12-16T04:00:00Z", copy2FinishedAt: "2026-12-15T04:00:00Z", verdict: "fail",
		rows: [{ oldAddress: "a@old.com", targetAddress: "a@acme.my", verified: true, folders: [{ folder: "INBOX", destination: "inbox", old: 3, found: 2, missing: 1, missingList: [{ messageId: "<x@y>", subject: "<b>Hi</b>", size: 1 }] }] }],
	};
	const ms = m.renderReportHtml(report, "ms", "N0NCE", "tok");
	assert.ok(!ms.includes("<script>alert"), "name escaped");
	assert.ok(!ms.includes("<b>Hi</b>"), "subject escaped");
	assert.match(ms, /Setiap emel lama anda ada di Groupware selepas salinan kedua\. Jika ada yang tiada, kami betulkan dalam 5 hari bekerja, atau pulangkan 3 bulan yuran pertama\./);
	assert.match(ms, /❌ <span class="w">Hilang <\/span>1/);
	assert.match(m.renderReportHtml({ ...report, verdict: "pass" }, "ms", "n", "t"), /Tiada Emel Hilang ✅/);
	assert.match(m.renderReportHtml(report, "en", "n", "t"), /Every one of your old emails is in Groupware/);
	assert.equal(m.reportLang("en"), "en");
	assert.equal(m.reportLang("zz"), "ms");
});
