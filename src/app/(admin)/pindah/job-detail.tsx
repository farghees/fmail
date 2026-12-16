"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { confirmDestructive } from "@/components/ui/confirm-dialog";
import { useLanguage } from "@/components/language-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { PindahCopyView, PindahJobView, PindahRowView } from "@/lib/pindah/types";
import { addRows, deleteJob, fetchJob, parseCsv, PRESETS, removeRow, reportUrl, runAction } from "./utils";
import type { NewRow, PresetKey, RowResult } from "./utils";

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");

export function PindahJobDetail({ id, onBack }: { id: string; onBack: () => void }) {
	const { t } = useLanguage();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: ["pindah", id],
		queryFn: () => fetchJob(id),
		refetchInterval: (q) => (q.state.data?.job.phase === "draft" || q.state.data?.job.phase === "completed" ? false : 4000),
	});
	const refresh = () => queryClient.invalidateQueries({ queryKey: ["pindah", id] });
	const act = useMutation({ mutationFn: (body: { action: string; rowId?: string; password?: string }) => runAction(id, body), onSuccess: refresh });
	const del = useMutation({ mutationFn: () => deleteJob(id), onSuccess: onBack });
	const [copied, setCopied] = useState(false);
	const job = query.data?.job;
	if (!job) return <div className="space-y-4"><Button variant="outline" onClick={onBack}>{t("pindah.back")}</Button>{query.error ? <p role="alert" className="text-sm text-red-700">{query.error.message}</p> : <SkeletonRows />}</div>;
	const error = act.error ?? del.error;
	const verifying = job.rows.some((row) => row.verifyState === "running");

	return (
		<div className="space-y-5">
			<Button variant="outline" size="sm" onClick={onBack}>← {t("pindah.back")}</Button>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<h2 className="break-words text-2xl font-medium text-neutral-900 md:text-3xl">{job.name}</h2>
					<p className="text-sm text-neutral-500">{job.domainHostname}</p>
				</div>
				<Badge variant={job.phase === "completed" ? "success" : "secondary"}>{t(`pindah.phase.${job.phase}`)}</Badge>
			</div>
			{error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error.message}</p>}
			<Timeline job={job} />
			<div className="flex flex-wrap gap-2">
				{job.phase === "draft" && <Button disabled={act.isPending || job.rows.length === 0} onClick={() => act.mutate({ action: "copy1" })}>{t("pindah.runCopy1")}</Button>}
				{job.phase === "waiting" && <Button disabled={act.isPending} onClick={() => act.mutate({ action: "copy2" })}>{t("pindah.runCopy2")}</Button>}
				{(job.phase === "waiting" || job.phase === "verify") && !job.credsDeletedAt && <Button variant="outline" disabled={act.isPending || verifying} onClick={() => act.mutate({ action: "verify" })}>{job.rows.some((row) => row.verify) ? t("pindah.reverify") : t("pindah.verify")}</Button>}
				{job.phase !== "completed" && job.phase !== "draft" && <Button variant="outline" disabled={act.isPending} onClick={async () => { if (await confirmDestructive(t("pindah.completeConfirm"))) act.mutate({ action: "complete" }); }}>{t("pindah.complete")}</Button>}
				<Button variant="outline" disabled={del.isPending} onClick={async () => { if (await confirmDestructive(t("pindah.deleteConfirm"))) del.mutate(); }}>{t("pindah.deleteJob")}</Button>
			</div>
			{job.phase === "draft" && <AddRows id={id} mailboxes={query.data?.mailboxes ?? []} domain={job.domainHostname} onAdded={refresh} />}
			<div className="space-y-3">
				{job.rows.map((row) => <RowCard key={row.id} job={job} row={row} onRetry={(password) => act.mutate({ action: "retry", rowId: row.id, password })} onRemove={async () => { await removeRow(id, row.id); void refresh(); }} />)}
			</div>
			{job.phase !== "draft" && (
				<Card className="rounded-3xl border-0 bg-white p-6">
					<CardHeader className="py-0"><CardTitle>{t("pindah.report")}</CardTitle></CardHeader>
					<CardContent className="space-y-3 pt-4">
						<Verdict job={job} />
						{job.reportToken ? (
							<div className="space-y-2">
								<Input readOnly value={reportUrl(job.reportToken)} onFocus={(event) => event.currentTarget.select()} aria-label={t("pindah.report")} />
								<div className="flex flex-wrap gap-2">
									<Button size="sm" variant="outline" onClick={async () => { await navigator.clipboard.writeText(reportUrl(job.reportToken!)); setCopied(true); }}>{copied ? t("pindah.linkCopied") : t("pindah.copyLink")}</Button>
									<Button size="sm" variant="outline" asChild><a href={reportUrl(job.reportToken)} target="_blank" rel="noreferrer">{t("pindah.openLink")}</a></Button>
									<Button size="sm" variant="outline" disabled={act.isPending} onClick={() => { setCopied(false); act.mutate({ action: "revoke" }); }}>{t("pindah.revoke")}</Button>
								</div>
							</div>
						) : <div><Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ action: "share" })}>{t("pindah.shareLink")}</Button></div>}
					</CardContent>
				</Card>
			)}
			{job.audit.length > 0 && (
				<div>
					<h2 className="mb-2 text-sm font-medium text-neutral-700">{t("pindah.audit")}</h2>
					<ul className="space-y-1 text-xs text-neutral-500">{job.audit.map((entry, index) => <li key={index}>{fmt(entry.at)} · {entry.action} · {entry.actor ?? "system"}</li>)}</ul>
				</div>
			)}
		</div>
	);
}

function Timeline({ job }: { job: PindahJobView }) {
	const { t } = useLanguage();
	return (
		<ul className="space-y-1 text-sm text-neutral-600">
			{job.phase === "waiting" && <li>{t("pindah.copy2Due", { date: fmt(job.copy2DueAt) })}</li>}
			{job.credsDeletedAt ? <li>{t("pindah.credsDeleted", { date: fmt(job.credsDeletedAt) })}</li> : job.phase !== "completed" && <li>{t("pindah.credsExpire", { date: fmt(job.credsExpireAt) })}</li>}
		</ul>
	);
}

function Verdict({ job }: { job: PindahJobView }) {
	const { t } = useLanguage();
	const tone = { pass: "border-emerald-300 bg-emerald-50 text-emerald-900", fail: "border-red-300 bg-red-50 text-red-900", pending: "border-amber-300 bg-amber-50 text-amber-900" }[job.verdict];
	return <div className={`rounded-2xl border px-4 py-3 text-lg font-semibold ${tone}`}>{t(`pindah.verdict.${job.verdict}`)}</div>;
}

function CopyLine({ label, copy }: { label: string; copy: PindahCopyView | null }) {
	const { t } = useLanguage();
	if (!copy) return null;
	const percent = copy.total ? Math.min(100, Math.round((copy.processed / copy.total) * 100)) : copy.status === "completed" ? 100 : 0;
	return (
		<div className="space-y-1">
			<div className="flex flex-wrap items-center gap-2 text-xs text-neutral-600">
				<span className="font-medium">{label}</span>
				<Badge variant={copy.status === "completed" ? "success" : "secondary"}>{t(`pindah.status.${copy.status}`)}</Badge>
				<span>{t("pindah.progress", { done: copy.processed, total: copy.total })}</span>
				<span>{t("pindah.imported", { imported: copy.imported, skipped: copy.skipped })}</span>
				{copy.currentSource && <span className="truncate">{copy.currentSource}</span>}
			</div>
			<div className="h-1.5 overflow-hidden rounded-full bg-neutral-100"><div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${percent}%` }} /></div>
			{copy.errors.slice(0, 3).map((message, index) => <p key={index} className="break-words text-xs text-red-700">{message}</p>)}
		</div>
	);
}

function RowCard({ job, row, onRetry, onRemove }: { job: PindahJobView; row: PindahRowView; onRetry: (password: string) => void; onRemove: () => void }) {
	const { t } = useLanguage();
	const failed = !!row.error || row.copy1?.status === "failed" || row.copy2?.status === "failed";
	return (
		<Card className="rounded-2xl border-0 bg-white p-4">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<p className="min-w-0 break-all text-sm font-medium text-neutral-900">{row.oldAddress} <span className="text-neutral-400">→</span> {row.targetAddress}</p>
				{job.phase === "draft" && <Button size="sm" variant="outline" onClick={onRemove}>{t("pindah.remove")}</Button>}
				{failed && job.phase !== "draft" && job.phase !== "completed" && <Button size="sm" variant="outline" onClick={() => { const password = window.prompt(t("pindah.retryPrompt", { address: row.oldAddress })); if (password) onRetry(password); }}>{t("pindah.retry")}</Button>}
			</div>
			<div className="mt-2 space-y-2">
				{row.error && <p role="alert" className="text-sm font-medium text-red-700">{row.error}</p>}
				{!row.error && job.phase === "copy1" && !row.copy1 && <p className="text-xs text-neutral-500">{t("pindah.waitingHost")}</p>}
				<CopyLine label={t("pindah.copy1")} copy={row.copy1} />
				<CopyLine label={t("pindah.copy2")} copy={row.copy2} />
				{row.verifyState === "running" && <p className="text-xs text-neutral-500">{t("pindah.verifying")}</p>}
				{row.verifyState === "error" && <p className="text-sm text-red-700">{t("pindah.verifyError", { error: row.verifyError ?? "" })}</p>}
				{row.verify && row.verifyState === "done" && <VerifyTable row={row} />}
			</div>
		</Card>
	);
}

function VerifyTable({ row }: { row: PindahRowView }) {
	const { t } = useLanguage();
	return (
		<div className="overflow-x-auto">
			<table className="w-full text-left text-xs">
				<thead className="text-neutral-500"><tr><th className="py-1 pr-2 font-medium">{t("pindah.folder")}</th><th className="px-2 text-right font-medium">{t("pindah.oldCount")}</th><th className="px-2 text-right font-medium">{t("pindah.fmailCount")}</th><th className="pl-2 font-medium" /></tr></thead>
				<tbody>
					{row.verify!.folders.map((folder) => (
						<tr key={folder.folder} className={folder.missing ? "bg-red-50" : ""}>
							<td className="py-1 pr-2 align-top">{folder.folder}{folder.unreadable && <span className="block text-neutral-500">{t("pindah.unreadable")}</span>}
								{folder.missing > 0 && <details><summary className="cursor-pointer">{t("pindah.missingList")}</summary><ul className="list-disc pl-4">{folder.missingList.map((m, index) => <li key={index} className="break-all">{m.subject || "—"} <span className="text-neutral-500">{m.messageId ?? ""}</span></li>)}</ul></details>}
							</td>
							<td className="px-2 text-right align-top">{folder.unreadable ? "—" : folder.old}</td>
							<td className="px-2 text-right align-top">{folder.unreadable ? "—" : folder.found}</td>
							<td className="whitespace-nowrap pl-2 align-top">{folder.unreadable ? "" : folder.missing ? t("pindah.missing", { count: folder.missing }) : t("pindah.equal")}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function AddRows({ id, mailboxes, domain, onAdded }: { id: string; mailboxes: string[]; domain: string | null; onAdded: () => void }) {
	const { t } = useLanguage();
	const [preset, setPreset] = useState<PresetKey>("google");
	const [host, setHost] = useState<string>(PRESETS.google.host);
	const [port, setPort] = useState<number>(993);
	const [secure, setSecure] = useState(true);
	const [row, setRow] = useState({ oldAddress: "", username: "", password: "", target: "" });
	const [csv, setCsv] = useState("");
	const [results, setResults] = useState<RowResult[]>([]);
	const [error, setError] = useState<string | null>(null);
	const submit = useMutation({
		mutationFn: (rows: NewRow[]) => addRows(id, rows),
		onSuccess: ({ results: done }) => { setResults(done); setError(null); onAdded(); if (done.every((r) => r.ok)) { setRow({ oldAddress: "", username: "", password: "", target: "" }); setCsv(""); } },
		onError: (e) => setError(e.message),
	});
	const connection = { host, port, secure };
	return (
		<Card className="rounded-3xl border-0 bg-white p-6">
			<CardHeader className="py-0"><CardTitle>{t("pindah.addMailbox")}</CardTitle></CardHeader>
			<CardContent className="space-y-4 pt-4">
				<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
					<div className="col-span-2 space-y-1.5 sm:col-span-1"><Label htmlFor="pd-preset">{t("pindah.preset")}</Label>
						<select id="pd-preset" className="h-10 w-full rounded-md border border-neutral-200 bg-white px-3 text-sm" value={preset} onChange={(event) => { const next = event.target.value as PresetKey; setPreset(next); setHost(PRESETS[next].host); setPort(PRESETS[next].port); setSecure(PRESETS[next].secure); }}>
							<option value="google">{t("pindah.preset.google")}</option><option value="microsoft">{t("pindah.preset.microsoft")}</option><option value="other">{t("pindah.preset.other")}</option>
						</select></div>
					<div className="col-span-2 space-y-1.5 sm:col-span-1"><Label htmlFor="pd-host">{t("pindah.host")}</Label><Input id="pd-host" value={host} onChange={(event) => setHost(event.target.value)} placeholder="mail.example.com" /></div>
					<div className="space-y-1.5"><Label htmlFor="pd-port">{t("pindah.port")}</Label><Input id="pd-port" type="number" min={1} max={65535} value={port} onChange={(event) => setPort(Number(event.target.value))} /></div>
					<label className="flex items-center gap-2 pt-6 text-sm"><input type="checkbox" checked={secure} onChange={(event) => setSecure(event.target.checked)} />{t("pindah.tls")}</label>
				</div>
				<form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); submit.mutate([{ ...row, ...connection, username: row.username || undefined }]); }}>
					<div className="space-y-1.5"><Label htmlFor="pd-old">{t("pindah.oldAddress")}</Label><Input id="pd-old" type="email" required value={row.oldAddress} onChange={(event) => setRow({ ...row, oldAddress: event.target.value, target: row.target || event.target.value.split("@")[0] })} /></div>
					<div className="space-y-1.5"><Label htmlFor="pd-user">{t("pindah.username")}</Label><Input id="pd-user" value={row.username} onChange={(event) => setRow({ ...row, username: event.target.value })} autoComplete="off" /></div>
					<div className="space-y-1.5"><Label htmlFor="pd-pass">{t("pindah.appPassword")}</Label><Input id="pd-pass" type="password" required value={row.password} onChange={(event) => setRow({ ...row, password: event.target.value })} autoComplete="new-password" /></div>
					<div className="space-y-1.5"><Label htmlFor="pd-target">{t("pindah.target")}</Label><Input id="pd-target" required list="pd-targets" value={row.target} onChange={(event) => setRow({ ...row, target: event.target.value })} placeholder={domain ? `…@${domain}` : ""} />
						<datalist id="pd-targets">{mailboxes.map((name) => <option key={name} value={name} />)}</datalist></div>
					<p className="text-xs text-neutral-500 sm:col-span-2">{t("pindah.target.newNote")}</p>
					<div className="sm:col-span-2"><Button type="submit" disabled={submit.isPending}>{t("pindah.add")}</Button></div>
				</form>
				<div className="space-y-2 border-t border-neutral-100 pt-4">
					<Label htmlFor="pd-csv">{t("pindah.csv")}</Label>
					<Textarea id="pd-csv" rows={4} value={csv} onChange={(event) => setCsv(event.target.value)} placeholder="old_email,app_password,target_local_part" autoComplete="off" spellCheck={false} />
					<p className="text-xs text-neutral-500">{t("pindah.csvHelp")}</p>
					<Button variant="outline" disabled={submit.isPending || !csv.trim()} onClick={() => submit.mutate(parseCsv(csv).map((line) => ({ ...line, ...connection })))}>{t("pindah.csvAdd")}</Button>
				</div>
				{error && <p role="alert" className="text-sm text-red-700">{error}</p>}
				{results.map((result, index) => (
					<p key={index} className={`break-words text-sm ${result.ok ? "text-emerald-700" : "text-red-700"}`}>
						{result.ok ? "✓" : "✗"} {result.oldAddress}{result.error ? ` — ${result.error}` : ""}
						{result.createdPassword && <span className="block rounded bg-amber-50 p-2 text-amber-900">{t("pindah.createdPassword", { address: result.target ?? "", password: result.createdPassword })}</span>}
					</p>
				))}
			</CardContent>
		</Card>
	);
}
