import type { ImportJobStatus } from "@/lib/import/jobs-types";
import type { FolderResult, PlanItem, Verdict } from "./compare";

export type PindahPhase = "draft" | "copy1" | "waiting" | "copy2" | "verify" | "completed";

export type PindahAction = "copy1" | "copy2" | "verify" | "complete" | "share" | "revoke" | "retry";

/** A folder of the old mailbox with the Fmail destination it is imported into. */
export type StoredPlanItem = PlanItem & { target: string };

export type VerifyResult = { folders: FolderResult[]; generatedAt: string };

export type PindahVerifyMessage = { kind: "pindah.verify"; rowId: string; step: number };

export type PindahCopyView = {
	status: ImportJobStatus;
	total: number;
	processed: number;
	imported: number;
	skipped: number;
	errorCount: number;
	errors: string[];
	currentSource: string | null;
};

export type PindahRowView = {
	id: string;
	oldAddress: string;
	host: string;
	port: number;
	secure: boolean;
	username: string;
	targetAddress: string;
	hasCredentials: boolean;
	/** Customer-readable (BM) reason the row cannot proceed, if any. */
	error: string | null;
	copy1: PindahCopyView | null;
	copy2: PindahCopyView | null;
	verifyState: "none" | "running" | "done" | "error";
	verifyError: string | null;
	verifiedAt: string | null;
	verify: VerifyResult | null;
};

export type PindahJobView = {
	id: string;
	name: string;
	domainId: string | null;
	domainHostname: string | null;
	phase: PindahPhase;
	copy1FinishedAt: string | null;
	copy2DueAt: string | null;
	copy2StartedAt: string | null;
	copy2FinishedAt: string | null;
	credsExpireAt: string;
	credsDeletedAt: string | null;
	completedAt: string | null;
	createdAt: string;
	reportToken: string | null;
	verdict: Verdict;
	rows: PindahRowView[];
	audit: { action: string; actor: string | null; at: string }[];
};

export type PindahJobListItem = Pick<PindahJobView, "id" | "name" | "domainHostname" | "phase" | "createdAt" | "completedAt"> & { rowCount: number };

/** What the public report page shows: never credentials, hosts or usernames. */
export type PindahReport = {
	name: string;
	domainHostname: string | null;
	generatedAt: string;
	copy2FinishedAt: string | null;
	verdict: Verdict;
	rows: { oldAddress: string; targetAddress: string; verified: boolean; folders: FolderResult[] }[];
};
