import type { ImportSystemSection } from "@/lib/import/destination-types";
import { findFolderMatch, getFolderAliases } from "@/lib/import/folder-aliases";

export type PlanItem = { folder: string; destination: ImportSystemSection | "custom" };
/** One old-server message as seen by a header fetch. */
export type OldMessage = { uid: string; size: number; messageId: string | null; subject: string | null };
export type MissingMessage = { messageId: string | null; subject: string | null; size: number };
export type FolderResult = {
	folder: string;
	destination: PlanItem["destination"];
	/** Messages on the old server in this folder. */
	old: number;
	/** Of those, how many are now in the Fmail mailbox. */
	found: number;
	missing: number;
	/** The first MAX_MISSING_LISTED of them. */
	missingList: MissingMessage[];
	/** The old server would not open this folder (a label parent such as Gmail's `[Gmail]`); not counted. */
	unreadable?: string;
};
export type Verdict = "pass" | "fail" | "pending";

export const MAX_MISSING_LISTED = 50;
const SECTION_ORDER: ImportSystemSection[] = ["inbox", "sent", "drafts", "spam", "trash", "archived"];
/** Gmail views that hold copies of mail living elsewhere; their copies dedupe, but the starred flag still transfers. */
const GMAIL_VIRTUAL = new Set(["[gmail]/important", "[gmail]/starred", "[google mail]/important", "[google mail]/starred"]);
const LABEL_PARENTS = new Set(["[gmail]", "[google mail]"]);

/**
 * Maps every old folder to a Fmail system folder or a same-named custom folder. Order matters: the importer dedupes by
 * Message-ID across the whole mailbox, so a message lands in the first folder it is read from and "All Mail" or
 * "Archive" (which hold copies of everything) goes last.
 */
export function planFolders(oldFolders: string[]): PlanItem[] {
	const names = oldFolders.filter((name) => !LABEL_PARENTS.has(name.toLowerCase()));
	const taken = new Set<string>();
	const plan: PlanItem[] = [];
	for (const section of SECTION_ORDER) {
		const match = findFolderMatch(names, getFolderAliases(section));
		if (match && !taken.has(match)) {
			taken.add(match);
			plan.push({ folder: match, destination: section });
		}
	}
	const custom = names.filter((name) => !taken.has(name));
	const system = plan.filter((item) => item.destination !== "archived");
	const archived = plan.filter((item) => item.destination === "archived");
	const others = custom.map((folder): PlanItem => ({ folder, destination: GMAIL_VIRTUAL.has(folder.toLowerCase()) ? "archived" : "custom" }));
	return [...system, ...others.filter((item) => item.destination === "custom"), ...archived, ...others.filter((item) => item.destination === "archived")];
}

/** Name of the Fmail folder a custom IMAP folder becomes (folder names are capped at 80 characters). */
export function customFolderName(folder: string): string {
	return folder.trim().slice(0, 80) || "Imported";
}

/** The `messages.provider_message_id` the importer stores: the Message-ID header, or a name made from folder, UID and size. */
export function importKey(folder: string, message: OldMessage): string {
	return message.messageId ?? `import:${folder}-${message.uid}.eml:${message.size}`;
}

export function compareFolder(folder: string, destination: PlanItem["destination"], oldMessages: OldMessage[], fmailKeys: ReadonlySet<string>): FolderResult {
	const missing = oldMessages.filter((message) => !fmailKeys.has(importKey(folder, message)));
	return {
		folder,
		destination,
		old: oldMessages.length,
		found: oldMessages.length - missing.length,
		missing: missing.length,
		missingList: missing.slice(0, MAX_MISSING_LISTED).map(({ messageId, subject, size }) => ({ messageId, subject, size })),
	};
}

/** Every folder of every mailbox must be verified and have nothing missing; one unverified row keeps the whole job pending. */
export function verdictOf(rows: { verified: boolean; folders: FolderResult[] }[]): Verdict {
	if (rows.length === 0 || rows.some((row) => !row.verified)) return "pending";
	return rows.every((row) => row.folders.every((folder) => folder.missing === 0)) ? "pass" : "fail";
}

export function rowTotals(folders: FolderResult[]): { old: number; found: number; missing: number } {
	return folders.reduce((sum, f) => ({ old: sum.old + f.old, found: sum.found + f.found, missing: sum.missing + f.missing }), { old: 0, found: 0, missing: 0 });
}

/** Customer-facing explanation (Bahasa Malaysia) for an import error, or the raw reason when it is not a known one. */
export function friendlyImportError(message: string): string {
	if (/login|auth|credential|invalid|password|not allowed|disabled|web login|application-specific/i.test(message)) {
		return "Kata laluan aplikasi salah / IMAP belum diaktifkan";
	}
	if (/host is not allowed|private imap/i.test(message)) return "Hos IMAP tidak dibenarkan";
	if (/closed unexpectedly|timed? ?out|did not send an ok greeting|connect/i.test(message)) return "Tidak dapat bersambung ke pelayan IMAP lama (hos/port/TLS salah atau pelayan menyekat)";
	return message;
}
