const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const PLAIN_ADDRESS = new RegExp(`^[A-Za-z0-9_%+'-]+(?:\\.[A-Za-z0-9_%+'-]+)*@(?:${LABEL}\\.)+${LABEL}$`);

/**
 * Exactly one bare ASCII address and nothing else. The booking form is public and the booker picks who gets mail from
 * the host's address, so a list, a display name, quotes, brackets, whitespace or an invisible character (anything the
 * provider could read as more recipients or as text before the address) is refused. Addresses with non-ASCII
 * characters are refused too: write the domain as punycode.
 */
export function isPlainEmailAddress(value: string): boolean {
	const at = value.indexOf("@");
	return value.length <= 254 && at > 0 && at <= 64 && PLAIN_ADDRESS.test(value);
}

/** The extra guests of a booking, each held to the same rule as the booker's own address; null when any is not plain. */
export function parseBookingGuestEmails(value: unknown, bookerEmail: string): string[] | null {
	if (value === undefined || value === "") return [];
	if (typeof value !== "string" || value.length > 2000) return null;
	const emails = value.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean);
	if (emails.length > 20 || !emails.every(isPlainEmailAddress)) return null;
	return [...new Set(emails.filter((email) => email !== bookerEmail))];
}
