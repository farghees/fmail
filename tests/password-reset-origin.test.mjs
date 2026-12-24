import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "tests", ".tmp-reset-origin-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/lib/auth/password-reset-utils.ts")],
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const { trustedResetOrigin } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// The shape of the live Worker: one APP_URL host plus one more host in HOST_BRANDING (a JSON string).
const two = {
	APP_URL: "https://mail.one.test",
	APP_HOST: "mail.one.test",
	HOST_BRANDING: JSON.stringify({ "mail.two.test": { appName: "Two" } }),
};
const url = "https://mail.one.test/api/auth/password-reset/request";

test("each configured host gets a link back to itself", () => {
	assert.equal(trustedResetOrigin(two, url, "mail.one.test"), "https://mail.one.test");
	assert.equal(trustedResetOrigin(two, "https://mail.two.test/x", "mail.two.test"), "https://mail.two.test");
	assert.equal(trustedResetOrigin(two, url, "MAIL.TWO.TEST:443"), "https://mail.two.test", "case and port are normalised");
	assert.equal(trustedResetOrigin({ ...two, HOST_BRANDING: { "mail.two.test": {} } }, url, "mail.two.test"), "https://mail.two.test", "HOST_BRANDING as an object");
});

test("a host that is not configured never reaches the link, APP_URL does", () => {
	assert.equal(trustedResetOrigin(two, "http://evil.example/api", "evil.example"), "https://mail.one.test");
	assert.equal(trustedResetOrigin({ ...two, MAILFLARE_RUNTIME: "node" }, "http://evil.example/api", "evil.example"), "https://mail.one.test");
	assert.equal(trustedResetOrigin(two, url, "mail.two.test.evil.example"), "https://mail.one.test");
	assert.equal(trustedResetOrigin(two, url, null), "https://mail.one.test");
});

test("APP_URL alone behaves as before: its origin, whatever the request says", () => {
	assert.equal(trustedResetOrigin({ APP_URL: "https://mail.example.com/" }, "https://evil.example/api", "evil.example"), "https://mail.example.com");
});

test("the self-hosted server without APP_URL trusts only configured hosts, otherwise sends nothing", () => {
	assert.equal(trustedResetOrigin({ MAILFLARE_RUNTIME: "node", APP_HOST: "mail.one.test" }, "http://127.0.0.1:3000/x", "mail.one.test"), "https://mail.one.test");
	assert.equal(trustedResetOrigin({ MAILFLARE_RUNTIME: "node" }, "http://evil.example/api", "evil.example"), null);
	assert.equal(trustedResetOrigin({ MAILFLARE_RUNTIME: "vercel" }, "http://evil.example/api", "evil.example"), null);
	assert.equal(trustedResetOrigin({ APP_URL: "  ", MAILFLARE_RUNTIME: "node" }, "http://evil.example/api", "evil.example"), null);
});

test("a malformed APP_URL sends nothing", () => {
	assert.equal(trustedResetOrigin({ APP_URL: "not a url" }, "https://mail.example.com/api", "mail.example.com"), null);
});

test("Workers without APP_URL use the request origin", () => {
	assert.equal(trustedResetOrigin({}, "https://mail.example.com/api/auth/password-reset/request", "mail.example.com"), "https://mail.example.com");
});

test("the route builds the link origin only through trustedResetOrigin and skips the mail without one", () => {
	const source = readFileSync(join(root, "src/app/api/auth/password-reset/request/route.ts"), "utf8");
	assert.match(source, /trustedResetOrigin\(env, request\.url, await getRequestHost\(\)\)/);
	assert.doesNotMatch(source, /new URL\(request\.url\)\.origin/);
	assert.match(source, /if \(!origin\) \{/);
});
