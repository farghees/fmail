import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(root, "node_modules", "pindah-csv-"));
after(() => rmSync(out, { recursive: true, force: true }));
await build({
	stdin: { contents: `export { parseCsv } from "./src/app/(admin)/pindah/utils.ts";`, resolveDir: root, loader: "ts" },
	outfile: join(out, "entry.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
	alias: { "@": join(root, "src") },
	plugins: [{ name: "stub", setup(b) { b.onResolve({ filter: /^@\/lib\/auth\/client$/ }, (a) => ({ path: a.path, namespace: "stub" })); b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const authFetch = () => { throw new Error('no network'); };", loader: "js" })); } }],
});
const { parseCsv } = await import(pathToFileURL(join(out, "entry.mjs")).href);

test("CSV lines become rows; a header line, blanks and CRLF are tolerated; the target defaults to the old local part", () => {
	const rows = parseCsv("old_email,app_password,target_local_part\r\nsiti@old.com, abcd efgh ,siti\r\n\r\nali@old.com,pw2\r\n");
	assert.deepEqual(rows, [
		{ oldAddress: "siti@old.com", password: "abcd efgh", target: "siti" },
		{ oldAddress: "ali@old.com", password: "pw2", target: "ali" },
	]);
});
