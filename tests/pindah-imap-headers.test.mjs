import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "pindah-imap-headers-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
const mockSockets = join(outDir, "sockets.mjs");
writeFileSync(mockSockets, "export const connect = (...args) => globalThis.__imapConnect(...args);\n");
await build({
	stdin: { contents: `export { fetchImapFolderHeaders } from "./src/lib/import/imap.ts";`, resolveDir: root, sourcefile: "entry.js" },
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
	plugins: [{
		name: "sockets",
		setup(b) {
			b.onLoad({ filter: /src[\\/]lib[\\/]import[\\/]imap\.ts$/ }, async (args) => ({
				contents: (await readFile(args.path, "utf8")).replace('"cloudflare:sockets"', JSON.stringify(pathToFileURL(mockSockets).href)),
				loader: "ts",
				resolveDir: dirname(args.path),
			}));
		},
	}],
});
const { fetchImapFolderHeaders } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

function startServer(folder) {
	const commands = [];
	globalThis.__imapConnect = () => {
		let controller;
		const readable = new ReadableStream({ start(c) { controller = c; } });
		const send = (s) => controller.enqueue(new Uint8Array(Buffer.from(s)));
		send("* OK ready\r\n");
		const writable = new WritableStream({
			write(chunk) {
				for (const line of Buffer.from(chunk).toString().split("\r\n").filter(Boolean)) {
					commands.push(line);
					const [tag, ...rest] = line.split(" ");
					const command = rest.join(" ");
					if (command.startsWith("LOGIN") && command.includes("bad")) return void send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
					if (command.startsWith("EXAMINE") && !folder.exists) return void send(`${tag} NO [NONEXISTENT] Unknown Mailbox\r\n`);
					if (command.startsWith("UID SEARCH")) send(`* SEARCH ${folder.messages.map((m) => m.uid).join(" ")}\r\n`);
					const fetch = command.match(/^UID FETCH ([\d,]+) \(UID RFC822\.SIZE BODY\.PEEK\[HEADER\.FIELDS \(MESSAGE-ID SUBJECT\)\]\)$/);
					if (fetch) {
						for (const uid of fetch[1].split(",")) {
							const m = folder.messages.find((x) => x.uid === uid);
							const block = m.header === null ? "" : `Message-ID: ${m.id}\r\nSubject: ${m.subject}\r\n\r\n`;
							// Some servers put UID after the literal; both orders must work.
							send(m.uidAfter
								? `* ${uid} FETCH (RFC822.SIZE ${m.size} BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT)] {${block.length}}\r\n${block} UID ${uid})\r\n`
								: `* ${uid} FETCH (UID ${uid} RFC822.SIZE ${m.size} BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT)] {${block.length}}\r\n${block})\r\n`);
						}
					}
					send(`${tag} OK done\r\n`);
				}
			},
		});
		return { readable, writable };
	};
	return commands;
}

const input = { host: "imap.example.com", port: 993, secure: true, username: "u", password: "p", folder: "INBOX" };
const decode = (h) => (h ? Buffer.from(h).toString() : null);

test("header fetch returns uid, size and the header block for each message, in either FETCH item order", async () => {
	startServer({ exists: true, messages: [
		{ uid: "10", size: 500, id: "<a@x>", subject: "One" },
		{ uid: "11", size: 700, id: "<b@x>", subject: "Two", uidAfter: true },
	] });
	const result = await fetchImapFolderHeaders(input);
	assert.deepEqual(result.map((r) => [r.uid, r.size, decode(r.header)]), [
		["10", 500, "Message-ID: <a@x>\r\nSubject: One\r\n\r\n"],
		["11", 700, "Message-ID: <b@x>\r\nSubject: Two\r\n\r\n"],
	]);
});

test("a message with no Message-ID header still comes back (with an empty header block)", async () => {
	startServer({ exists: true, messages: [{ uid: "5", size: 90, header: null }] });
	const [only] = await fetchImapFolderHeaders(input);
	assert.equal(only.uid, "5");
	assert.equal(decode(only.header)?.trim(), "");
});

test("large folders are fetched in batches of 200 UIDs and examined read-only", async () => {
	const messages = Array.from({ length: 450 }, (_, i) => ({ uid: String(i + 1), size: 10, id: `<m${i}@x>`, subject: "s" }));
	const commands = startServer({ exists: true, messages });
	const result = await fetchImapFolderHeaders(input);
	assert.equal(result.length, 450);
	assert.equal(commands.filter((c) => c.includes("HEADER.FIELDS")).length, 3);
	assert.ok(commands.some((c) => c.includes("EXAMINE")) && !commands.some((c) => / SELECT /.test(c)));
});

test("errors surface unchanged: bad login and an unopenable folder", async () => {
	startServer({ exists: true, messages: [] });
	await assert.rejects(fetchImapFolderHeaders({ ...input, password: "bad" }), /AUTHENTICATIONFAILED/);
	startServer({ exists: false, messages: [] });
	await assert.rejects(fetchImapFolderHeaders({ ...input, folder: "[Gmail]" }), /NONEXISTENT/);
});
