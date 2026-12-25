import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-booking-confirmation-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: { c: join(root, "src/lib/booking/confirmation-utils.ts") },
	outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const { buildBookingCalendarFile, buildBookingConfirmation, formatBookingWhen, parseConfirmationTemplateInput, pickGuestLocale, renderBookingTemplate, DEFAULT_CONFIRMATION_SUBJECT, DEFAULT_CONFIRMATION_BODY, BOOKING_TEMPLATE_PLACEHOLDERS } = await import(pathToFileURL(join(dir, "c.mjs")).href);

const startsAt = new Date("2026-11-17T13:00:00Z");
const endsAt = new Date("2026-11-17T13:30:00Z");
const content = { eventName: "Intro call", hostName: "Paul", guestName: "Ana", location: "", notes: "", startsAt, endsAt, timeZone: "Europe/Berlin" };

test("formats the slot in the event's time zone, worded for the guest's locale", () => {
	assert.match(formatBookingWhen(startsAt, endsAt, "Europe/Berlin"), /^Tuesday,? 17 November 2026, 14:00–14:30 \(Europe\/Berlin\)$/);
	assert.match(formatBookingWhen(startsAt, endsAt, "Europe/Berlin", "de"), /^Dienstag, 17\. November 2026, 14:00–14:30 \(Europe\/Berlin\)$/);
});

test("falls back to UTC for an unknown time zone", () => {
	assert.match(formatBookingWhen(startsAt, endsAt, "Not/AZone"), /13:00–13:30 \(UTC\)$/);
});

test("picks the booking page language, then the browser's, then English", () => {
	assert.equal(pickGuestLocale("de", "en-US,en;q=0.9"), "de");
	assert.equal(pickGuestLocale(null, "fr-FR,de;q=0.8"), "fr-FR");
	assert.equal(pickGuestLocale("not a tag!", "*"), "en-GB");
	assert.equal(pickGuestLocale(undefined, undefined), "en-GB");
});

test("without a template the default English text is sent, dropping an empty location", () => {
	const mail = buildBookingConfirmation(content);
	assert.equal(mail.subject, "Confirmed: Intro call with Paul");
	assert.match(mail.text, /^Hi Ana,\n\nyour booking is confirmed: Intro call with Paul\.\n\nWhen: Tuesday,? 17 November 2026, 14:00–14:30 \(Europe\/Berlin\)\n\nThe attached calendar file/);
	assert.doesNotMatch(mail.text, /Where:|Notes:|\{/);
	const full = buildBookingConfirmation({ ...content, location: "https://meet.example/abc", notes: "About pricing" });
	assert.match(full.text, /\nWhere: https:\/\/meet\.example\/abc\n/);
	assert.doesNotMatch(full.text, /About pricing|Notes:/);
});

test("the default template only uses placeholders the editor offers", () => {
	const names = [...`${DEFAULT_CONFIRMATION_SUBJECT}\n${DEFAULT_CONFIRMATION_BODY}`.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
	assert.deepEqual([...new Set(names)].sort(), ["eventName", "guestName", "hostName", "location", "when"]);
});

test("a template fills known placeholders, leaves others as written and drops lines left empty", () => {
	const values = { guestName: "Ana", eventName: "Beratung", hostName: "Paul", when: "morgen", location: "", notes: "" };
	assert.equal(renderBookingTemplate("Hallo {guestName}, {eventName} {when} {unknown}.\nOrt: {location}\nNotiz: {notes} / {location}\nBis bald", values), "Hallo Ana, Beratung morgen {unknown}.\nBis bald");
});

test("the event's subject and body replace the default, each on its own", () => {
	const guest = { ...content, eventName: "Beratung", guestName: "Ana", location: "Telefon", notes: "Preise" };
	const custom = buildBookingConfirmation(guest, "de", { subject: "Termin am {when} für {guestName}", body: "Hallo {guestName},\nwir sehen uns {when} ({location}).\n{notes}" });
	assert.equal(custom.subject, "Termin am Dienstag, 17. November 2026, 14:00–14:30 (Europe/Berlin) für Ana");
	assert.equal(custom.text, "Hallo Ana,\nwir sehen uns Dienstag, 17. November 2026, 14:00–14:30 (Europe/Berlin) (Telefon).");
	const subjectOnly = buildBookingConfirmation(guest, "de", { subject: "Ihr Termin", body: "" });
	assert.equal(subjectOnly.subject, "Ihr Termin");
	assert.match(subjectOnly.text, /^Hi Ana/);
	const bodyOnly = buildBookingConfirmation(guest, "de", { subject: "", body: "Danke!" });
	assert.equal(bodyOnly.subject, "Confirmed: Beratung with Paul");
	assert.equal(bodyOnly.text, "Danke!");
});

test("confirmation fields in a booking event request are optional, trimmed and bounded", () => {
	assert.equal(parseConfirmationTemplateInput({ name: "x" }), undefined);
	assert.equal(parseConfirmationTemplateInput(null), undefined);
	assert.deepEqual(parseConfirmationTemplateInput({ confirmationSubject: " Hi\r\nthere ", confirmationBody: " a\r\nb " }), { subject: "Hi there", body: "a\nb" });
	assert.deepEqual(parseConfirmationTemplateInput({ confirmationBody: "only body" }), { subject: "", body: "only body" });
	assert.equal(parseConfirmationTemplateInput({ confirmationSubject: 5 }), null);
	assert.equal(parseConfirmationTemplateInput({ confirmationSubject: "x".repeat(201) }), null);
	assert.equal(parseConfirmationTemplateInput({ confirmationBody: "x".repeat(5001) }), null);
});

test("the calendar file is a plain event to add, not a meeting request", () => {
	const ics = new TextDecoder().decode(buildBookingCalendarFile({ title: "Beratung (Paul)", description: "Hallo", location: "Telefon", startsAt, endsAt, uid: "bkg_1" }));
	assert.match(ics, /\r\nMETHOD:PUBLISH\r\n/);
	assert.match(ics, /\r\nDTSTART:20261117T130000Z\r\nDTEND:20261117T133000Z\r\n/);
	assert.doesNotMatch(ics, /ORGANIZER|ATTENDEE|RSVP/);
});

const greeting = (guestName) => buildBookingConfirmation({ ...content, guestName }).text.split("\n")[0];
const said = (guestName) => greeting(guestName).slice("Hi ".length, -1);

const realNames = [
	["Muhammad Ali bin Abu Bakar"], ["Siti Nurhaliza binti Tarudin"], ["Ravi a/l Subramaniam"], ["Devi A/P Kumar"], ["Raju S/O Muthu"], ["Kumar d/o Ramasamy"],
	["Dato' Sri Ahmad Zahid"], ["Ts. Dr. Lim Wei Jie"], ["Patrick O'Brien"], ["Jean-Luc Picard"], ["Nur-Aisyah O\u2019Connor"], ["Maria Jos\u00E9 da Silva"],
	["Ali @ Abu"], ["Tan Ah Kow @ Alex Tan"], ["Mohd.Faizal", "Mohd. Faizal"], ["S.Kumar", "S. Kumar"], ["J.R.R. Tolkien", "J. R. R. Tolkien"],
	["\u062F.\u0645\u062D\u0645\u062F", "\u062F. \u0645\u062D\u0645\u062F"], ["\u0645\u062D\u0645\u062F \u0628\u0646 \u0639\u0628\u062F \u0627\u0644\u0644\u0647"], ["\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u0639\u0644\u06CC"],
	["\u674E \u5C0F\u9F8D"], ["\u9648\u5927\u6587"], ["\u738B\u5C0F\u660E, Jr."],
	["\u0BAE\u0BC1\u0BB0\u0BC1\u0B95\u0BA9\u0BCD \u0B9A\u0BC1\u0BAA\u0BCD\u0BB0\u0BAE\u0BA3\u0BBF\u0BAF\u0BAE\u0BCD"], ["\u0B95\u0BBE\u0BB0\u0BCD\u0BA4\u0BCD\u0BA4\u0BBF\u0B95\u0BCD a/p \u0BB0\u0BBE\u0B9C\u0BBE"],
];
test("ordinary names are kept; a dot glued to the next word gets a space so it cannot read as a web address", () => {
	for (const [name, shown = name] of realNames) assert.equal(said(name), shown, name);
});

const attacks = [
	"paypal\u200B.com/login", "paypal\u00AD.com/login", "cafe\u0301.com", "example.\u092D\u093E\u0930\u0924/pay", "//1.1.1.1/pay", "paypal\u3002com/login", "paypal\u3002com",
	"Win RM5000 call +60123456789 now", "Ana https://evil.example/pay", "pay@evil.example", "Ana pay@evil.example", "www.evil.example", "evil.com/x", "t.me/x", "mailto:a@b.co", "<b>x</b>", "[p](http://e.co)",
	"Ana\r\nBcc: x@evil.test\r\nSubject: hacked", "Ana\u2800now", "Ana\u0007x", "Ana\u202Egnp.exe", "A".repeat(61), "\u0B95\u0BC1".repeat(61), "Ali@Abu", "a/b", "evil.com\\pay", "Ana (call now)", 'Ana "Abu"',
];
test("a name that is not plain words becomes guest as a whole, and nothing in what is left can read as a link", () => {
	for (const name of attacks) {
		const shown = said(name);
		assert.doesNotMatch(shown, /[\p{L}\p{M}]\.[\p{L}\p{M}]|[\p{Cf}\p{Cc}\u2800\d/:<>\\]|@(?! )/u, JSON.stringify(name));
		assert.ok(shown === "guest" || /^[\p{L}\p{M}. ]+$/u.test(shown), JSON.stringify([name, shown]));
	}
	for (const name of attacks.filter((name) => !["paypal\u3002com", "cafe\u0301.com", "www.evil.example", "Ana\u202Egnp.exe"].includes(name))) assert.equal(said(name), "guest", JSON.stringify(name));
	assert.equal(said("paypal\u3002com"), "paypal. com");
	assert.equal(said("cafe\u0301.com"), "caf\u00E9. com");
	assert.equal(said("www.evil.example"), "www. evil. example");
	assert.equal(said("Ana\u202Egnp.exe"), "Anagnp. exe");
});

test("sixty characters pass and sixty-one do not, counting whole characters", () => {
	assert.equal(said("\u0B95\u0BC1".repeat(60)), "\u0B95\u0BC1".repeat(60));
	assert.equal(said("A".repeat(60)), "A".repeat(60));
	assert.equal(said("\u0B95\u0BC1".repeat(61)), "guest");
});

test("the same limits hold in a custom subject and body", () => {
	const custom = buildBookingConfirmation({ ...content, guestName: "Ana https://evil.example pay@evil.example" }, "en-GB", { subject: "For {guestName}", body: "Dear {guestName}" });
	assert.equal(custom.subject, "For guest");
	assert.equal(custom.text, "Dear guest");
});

test("the guest never receives the booker's notes, even from a template that asks for {notes}", () => {
	const guest = { ...content, notes: "Pay now at evil.com/pay", location: "Phone" };
	const custom = buildBookingConfirmation(guest, "en-GB", { subject: "About {notes}", body: "Hi {guestName}\n{notes}\nNotes: {notes}\nBye {when}" });
	assert.equal(custom.subject, "Confirmed: Intro call with Paul");
	assert.doesNotMatch(custom.text, /evil|Pay now|\{notes\}|Notes:/);
	assert.match(custom.text, /^Hi Ana\nBye /);
	assert.ok(!BOOKING_TEMPLATE_PLACEHOLDERS.includes("notes"));
});
