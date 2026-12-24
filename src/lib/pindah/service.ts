import { and, asc, desc, eq, gt, inArray, isNull, like, ne, or } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLogs, domains, folders, importJobs, mailboxes, messages, migrationJobs, migrationRows, users } from "@/db/schema";
import { DEFAULT_FOLDER_COLOR } from "@/lib/folders/colors";
import { newId } from "@/lib/ids";
import { parseRawMime } from "@/lib/email/parse";
import { fetchImapFolderHeaders, listImapFolders } from "@/lib/import/imap";
import { assertSafeImapHost } from "@/lib/import/imap-host";
import { isMissingImapFolderError } from "@/lib/import/imap-utils";
import type { ImapImportSource } from "@/lib/import/jobs-types";
import { createImapImportJob } from "@/lib/import/jobs";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { compareFolder, customFolderName, friendlyImportError, planFolders, verdictOf } from "./compare";
import type { OldMessage } from "./compare";
import { decryptSecret, encryptSecret } from "./crypto";
import type {
	PindahCopyView,
	PindahJobListItem,
	PindahJobView,
	PindahReport,
	PindahRowView,
	PindahVerifyMessage,
	StoredPlanItem,
	VerifyResult,
} from "./types";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Copy 2 runs this long after copy 1 finishes, to catch mail that arrived while the customer was cutting over. */
export const COPY2_DELAY_MS = DAY;
/** A job's credentials live at most this long from creation, and this long after copy 2 finishes. */
export const CREDS_MAX_LIFE_MS = 30 * DAY;
export const CREDS_AFTER_COPY2_MS = 14 * DAY;
/** Rows copied at once from one IMAP host, so one customer's server (or Google) is not hammered. */
export const PER_HOST_CAP = 2;
const VERIFY_STALE_MS = 30 * 60 * 1000;
const FMAIL_KEY_PAGE = 5000;
const SETTLED: readonly string[] = ["completed", "failed", "cancelled"];
const ACTIVE = ["queued", "running"] as const;

type Env = CloudflareEnv;
type JobRow = typeof migrationJobs.$inferSelect;
type RowRow = typeof migrationRows.$inferSelect;
type ImportRow = typeof importJobs.$inferSelect;

export class PindahError extends Error {
	constructor(message: string, readonly status: 400 | 404 | 409 | 500 = 400) {
		super(message);
	}
}

const parse = <T>(value: string | null, fallback: T): T => {
	if (!value) return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
};

const audit = (env: Env, actorUserId: string | null, jobId: string, action: string, metadata: Record<string, unknown> = {}) =>
	createAuditLog(env, { actorUserId, action: `pindah.${action}`, metadata: { jobId, ...metadata } }).catch((error) => console.error("Pindah audit failed", error));

// ---------------------------------------------------------------- jobs

export async function createJob(env: Env, actorId: string, input: { name: string; domainId: string }): Promise<string> {
	const id = newId("pjb");
	const now = new Date();
	await getDb(env).insert(migrationJobs).values({ id, name: input.name, domainId: input.domainId, createdByUserId: actorId, credsExpireAt: new Date(now.getTime() + CREDS_MAX_LIFE_MS) });
	await audit(env, actorId, id, "job.create", { name: input.name });
	return id;
}

export async function listJobs(env: Env): Promise<PindahJobListItem[]> {
	const db = getDb(env);
	const jobs = await db
		.select({ job: migrationJobs, hostname: domains.hostname })
		.from(migrationJobs)
		.leftJoin(domains, eq(domains.id, migrationJobs.domainId))
		.orderBy(desc(migrationJobs.createdAt))
		.limit(100);
	const rows = jobs.length ? await db.select({ jobId: migrationRows.jobId }).from(migrationRows).where(inArray(migrationRows.jobId, jobs.map((j) => j.job.id))) : [];
	return jobs.map(({ job, hostname }) => ({
		id: job.id,
		name: job.name,
		domainHostname: hostname,
		phase: job.phase,
		createdAt: job.createdAt.toISOString(),
		completedAt: job.completedAt?.toISOString() ?? null,
		rowCount: rows.filter((row) => row.jobId === job.id).length,
	}));
}

export async function getJob(env: Env, jobId: string): Promise<JobRow> {
	const [job] = await getDb(env).select().from(migrationJobs).where(eq(migrationJobs.id, jobId)).limit(1);
	if (!job) throw new PindahError("Job not found", 404);
	return job;
}

async function loadImports(env: Env, rows: RowRow[]): Promise<Map<string, ImportRow>> {
	const ids = rows.flatMap((row) => [row.copy1ImportId, row.copy2ImportId]).filter((id): id is string => !!id);
	const found: ImportRow[] = [];
	// Two ids per row; keep each query under D1's 100 bound parameters.
	for (let index = 0; index < ids.length; index += 50) {
		found.push(...(await getDb(env).select().from(importJobs).where(inArray(importJobs.id, ids.slice(index, index + 50)))));
	}
	return new Map(found.map((row) => [row.id, row]));
}

function copyView(importId: string | null, imports: Map<string, ImportRow>): PindahCopyView | null {
	if (!importId) return null;
	if (importId === CLAIMING) return { status: "queued", total: 0, processed: 0, imported: 0, skipped: 0, errorCount: 0, errors: [], currentSource: null };
	const row = imports.get(importId);
	if (!row) return { status: "completed", total: 0, processed: 0, imported: 0, skipped: 0, errorCount: 0, errors: [], currentSource: null };
	const spec = parse<{ sources?: { folder: string }[] }>(row.spec, {});
	const cursor = parse<{ source?: number }>(row.cursor, {});
	return {
		status: row.status,
		total: row.total,
		processed: row.processed,
		imported: row.imported,
		skipped: row.skipped,
		errorCount: row.errorCount,
		errors: [...(row.error ? [friendlyImportError(row.error)] : []), ...parse<string[]>(row.errors, [])],
		currentSource: row.status === "running" ? spec.sources?.[cursor.source ?? 0]?.folder ?? null : null,
	};
}

export async function getJobView(env: Env, jobId: string): Promise<PindahJobView> {
	const db = getDb(env);
	const job = await getJob(env, jobId);
	const [rows, domain, trail] = await Promise.all([
		db.select().from(migrationRows).where(eq(migrationRows.jobId, jobId)).orderBy(asc(migrationRows.createdAt)),
		job.domainId ? db.select({ hostname: domains.hostname }).from(domains).where(eq(domains.id, job.domainId)).limit(1) : Promise.resolve([]),
		db
			.select({ action: auditLogs.action, metadata: auditLogs.metadata, at: auditLogs.createdAt, actor: users.email })
			.from(auditLogs)
			.leftJoin(users, eq(users.id, auditLogs.actorUserId))
			.where(like(auditLogs.action, "pindah.%"))
			.orderBy(desc(auditLogs.createdAt))
			.limit(300),
	]);
	const imports = await loadImports(env, rows);
	const views: PindahRowView[] = rows.map((row) => ({
		id: row.id,
		oldAddress: row.oldAddress,
		host: row.host,
		port: row.port,
		secure: row.secure,
		username: row.username,
		targetAddress: row.targetAddress,
		hasCredentials: !!row.passwordEnc,
		error: row.error,
		// A row that failed before its import existed only holds the claim marker; there is nothing to show.
		copy1: row.error && row.copy1ImportId === CLAIMING ? null : copyView(row.copy1ImportId, imports),
		copy2: row.error && row.copy2ImportId === CLAIMING ? null : copyView(row.copy2ImportId, imports),
		verifyState: row.verifyState,
		verifyError: row.verifyError,
		verifiedAt: row.verifiedAt?.toISOString() ?? null,
		verify: parse<VerifyResult | null>(row.verifyResult, null),
	}));
	return {
		id: job.id,
		name: job.name,
		domainId: job.domainId,
		domainHostname: domain[0]?.hostname ?? null,
		phase: job.phase,
		copy1FinishedAt: job.copy1FinishedAt?.toISOString() ?? null,
		copy2DueAt: job.copy2DueAt?.toISOString() ?? null,
		copy2StartedAt: job.copy2StartedAt?.toISOString() ?? null,
		copy2FinishedAt: job.copy2FinishedAt?.toISOString() ?? null,
		credsExpireAt: job.credsExpireAt.toISOString(),
		credsDeletedAt: job.credsDeletedAt?.toISOString() ?? null,
		completedAt: job.completedAt?.toISOString() ?? null,
		createdAt: job.createdAt.toISOString(),
		reportToken: job.reportToken,
		verdict: jobVerdict(views),
		rows: views,
		audit: trail
			.filter((entry) => parse<{ jobId?: string }>(entry.metadata, {}).jobId === jobId)
			.slice(0, 30)
			.map((entry) => ({ action: entry.action.replace(/^pindah\./, ""), actor: entry.actor, at: entry.at.toISOString() })),
	};
}

const jobVerdict = (rows: Pick<PindahRowView, "verifyState" | "verify">[]) =>
	verdictOf(rows.map((row) => ({ verified: row.verifyState === "done" && !!row.verify, folders: row.verify?.folders ?? [] })));

export async function deleteJob(env: Env, actorId: string, jobId: string): Promise<void> {
	const job = await getJob(env, jobId);
	await cancelImports(env, await rowsOf(env, jobId));
	await getDb(env).delete(migrationJobs).where(eq(migrationJobs.id, job.id));
	await audit(env, actorId, jobId, "job.delete", { name: job.name });
}

// ---------------------------------------------------------------- rows

export type NewRowInput = { oldAddress: string; host: string; port: number; secure: boolean; username: string; password: string };

/** Validates one row and its host; throws PindahError with a reason an admin can act on. */
export function validateRowInput(input: NewRowInput): NewRowInput {
	const oldAddress = input.oldAddress.trim().toLowerCase();
	const host = input.host.trim().toLowerCase();
	const username = input.username.trim();
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(oldAddress)) throw new PindahError(`Alamat lama tidak sah: ${oldAddress || "(kosong)"}`);
	if (!host) throw new PindahError("Hos IMAP diperlukan");
	if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new PindahError("Port IMAP tidak sah");
	if (!username || !input.password) throw new PindahError("Nama pengguna dan kata laluan aplikasi diperlukan");
	if (input.password.length > 256) throw new PindahError("Kata laluan terlalu panjang");
	try {
		assertSafeImapHost(host);
	} catch (error) {
		throw new PindahError(error instanceof Error ? error.message : "Hos IMAP tidak dibenarkan");
	}
	return { ...input, oldAddress, host, username };
}

export async function addRow(
	env: Env,
	actor: { id: string },
	jobId: string,
	input: NewRowInput,
	target: { mailboxId: string; address: string },
): Promise<string> {
	const job = await getJob(env, jobId);
	if (job.phase !== "draft") throw new PindahError("Baris hanya boleh ditambah sebelum salinan 1 bermula", 409);
	if (!env.MIGRATION_KEY) throw new PindahError("MIGRATION_KEY belum ditetapkan pada Worker ini", 409);
	const row = validateRowInput(input);
	const id = newId("prw");
	await getDb(env).insert(migrationRows).values({
		id,
		jobId,
		oldAddress: row.oldAddress,
		host: row.host,
		port: row.port,
		secure: row.secure,
		username: row.username,
		passwordEnc: await encryptSecret(env.MIGRATION_KEY, row.password, id),
		targetMailboxId: target.mailboxId,
		targetAddress: target.address,
	});
	await audit(env, actor.id, jobId, "row.add", { oldAddress: row.oldAddress, target: target.address });
	return id;
}

export async function removeRow(env: Env, actorId: string, jobId: string, rowId: string): Promise<void> {
	const job = await getJob(env, jobId);
	if (job.phase !== "draft") throw new PindahError("Baris hanya boleh dibuang sebelum salinan 1 bermula", 409);
	await getDb(env).delete(migrationRows).where(and(eq(migrationRows.id, rowId), eq(migrationRows.jobId, jobId)));
	await audit(env, actorId, jobId, "row.remove", { rowId });
}

const rowsOf = (env: Env, jobId: string) => getDb(env).select().from(migrationRows).where(eq(migrationRows.jobId, jobId)).orderBy(asc(migrationRows.createdAt));

/** After a wrong password: store the corrected one and run the row's current copy again. */
export async function retryRow(env: Env, actorId: string, jobId: string, rowId: string, password?: string): Promise<void> {
	const job = await getJob(env, jobId);
	if (job.phase === "draft" || job.phase === "completed") throw new PindahError("Tiada salinan untuk diulang", 409);
	const [row] = await getDb(env).select().from(migrationRows).where(and(eq(migrationRows.id, rowId), eq(migrationRows.jobId, jobId))).limit(1);
	if (!row) throw new PindahError("Row not found", 404);
	if (!row.passwordEnc && !password) throw new PindahError("Kata laluan aplikasi diperlukan", 400);
	const copy2 = job.phase === "copy2" || job.phase === "verify";
	await getDb(env)
		.update(migrationRows)
		.set({
			error: null,
			verifyState: "none",
			verifyResult: null,
			verifyError: null,
			verifiedAt: null,
			...(password ? { passwordEnc: await encryptSecret(env.MIGRATION_KEY, password, row.id) } : {}),
			...(copy2 ? { copy2ImportId: null } : { copy1ImportId: null }),
		})
		.where(eq(migrationRows.id, row.id));
	await audit(env, actorId, jobId, "row.retry", { oldAddress: row.oldAddress });
	await advanceJob(env, jobId);
}

// ---------------------------------------------------------------- copy

async function ensureFolder(env: Env, mailboxId: string, userId: string, name: string): Promise<string> {
	const db = getDb(env);
	const [existing] = await db.select({ id: folders.id }).from(folders).where(and(eq(folders.mailboxId, mailboxId), eq(folders.name, name))).limit(1);
	if (existing) return existing.id;
	const id = newId("fld");
	await db.insert(folders).values({ id, userId, mailboxId, name, color: DEFAULT_FOLDER_COLOR });
	return id;
}

/** Lists the old folders, creates the custom ones in the target mailbox and starts the existing IMAP import over them. */
async function startRowCopy(env: Env, job: JobRow, row: RowRow, copyNo: 1 | 2): Promise<void> {
	const db = getDb(env);
	const fail = (error: string) => db.update(migrationRows).set({ error }).where(eq(migrationRows.id, row.id));
	if (!row.passwordEnc) return void (await fail("Kredensial telah dipadam"));
	if (!row.targetMailboxId) return void (await fail("Peti mel sasaran tidak wujud lagi"));
	const [mailbox] = await db.select({ userId: mailboxes.userId }).from(mailboxes).where(eq(mailboxes.id, row.targetMailboxId)).limit(1);
	if (!mailbox) return void (await fail("Peti mel sasaran tidak wujud lagi"));
	try {
		const password = await decryptSecret(env.MIGRATION_KEY, row.passwordEnc, row.id);
		const conn = { host: row.host, port: row.port, secure: row.secure, username: row.username, password };
		const plan = planFolders(await listImapFolders(conn));
		if (plan.length === 0) return void (await fail("Tiada folder ditemui di pelayan lama"));
		const stored: StoredPlanItem[] = [];
		for (const item of plan) {
			const target = item.destination === "custom" ? `folder:${await ensureFolder(env, row.targetMailboxId, mailbox.userId, customFolderName(item.folder))}` : `system:${item.destination}`;
			stored.push({ ...item, target });
		}
		const sources: ImapImportSource[] = stored.map((item) => ({ folder: item.folder, destination: item.target }));
		const started = await createImapImportJob(env, {
			userId: job.createdByUserId ?? mailbox.userId,
			mailboxId: row.targetMailboxId,
			password,
			spec: { host: row.host, port: row.port, secure: row.secure, username: row.username, limit: 100, importAll: true, sources, forMailboxOwner: true },
		});
		await db
			.update(migrationRows)
			.set({ plan: JSON.stringify(stored), error: null, ...(copyNo === 1 ? { copy1ImportId: started.id } : { copy2ImportId: started.id }) })
			.where(eq(migrationRows.id, row.id));
	} catch (error) {
		await fail(friendlyImportError(error instanceof Error ? error.message : "Salinan gagal dimulakan"));
	}
}

async function activeRowsByHost(env: Env): Promise<Map<string, number>> {
	const active = await getDb(env)
		.select({ host: migrationRows.host })
		.from(migrationRows)
		.innerJoin(importJobs, or(eq(importJobs.id, migrationRows.copy1ImportId), eq(importJobs.id, migrationRows.copy2ImportId)))
		.where(inArray(importJobs.status, [...ACTIVE]));
	const counts = new Map<string, number>();
	for (const { host } of active) counts.set(host, (counts.get(host) ?? 0) + 1);
	return counts;
}

const importIdOf = (row: RowRow, copyNo: 1 | 2) => (copyNo === 1 ? row.copy1ImportId : row.copy2ImportId);

/** Stands in for an import id while one caller is starting the row, so the cron and an admin click cannot both start it. */
const CLAIMING = "claiming";

const isSettled = (row: RowRow, copyNo: 1 | 2, imports: Map<string, ImportRow>): boolean => {
	if (row.error) return true;
	const id = importIdOf(row, copyNo);
	if (!id || id === CLAIMING) return false;
	return !imports.has(id) || SETTLED.includes(imports.get(id)!.status);
};

/** Starts rows that have no import for this copy yet, at most PER_HOST_CAP per host across all jobs. */
async function startPending(env: Env, job: JobRow, rows: RowRow[], copyNo: 1 | 2): Promise<void> {
	const counts = await activeRowsByHost(env);
	for (const row of rows) {
		if (row.error || importIdOf(row, copyNo)) continue;
		if ((counts.get(row.host) ?? 0) >= PER_HOST_CAP) continue;
		const column = copyNo === 1 ? migrationRows.copy1ImportId : migrationRows.copy2ImportId;
		// ponytail: a Worker killed between this claim and the import's creation leaves the row claiming; "retry" clears it.
		const claimed = await getDb(env)
			.update(migrationRows)
			.set(copyNo === 1 ? { copy1ImportId: CLAIMING } : { copy2ImportId: CLAIMING })
			.where(and(eq(migrationRows.id, row.id), isNull(column)))
			.returning({ id: migrationRows.id });
		if (!claimed.length) continue;
		counts.set(row.host, (counts.get(row.host) ?? 0) + 1);
		await startRowCopy(env, job, row, copyNo);
	}
}

async function enqueueVerify(env: Env, rows: RowRow[], now: Date): Promise<void> {
	const db = getDb(env);
	for (const row of rows) {
		await db.update(migrationRows).set({ verifyState: "running", verifyStartedAt: now, verifyResult: null, verifyError: null }).where(eq(migrationRows.id, row.id));
		await env.OUTBOUND_QUEUE.send({ kind: "pindah.verify", rowId: row.id, step: 0 } satisfies PindahVerifyMessage);
	}
}

/** Moves one job along: starts what is waiting, notices finished copies and the 24 h timer, expires credentials. */
export async function advanceJob(env: Env, jobId: string, now = new Date()): Promise<void> {
	const db = getDb(env);
	const job = await getJob(env, jobId);
	if (job.phase === "completed") return;
	if (!job.credsDeletedAt && now >= job.credsExpireAt) return void (await wipeCredentials(env, job, now, null));
	const set = (values: Partial<typeof migrationJobs.$inferInsert>) => db.update(migrationJobs).set({ ...values, updatedAt: now }).where(eq(migrationJobs.id, jobId));

	if (job.phase === "copy1" || job.phase === "waiting") {
		await startPending(env, job, await rowsOf(env, jobId), 1);
		const settled = await allSettled(env, jobId, 1);
		if (job.phase === "copy1" && settled) await set({ phase: "waiting", copy1FinishedAt: now, copy2DueAt: new Date(now.getTime() + COPY2_DELAY_MS) });
		else if (job.phase === "waiting" && settled && job.copy2DueAt && now >= job.copy2DueAt) await startCopy2(env, null, jobId, now);
	} else if (job.phase === "copy2") {
		await startPending(env, job, await rowsOf(env, jobId), 2);
		if (await allSettled(env, jobId, 2)) {
			await set({ phase: "verify", copy2FinishedAt: now, credsExpireAt: new Date(Math.min(job.credsExpireAt.getTime(), now.getTime() + CREDS_AFTER_COPY2_MS)) });
			await runVerifications(env, jobId, now, 2);
		}
	} else if (job.phase === "verify") {
		await startPending(env, job, await rowsOf(env, jobId), 2);
		await runVerifications(env, jobId, now, 2);
		for (const row of (await rowsOf(env, jobId)).filter((r) => r.verifyState === "running" && r.verifyStartedAt && now.getTime() - r.verifyStartedAt.getTime() > VERIFY_STALE_MS)) {
			await db.update(migrationRows).set({ verifyState: "error", verifyError: "Pengesahan tamat masa" }).where(eq(migrationRows.id, row.id));
		}
	}
}

async function allSettled(env: Env, jobId: string, copyNo: 1 | 2): Promise<boolean> {
	const rows = await rowsOf(env, jobId);
	const imports = await loadImports(env, rows);
	return rows.every((row) => isSettled(row, copyNo, imports));
}

/** Queues verification for rows still unverified whose copy has settled; rows that never started are marked failed. */
async function runVerifications(env: Env, jobId: string, now: Date, copyNo: 1 | 2): Promise<void> {
	const rows = await rowsOf(env, jobId);
	const imports = await loadImports(env, rows);
	const db = getDb(env);
	const ready: RowRow[] = [];
	for (const row of rows.filter((r) => r.verifyState === "none")) {
		if (row.error) await db.update(migrationRows).set({ verifyState: "error", verifyError: row.error }).where(eq(migrationRows.id, row.id));
		else if (importIdOf(row, copyNo) && isSettled(row, copyNo, imports)) ready.push(row);
	}
	await enqueueVerify(env, ready, now);
}

export async function startCopy1(env: Env, actorId: string, jobId: string): Promise<void> {
	const job = await getJob(env, jobId);
	if (job.phase !== "draft") throw new PindahError("Salinan 1 sudah bermula", 409);
	if ((await rowsOf(env, jobId)).length === 0) throw new PindahError("Tambah sekurang-kurangnya satu peti mel dahulu", 400);
	await getDb(env).update(migrationJobs).set({ phase: "copy1", updatedAt: new Date() }).where(eq(migrationJobs.id, jobId));
	await audit(env, actorId, jobId, "copy1.start");
	await advanceJob(env, jobId);
}

/** Starts copy 2: by the admin, or by the cron once copy2DueAt has passed (actorId null). */
export async function startCopy2(env: Env, actorId: string | null, jobId: string, now = new Date()): Promise<void> {
	const job = await getJob(env, jobId);
	if (job.phase !== "waiting") throw new PindahError(job.phase === "copy1" ? "Tunggu salinan 1 siap dahulu" : "Salinan 2 tidak boleh dimulakan sekarang", 409);
	// A retried row may still be on copy 1; two imports into one mailbox at once could race the duplicate check.
	if (!(await allSettled(env, jobId, 1))) throw new PindahError("Salinan 1 masih berjalan", 409);
	const claimed = await getDb(env)
		.update(migrationJobs)
		.set({ phase: "copy2", copy2StartedAt: now, updatedAt: now })
		.where(and(eq(migrationJobs.id, jobId), eq(migrationJobs.phase, "waiting")))
		.returning({ id: migrationJobs.id });
	if (!claimed.length) return;
	await audit(env, actorId, jobId, actorId ? "copy2.start" : "copy2.auto");
	await advanceJob(env, jobId, now);
}

export async function startVerify(env: Env, actorId: string, jobId: string): Promise<void> {
	const job = await getJob(env, jobId);
	if (job.phase !== "waiting" && job.phase !== "verify") throw new PindahError("Pengesahan boleh dijalankan selepas salinan 1 siap", 409);
	if (job.credsDeletedAt) throw new PindahError("Kredensial telah dipadam; pengesahan semula tidak lagi boleh dibuat", 409);
	const copyNo = job.phase === "verify" ? 2 : 1;
	if (!(await allSettled(env, jobId, copyNo))) throw new PindahError("Salinan masih berjalan", 409);
	await getDb(env).update(migrationRows).set({ verifyState: "none", verifyResult: null, verifyError: null, verifiedAt: null }).where(eq(migrationRows.jobId, jobId));
	await runVerifications(env, jobId, new Date(), copyNo);
	await audit(env, actorId, jobId, "verify.start");
}

// ---------------------------------------------------------------- verify

async function loadFmailKeys(env: Env, mailboxId: string): Promise<Set<string>> {
	const db = getDb(env);
	const keys = new Set<string>();
	let after = "";
	while (true) {
		const page = await db
			.select({ id: messages.id, key: messages.providerMessageId })
			.from(messages)
			.where(and(eq(messages.mailboxId, mailboxId), gt(messages.id, after)))
			.orderBy(asc(messages.id))
			.limit(FMAIL_KEY_PAGE);
		for (const { key } of page) if (key) keys.add(key);
		if (page.length < FMAIL_KEY_PAGE) return keys;
		after = page[page.length - 1].id;
	}
}

async function parseHeaders(headers: { uid: string; size: number; header: ArrayBuffer | null }[]): Promise<OldMessage[]> {
	const out: OldMessage[] = [];
	for (const { uid, size, header } of headers) {
		// A header block is not a full message; parseRawMime still yields the Message-ID exactly as the importer keyed it.
		const parsed = header ? await parseRawMime(header).catch(() => null) : null;
		out.push({ uid, size, messageId: parsed?.messageId ?? null, subject: parsed?.subject ?? null });
	}
	return out;
}

/** One folder of one row per queue message, so a large mailbox is walked in bounded steps. */
export async function processVerify(env: Env, message: PindahVerifyMessage): Promise<void> {
	const db = getDb(env);
	const [row] = await db.select().from(migrationRows).where(eq(migrationRows.id, message.rowId)).limit(1);
	if (!row || row.verifyState !== "running") return;
	const fail = (reason: string) => db.update(migrationRows).set({ verifyState: "error", verifyError: reason }).where(eq(migrationRows.id, row.id));
	try {
		const plan = parse<StoredPlanItem[]>(row.plan, []);
		if (!row.passwordEnc || !row.targetMailboxId || plan.length === 0) return void (await fail("Kredensial atau pelan folder tidak lagi ada"));
		const password = await decryptSecret(env.MIGRATION_KEY, row.passwordEnc, row.id);
		const item = plan[message.step];
		const partial = parse<VerifyResult>(row.verifyResult, { folders: [], generatedAt: "" });
		const result: VerifyResult = { folders: partial.folders.slice(0, message.step), generatedAt: new Date().toISOString() };
		const keys = await loadFmailKeys(env, row.targetMailboxId);
		try {
			const old = await parseHeaders(await fetchImapFolderHeaders({ host: row.host, port: row.port, secure: row.secure, username: row.username, password, folder: item.folder }));
			result.folders.push(compareFolder(item.folder, item.destination, old, keys));
		} catch (error) {
			const reason = error instanceof Error ? error.message : "";
			if (!isMissingImapFolderError(reason)) throw error;
			result.folders.push({ folder: item.folder, destination: item.destination, old: 0, found: 0, missing: 0, missingList: [], unreadable: reason });
		}
		const last = message.step + 1 >= plan.length;
		await db
			.update(migrationRows)
			.set({ verifyResult: JSON.stringify(result), verifyStartedAt: new Date(), ...(last ? { verifyState: "done" as const, verifiedAt: new Date() } : {}) })
			.where(eq(migrationRows.id, row.id));
		if (!last) await env.OUTBOUND_QUEUE.send({ kind: "pindah.verify", rowId: row.id, step: message.step + 1 } satisfies PindahVerifyMessage);
	} catch (error) {
		await fail(friendlyImportError(error instanceof Error ? error.message : "Pengesahan gagal"));
	}
}

// ---------------------------------------------------------------- finish, credentials, report

async function cancelImports(env: Env, rows: RowRow[]): Promise<void> {
	const ids = rows.flatMap((row) => [row.copy1ImportId, row.copy2ImportId]).filter((id): id is string => !!id);
	const now = new Date();
	for (let index = 0; index < ids.length; index += 50) {
		await getDb(env)
			.update(importJobs)
			.set({ status: "cancelled", finishedAt: now, updatedAt: now })
			.where(and(inArray(importJobs.id, ids.slice(index, index + 50)), inArray(importJobs.status, [...ACTIVE])));
	}
}

/** Deletes every stored credential of a job and closes it. In-flight imports are cancelled, since they could not continue. */
export async function wipeCredentials(env: Env, job: JobRow, now: Date, actorId: string | null): Promise<void> {
	const db = getDb(env);
	await cancelImports(env, await rowsOf(env, job.id));
	await db.update(migrationRows).set({ passwordEnc: null }).where(eq(migrationRows.jobId, job.id));
	await db.update(migrationJobs).set({ phase: "completed", completedAt: now, credsDeletedAt: now, updatedAt: now }).where(eq(migrationJobs.id, job.id));
	await audit(env, actorId, job.id, actorId ? "complete" : "creds.expired");
}

export async function completeJob(env: Env, actorId: string, jobId: string): Promise<void> {
	const job = await getJob(env, jobId);
	if (job.phase === "completed") throw new PindahError("Kerja ini sudah selesai", 409);
	await wipeCredentials(env, job, new Date(), actorId);
}

const newToken = () => {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function shareReport(env: Env, actorId: string, jobId: string): Promise<string> {
	const job = await getJob(env, jobId);
	if (job.reportToken) return job.reportToken;
	const token = newToken();
	await getDb(env).update(migrationJobs).set({ reportToken: token, updatedAt: new Date() }).where(eq(migrationJobs.id, jobId));
	await audit(env, actorId, jobId, "report.share");
	return token;
}

export async function revokeReport(env: Env, actorId: string, jobId: string): Promise<void> {
	await getJob(env, jobId);
	await getDb(env).update(migrationJobs).set({ reportToken: null, updatedAt: new Date() }).where(eq(migrationJobs.id, jobId));
	await audit(env, actorId, jobId, "report.revoke");
}

/** The public report for a share token; null for an unknown or revoked token. */
export async function getReportByToken(env: Env, token: string): Promise<PindahReport | null> {
	if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return null;
	const [found] = await getDb(env).select({ id: migrationJobs.id }).from(migrationJobs).where(eq(migrationJobs.reportToken, token)).limit(1);
	if (!found) return null;
	const view = await getJobView(env, found.id);
	return {
		name: view.name,
		domainHostname: view.domainHostname,
		generatedAt: new Date().toISOString(),
		copy2FinishedAt: view.copy2FinishedAt,
		verdict: view.verdict,
		rows: view.rows.map((row) => ({ oldAddress: row.oldAddress, targetAddress: row.targetAddress, verified: row.verifyState === "done", folders: row.verify?.folders ?? [] })),
	};
}

/** Cron entry: advances every unfinished job. Never throws for one job so the rest still move. */
export async function runPindahTick(env: Env, now = new Date()): Promise<void> {
	const db = getDb(env);
	const open = await db.select({ id: migrationJobs.id }).from(migrationJobs).where(ne(migrationJobs.phase, "completed"));
	for (const { id } of open) await advanceJob(env, id, now).catch((error) => console.error("Pindah tick failed", id, error));
}

