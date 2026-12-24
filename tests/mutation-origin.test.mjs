import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const api = join(root, "src", "app", "api");
const directory = mkdtempSync(join(root, "tests", ".tmp-mutation-origin-"));
after(() => rmSync(directory, { recursive: true, force: true }));

// Every cookie-authenticated handler resolves its user through getCurrentUser (src/lib/auth/cookies.ts),
// which refuses a state-changing request whose origin is not the app's own. Bearer tokens are exempt.
const mocks = {
	"next/headers": "export async function cookies(){return {get:(name)=>name==='ep_session'?{value:'tok'}:undefined}}",
	"@/lib/auth/session": "export const SESSION_COOKIE='ep_session'; export async function getUserFromSession(env, token){return token==='tok'||token==='bearer'?{id:'u1',disabled:false}:null}",
};
await build({
	stdin: {
		contents: `
			export { getCurrentUser, requireUser } from "./src/lib/auth/cookies.ts";
			export { isSameOriginRequest, hasValidSessionMutationOrigin } from "./src/lib/auth/origin.ts";
		`,
		resolveDir: root,
		sourcefile: "mutation-origin-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	plugins: [{
		name: "mocks",
		setup(builder) {
			builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
		},
	}],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const call = (method, headers = {}, url = "https://mail.example.com/api/x") => app.getCurrentUser({}, new Request(url, { method, headers }));

test("a cookie session is refused on a mutation from another origin", async () => {
	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		assert.equal(await call(method), null, `${method} without origin headers`);
		assert.equal(await call(method, { Origin: "https://evil.example.net" }), null);
		assert.equal(await call(method, { "Sec-Fetch-Site": "same-site" }), null, "sibling subdomain");
		assert.equal(await call(method, { "Sec-Fetch-Site": "cross-site" }), null);
		assert.equal(await call(method, { "Sec-Fetch-Site": "none" }), null);
		assert.ok(await call(method, { "Sec-Fetch-Site": "same-origin" }), `${method} same-origin`);
		assert.ok(await call(method, { Origin: "https://mail.example.com" }), `${method} matching Origin`);
	}
});

test("both hosts of the shared Worker work from their own pages, and not from each other", async () => {
	const two = "https://mail.two.example/api/x";
	assert.ok(await call("POST", { Origin: "https://mail.two.example" }, two));
	assert.equal(await call("POST", { Origin: "https://mail.example.com" }, two), null);
});

test("reads and bearer-token requests are unaffected", async () => {
	assert.ok(await call("GET"));
	assert.ok(await call("GET", { "Sec-Fetch-Site": "cross-site" }));
	assert.ok(await call("POST", { Authorization: "Bearer bearer" }), "app and API clients send a bearer token and no Origin");
	assert.equal(await call("POST", { Authorization: "Bearer wrong" }), null);
	assert.ok(await app.getCurrentUser({}), "no request (server components) still resolves the cookie");
	await assert.rejects(app.requireUser({}, new Request("https://mail.example.com/api/x", { method: "POST" })));
});

test("the strict check used by the account switcher has no bearer or missing-Origin exemption", () => {
	const strict = (headers) => app.isSameOriginRequest(new Request("https://mail.example.com/api/auth/switch", { method: "POST", headers }));
	assert.equal(strict({}), false);
	assert.equal(strict({ Authorization: "Bearer x" }), false);
	assert.equal(strict({ Origin: "https://mail.example.com" }), true);
	assert.equal(strict({ Origin: "https://evil.example.com" }), false);
});

// Handlers that do not authenticate with the session cookie, so the origin rule does not apply to them.
const EXEMPT = {
	"v1/": "API-key bearer surface (authenticateApiKey / authenticateAdminApiKey); browsers never attach the key. groupware-site reaches it through a service binding with an API key",
	"accounts/[id]/mailbox-access/route.ts": "stub that answers 410 and does nothing",
	"inbound/relay/route.ts": "relay Worker, HMAC-signed with the per-domain secret",
	"inbound/route.ts": "signed webhook from the relay Worker (INBOUND_WEBHOOK_SECRET)",
	"inbound/resend/route.ts": "Svix-signed provider webhook",
	"inbound/ses/route.ts": "SNS endpoint guarded by a secret URL token",
	"mobile/push/route.ts": "device key bearer token",
	"auth/device/route.ts": "mobile sign-in by credentials in the body; DELETE authenticates with a device key",
	"public/booking/[eventId]/route.ts": "public booking form, designed to be posted from external pages",
	"auth/login/route.ts": "pre-session credential endpoint (Turnstile and password)",
	"auth/register/route.ts": "pre-session sign-up (Turnstile / setup token)",
	"auth/password-reset/": "pre-session, Turnstile protected or proves a single-use emailed token",
	"auth/mfa/verify/route.ts": "pre-session, proves a login challenge token",
	"auth/passkey/": "pre-session login challenge or single-use enrolment grant",
	"setup/": "first-run setup, only works before any account exists",
	"seed/route.ts": "development seeding, refuses outside a fresh dev database",
};
const exemptReason = (relative) => Object.entries(EXEMPT).find(([prefix]) => relative === prefix || (prefix.endsWith("/") && relative.startsWith(prefix)))?.[1];
// Handlers that read the session cookie themselves instead of through getCurrentUser must carry their own check.
const OWN_CHECK = ["auth/logout/route.ts", "auth/switch/route.ts", "auth/accounts/route.ts", "auth/google/complete/route.ts"];

function* walk(dir) {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) yield* walk(path);
		else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) yield path;
	}
}
const METHODS = /export\s+(?:async\s+function|const)\s+(POST|PUT|PATCH|DELETE)\b|export\s*\{([^}]*)\}/g;
function mutationExports(source) {
	const found = new Set();
	for (const match of source.matchAll(METHODS)) {
		if (match[1]) found.add(match[1]);
		else for (const name of match[2].split(",")) { const method = name.trim().split(/\s+as\s+/).pop(); if (/^(POST|PUT|PATCH|DELETE)$/.test(method)) found.add(method); }
	}
	return found;
}
const resolveImport = (file, specifier) => {
	const base = specifier.startsWith("@/") ? join(root, "src", specifier.slice(2)) : specifier.startsWith(".") ? resolve(dirname(file), specifier) : null;
	return base && [`${base}.ts`, join(base, "index.ts")].find((candidate) => existsSync(candidate));
};
/** The handler's own source, the modules it re-exports from (route.ts -> POST.ts), and the modules those import directly (route utils). Deliberately shallow. */
function handlerSource(file, seen = new Set(), withImports = true) {
	if (seen.has(file)) return "";
	seen.add(file);
	const source = readFileSync(file, "utf8");
	let all = source;
	for (const [, specifier] of source.matchAll(/export\s*(?:\*|\{[^}]*\})\s*from\s+"([^"]+)"/g)) {
		const target = resolveImport(file, specifier);
		if (target) all += handlerSource(target, seen, withImports);
	}
	if (!withImports) return all;
	for (const [, specifier] of source.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)) {
		const target = resolveImport(file, specifier);
		if (target && !seen.has(target)) { seen.add(target); all += readFileSync(target, "utf8"); }
	}
	return all;
}
const handlers = [...walk(api)].map((file) => ({ file, relative: file.slice(api.length + 1).replaceAll("\\", "/") }))
	.map((entry) => ({ ...entry, methods: [...mutationExports(readFileSync(entry.file, "utf8"))] }))
	.filter((entry) => entry.methods.length);

test("the exemption list names real handlers", () => {
	for (const prefix of Object.keys(EXEMPT)) {
		assert.ok(handlers.some((entry) => entry.relative === prefix || (prefix.endsWith("/") && entry.relative.startsWith(prefix))), `${prefix} has no mutation handler`);
	}
});

test("every mutation handler resolves its user through the guarded session helper or is exempt for a stated reason", () => {
	assert.ok(handlers.length > 100, "the walk found the handlers");
	const resolver = /\b(getCurrentUser|requireUser|requireSessionUser|authorizeAdminRequest|authorizeDrive)\(/;
	const problems = [];
	for (const { file, relative, methods } of handlers) {
		if (exemptReason(relative)) continue;
		const text = readFileSync(file, "utf8");
		if (OWN_CHECK.includes(relative)) {
			if (!/hasValidSessionMutationOrigin\(request\)|isSameOriginRequest\(request\)/.test(text)) problems.push(`${relative} (${methods}) reads the cookie itself and needs its own origin check`);
		} else {
			if (!resolver.test(handlerSource(file))) problems.push(`${relative} (${methods}) neither uses the guarded session helper nor is exempt: classify it`);
			if (/jar\.get\(SESSION_COOKIE\)/.test(text)) problems.push(`${relative} reads the session cookie directly`);
			// Called without the request the resolver cannot see the method or the headers, so it skips the origin check.
			if (/\b(getCurrentUser|requireUser|requireSessionUser)\(\s*\w+\s*\)/.test(handlerSource(file))) problems.push(`${relative} resolves the user without passing the request`);
		}
	}
	assert.deepEqual(problems, []);
});

// groupware-site calls /api/v1/domains/<id>/resend and /api/v1/domains/relay through a service binding with a bearer
// API key and no Origin; the relay and the providers sign their requests. None of them may resolve a cookie session,
// otherwise the origin rule would start refusing them (or they would be cookie-authenticated without it).
test("API-key, webhook and relay handlers never go through the cookie session resolver", () => {
	const cookieResolver = /\b(getCurrentUser|requireUser|requireSessionUser)\(/;
	const machine = handlers.filter(({ relative }) => /^(v1\/|inbound\/|mobile\/push\/)/.test(relative));
	assert.ok(machine.length >= 10);
	for (const { file, relative } of machine) assert.equal(cookieResolver.test(handlerSource(file, new Set(), false)), false, relative);
});

test("the three routes named in the report, and the weak same-origin helper", () => {
	for (const route of ["accounts/route.ts", "admin/update/POST.ts", "backups/restore/route.ts"]) {
		const source = handlerSource(join(api, route));
		assert.match(source, /\b(requireUser|requireTeamAdmin|authorizeAdminRequest)\(/, route);
	}
	assert.doesNotMatch(readFileSync(join(root, "src", "lib", "auth", "accounts.ts"), "utf8"), /isSameOrigin\b/);
	assert.match(readFileSync(join(api, "admin", "update", "utils.ts"), "utf8"), /export async function authorizeAdminRequest[\s\S]*?requireUser\(env, request\)/);
	assert.match(readFileSync(join(api, "accounts", "utils.ts"), "utf8"), /export async function requireTeamAdmin[\s\S]*?requireUser\(env, request\)/);
});
