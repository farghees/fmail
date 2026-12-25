import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-booking-guest-emails-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: { g: join(root, "src/lib/booking/guest-emails.ts") },
	outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const { isPlainEmailAddress, parseBookingGuestEmails } = await import(pathToFileURL(join(dir, "g.mjs")).href);

const bad = [
	"a@x.com,b@y.com,c@z.com", "a@x.com;b@y.com", "a@x.com b@y.com", '"Pay now at evil.com/pay"<victim@x.com>',
	"\"Pay\u2800now\u2800at\u2800evil.com/pay\"<victim@x.com>", "Pay\u2800now@x.com", "victim@x.com\u2800", "vic\u200Btim@x.com", "victim@x\u200B.com", "vic\u00ADtim@x.com", "victim@x.com\u3164",
	"<victim@x.com>", "Victim <victim@x.com>", "victim@x.com (Pay now)", "(c)victim@x.com", "vic\\tim@x.com", "vic:tim@x.com", "victim@@x.com", "a@b@x.com", "victim", "victim@", "@x.com", "victim@x", "victim@.com", "victim@x..com", ".victim@x.com", "vic..tim@x.com", "victim.@x.com", "victim@-x.com",
	"victim@x.com\n", "vic\ttim@x.com", "vic\u0007tim@x.com", "vi'ctim@x.com\"", "víctim@x.com", "victim@exämple.com", `${"a".repeat(65)}@x.com`, `a@${"b".repeat(250)}.com`,
];
const good = ["victim@x.com", "first.last+tag@sub.example.co.my", "o'brien@example.com", "ali_abu-1@example.my", "x@xn--e1afmkfd.xn--p1ai"];

test("only one plain ASCII address is accepted as the booker's email", () => {
	for (const value of bad) assert.equal(isPlainEmailAddress(value), false, JSON.stringify(value));
	for (const value of good) assert.equal(isPlainEmailAddress(value), true, value);
});

test("every extra guest email follows the same rule, and a bad one rejects the list", () => {
	assert.deepEqual(parseBookingGuestEmails("a@x.com, B@y.com, a@x.com, booker@x.com", "booker@x.com"), ["a@x.com", "b@y.com"]);
	assert.deepEqual(parseBookingGuestEmails(undefined, "booker@x.com"), []);
	assert.deepEqual(parseBookingGuestEmails("", "booker@x.com"), []);
	assert.deepEqual(parseBookingGuestEmails("a@x.com,", "booker@x.com"), ["a@x.com"]);
	for (const value of ["a@x.com, Pay now <v@x.com>", "a@x.com,\"Pay\u2800now\"<v@x.com>", "a@x.com;b@y.com", "a@x.com b@y.com", "a@x.com,vic\u200Btim@x.com", `${Array.from({ length: 21 }, (_, i) => `a${i}@x.com`).join(",")}`, 5]) {
		assert.equal(parseBookingGuestEmails(value, "booker@x.com"), null, JSON.stringify(value));
	}
});
