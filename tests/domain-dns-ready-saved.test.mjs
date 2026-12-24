import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app } = await loadApp("dns-ready-saved", `export { isDomainDnsReady } from "./src/lib/domains/dns-view.ts";`, {
	// Only the DNS lookup is replaced: the real MX matching decides whether a record counts.
	mocks: { "@/lib/dns-query": "export async function queryDns(){globalThis.dnsLookups++; return globalThis.dnsAnswers} export async function reversePtr(){return null}" },
});
const domain = { id: "d1", hostname: "baru.my", zoneId: "z", receivingProvider: "cloudflare", sendingProvider: "resend" };

test("a domain first seen before its MX spread stops warning by itself; a ready one is not looked up again", async () => {
	const objects = new Map();
	const env = { BUCKET: { get: async (key) => (objects.has(key) ? { text: async () => objects.get(key) } : null), put: async (key, value) => void objects.set(key, value) } };
	const ready = () => app.isDomainDnsReady(env, domain, { saved: true });
	Object.assign(globalThis, { dnsLookups: 0, dnsAnswers: ["10 mx.old-host.my."] });
	assert.equal(await ready(), false);
	globalThis.dnsAnswers = ["13 route1.mx.cloudflare.net."];
	assert.equal(await ready(), true, "the saved no is checked again");
	assert.equal(await ready(), true);
	assert.equal(globalThis.dnsLookups, 2, "the saved yes answers without a lookup");
});
