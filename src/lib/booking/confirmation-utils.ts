import { createCalendarInvitation } from "@/lib/calendar/utils";

export type BookingConfirmationContent = {
	eventName: string;
	hostName: string;
	guestName: string;
	location: string;
	startsAt: Date;
	endsAt: Date;
	timeZone: string;
};

/** The names a confirmation can use as {placeholder}. */
export const BOOKING_TEMPLATE_PLACEHOLDERS = ["guestName", "eventName", "hostName", "when", "location"] as const;
export type BookingTemplatePlaceholder = (typeof BOOKING_TEMPLATE_PLACEHOLDERS)[number];
export type BookingConfirmationTemplate = { subject: string; body: string };

export const CONFIRMATION_SUBJECT_MAX = 200;
export const CONFIRMATION_BODY_MAX = 5000;

/**
 * The built-in confirmation, used for whichever of subject and body an event leaves empty. The booker's notes are never
 * part of it: the booking page is public and the booker picks the recipient, so their free text must not appear in
 * mail sent from the host's address. The host reads the notes in their own calendar entry.
 */
export const DEFAULT_CONFIRMATION_SUBJECT = "Confirmed: {eventName} with {hostName}";
export const DEFAULT_CONFIRMATION_BODY = [
	"Hi {guestName},",
	"",
	"your booking is confirmed: {eventName} with {hostName}.",
	"",
	"When: {when}",
	"Where: {location}",
	"",
	"The attached calendar file adds the meeting to your calendar. Reply to this email if you need to change or cancel it.",
].join("\n");

const FALLBACK_LOCALE = "en-GB";

/** The locale for {when}: the language the guest picked on the booking page, else their browser's, else English. */
export function pickGuestLocale(localeCookie: string | null | undefined, acceptLanguage: string | null | undefined): string {
	const candidates = [localeCookie, ...(acceptLanguage ?? "").split(",").map((part) => part.split(";")[0])];
	for (const candidate of candidates) {
		const tag = candidate?.trim();
		if (!tag || tag === "*") continue;
		try {
			if (Intl.DateTimeFormat.supportedLocalesOf([tag]).length) return tag;
		} catch {
			// Not a valid language tag; try the next one.
		}
	}
	return FALLBACK_LOCALE;
}

/** "Friday 13 November 2026, 10:00–10:30 (Europe/Berlin)" in the event's time zone, worded for the guest's locale. */
export function formatBookingWhen(startsAt: Date, endsAt: Date, timeZone: string, locale = FALLBACK_LOCALE): string {
	let zone = timeZone;
	try {
		new Intl.DateTimeFormat(locale, { timeZone: zone });
	} catch {
		zone = "UTC";
	}
	const day = new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(startsAt);
	const time = new Intl.DateTimeFormat(locale, { timeZone: zone, hour: "2-digit", minute: "2-digit" });
	return `${day}, ${time.format(startsAt)}–${time.format(endsAt)} (${zone})`;
}

/**
 * Replaces known {placeholders}; anything else in braces is left as written. A line whose placeholders all come out
 * empty is dropped, so "Where: {location}" disappears for an event without a location.
 */
export function renderBookingTemplate<K extends string = BookingTemplatePlaceholder>(template: string, values: Record<K, string>): string {
	const known = (name: string): name is K => Object.hasOwn(values, name);
	return template
		.split("\n")
		.filter((line) => {
			const names = [...line.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).filter(known);
			return !names.length || names.some((name) => values[name].trim());
		})
		.map((line) => line.replace(/\{(\w+)\}/g, (match, name: string) => (known(name) ? values[name] : match)))
		.join("\n");
}

/**
 * Reads the confirmation fields of a booking event request: undefined when the request leaves them out (keep what
 * is saved), null when they are invalid.
 */
export function parseConfirmationTemplateInput(value: unknown): BookingConfirmationTemplate | null | undefined {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	if (input.confirmationSubject === undefined && input.confirmationBody === undefined) return undefined;
	const subject = input.confirmationSubject ?? "";
	const body = input.confirmationBody ?? "";
	if (typeof subject !== "string" || typeof body !== "string") return null;
	const cleanSubject = subject.replace(/[\r\n]+/g, " ").trim();
	const cleanBody = body.replace(/\r\n?/g, "\n").trim();
	if (cleanSubject.length > CONFIRMATION_SUBJECT_MAX || cleanBody.length > CONFIRMATION_BODY_MAX) return null;
	return { subject: cleanSubject, body: cleanBody };
}

const GUEST_NAME_MAX = 60;
const graphemes = new Intl.Segmenter();
// ZWNJ and ZWJ are kept only between letters, where Persian, Arabic and Indic names need them.
const JOINER_NOT_BETWEEN_LETTERS = /(?<![\p{L}\p{M}])[\u200C\u200D]|[\u200C\u200D](?![\p{L}\p{M}])/gu;
const DOT_LOOKALIKES = /[\u3002\uFF61\uFF0E\u2024\u2027\u0589\u06D4\u0701\u0702\uFE52]/g;
const SLASH_FORM = /(?<![\p{L}\p{M}])(?:a\/[lp]|[sd]\/o)(?![\p{L}\p{M}])/giu;
const PLAIN_NAME = /^[\p{L}\p{M}\u200C\u200D ,.'\u2019\u2010-]*$/u;

/**
 * The booker is anonymous and picks the recipient, and the confirmation goes out in the host's name, so the name is
 * only used when it is plain words. After NFKC and the removal of invisible characters it may hold letters, marks,
 * spaces, apostrophes, hyphens, dots, commas, a lone "@" (Ali @ Abu) and the slash of a/l, a/p, s/o, d/o. A dot glued
 * to the next word gets a space ("Mohd.Faizal" reads "Mohd. Faizal") so no word can be a web address. Anything else
 * (digits, other slashes, colons, brackets, quotes, an "@" inside a word) or more than 60 characters means "guest"
 * for the whole name, rather than a name with words cut out. The calendar entry keeps the name as typed.
 */
export function safeGuestName(name: string): string {
	const text = name
		.normalize("NFKC")
		.replace(/\p{Default_Ignorable_Code_Point}/gu, (char) => (char === "\u200C" || char === "\u200D" ? char : ""))
		.replace(JOINER_NOT_BETWEEN_LETTERS, "")
		.replace(DOT_LOOKALIKES, ".")
		.replace(/\.(?=[\p{L}\p{M}])/gu, ". ")
		.replace(/\s+/g, " ")
		.trim();
	const rest = text.replace(/(^| )@(?= |$)/g, "$1").replace(SLASH_FORM, "a");
	if (!text || !PLAIN_NAME.test(rest) || Array.from(graphemes.segment(text)).length > GUEST_NAME_MAX) return "guest";
	return text;
}

/** The guest confirmation: the event's own subject and body where set, the default template otherwise. */
export function buildBookingConfirmation(content: BookingConfirmationContent, locale = FALLBACK_LOCALE, template?: BookingConfirmationTemplate | null): { subject: string; text: string } {
	const values = {
		guestName: safeGuestName(content.guestName),
		eventName: content.eventName,
		hostName: content.hostName,
		when: formatBookingWhen(content.startsAt, content.endsAt, content.timeZone, locale),
		location: content.location,
		// Known so a saved template that still says {notes} renders it as nothing instead of as written.
		notes: "",
	};
	// A guest's name can go into the subject, so keep it on one header line whatever they typed.
	const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
	const subject = oneLine(renderBookingTemplate(template?.subject || DEFAULT_CONFIRMATION_SUBJECT, values)) || oneLine(renderBookingTemplate(DEFAULT_CONFIRMATION_SUBJECT, values));
	return { subject, text: renderBookingTemplate(template?.body || DEFAULT_CONFIRMATION_BODY, values) };
}

/**
 * The calendar file attached to the confirmation. It is a plain PUBLISH event, not a meeting request: the booking is
 * already confirmed, the guest's answer would not reach the host's events, and Outlook cannot import an attached
 * REQUEST file.
 */
export function buildBookingCalendarFile(input: { title: string; description: string; location: string; startsAt: Date; endsAt: Date; uid: string }): ArrayBuffer {
	return createCalendarInvitation({ ...input, method: "PUBLISH", sequence: 0 });
}
