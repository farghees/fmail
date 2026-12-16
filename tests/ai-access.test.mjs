import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-ai-access-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: { access: join(root, "src/lib/agent/access.ts"), config: join(root, "src/lib/google-auth/config.ts") },
	outdir: outDir,
	bundle: true,
	format: "esm",
	platform: "node",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const { aiAccessError } = await import(pathToFileURL(join(outDir, "access.js")).href);
const { resolveGoogleAuth } = await import(pathToFileURL(join(outDir, "config.js")).href);

test("aiAccessError answers 403 only for a user with the assistant off", async () => {
	const denied = aiAccessError({ aiEnabled: false });
	assert.equal(denied.status, 403);
	assert.match((await denied.json()).error, /not included/);
	assert.equal(aiAccessError({ aiEnabled: true }), null);
	assert.equal(aiAccessError(null), null);
});

test("Google sign-ups start with AI off only on a host that opts out in HOST_BRANDING", () => {
	const env = {
		GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret",
		APP_HOST: "mail.main.test", GOOGLE_SIGNUP_DOMAIN: "main.test",
		HOST_BRANDING: JSON.stringify({
			"mail.free.test": { appName: "Free", googleSignupDomain: "free.test", googleSignupAiEnabled: false },
			"mail.paid.test": { appName: "Paid", googleSignupDomain: "paid.test" },
		}),
	};
	assert.equal(resolveGoogleAuth(env, "mail.free.test").aiEnabled, false);
	assert.equal(resolveGoogleAuth(env, "mail.paid.test").aiEnabled, true);
	assert.equal(resolveGoogleAuth(env, "mail.main.test").aiEnabled, true);
});
