import type { FolderResult } from "./compare";
import { rowTotals } from "./compare";
import type { PindahReport } from "./types";

export type ReportLang = "ms" | "en";
export const reportLang = (value: string | null): ReportLang => (value === "en" ? "en" : "ms");

const text = {
	ms: {
		title: "Laporan Pindah Emel", company: "Syarikat", domain: "Domain", date: "Tarikh laporan", copy2: "Salinan kedua siap",
		pass: "Tiada Emel Hilang ✅", fail: "Ada emel yang belum sampai ❌", pending: "Pengesahan belum selesai",
		passNote: "Setiap emel di pelayan lama telah disahkan ada di Groupware.", failNote: "Sebahagian emel belum ditemui di Groupware. Kami akan membetulkannya.", pendingNote: "Laporan ini akan lengkap selepas semua peti mel disahkan.",
		folder: "Folder", old: "Pelayan lama", now: "Dalam Groupware", status: "Status", ok: "✅<span class=\"w\"> Sama</span>", missing: (n: number) => `❌ <span class=\"w\">Hilang </span>${n}`,
		unreadable: "Folder ini tidak boleh dibuka di pelayan lama (bukan folder emel sebenar); tidak dikira.", notVerified: "Peti mel ini belum disahkan.",
		missingList: "Senarai emel hilang", more: (n: number) => `…dan ${n} lagi`, noSubject: "(tiada subjek)", totals: "Jumlah", mailbox: "Peti mel",
		promiseTitle: "Jaminan G1 — Tiada Emel Hilang",
		promise: "Setiap emel lama anda ada di Groupware selepas salinan kedua. Jika ada yang tiada, kami betulkan dalam 5 hari bekerja, atau pulangkan 3 bulan yuran pertama.",
		print: "Cetak", lang: "English", notFound: "Pautan laporan ini tidak sah atau telah dibatalkan.",
	},
	en: {
		title: "Email Migration Report", company: "Company", domain: "Domain", date: "Report date", copy2: "Second copy finished",
		pass: "No Email Lost ✅", fail: "Some emails have not arrived ❌", pending: "Verification not finished",
		passNote: "Every email on the old server was verified to be in Groupware.", failNote: "Some emails were not found in Groupware yet. We will fix this.", pendingNote: "This report is complete once every mailbox has been verified.",
		folder: "Folder", old: "Old server", now: "In Groupware", status: "Status", ok: "✅<span class=\"w\"> Equal</span>", missing: (n: number) => `❌ <span class=\"w\">Missing </span>${n}`,
		unreadable: "This folder cannot be opened on the old server (not a real mail folder); not counted.", notVerified: "This mailbox has not been verified yet.",
		missingList: "Missing emails", more: (n: number) => `…and ${n} more`, noSubject: "(no subject)", totals: "Total", mailbox: "Mailbox",
		promiseTitle: "G1 guarantee — No Email Lost",
		promise: "Every one of your old emails is in Groupware after the second copy. If any is missing, we fix it within 5 business days, or refund your first 3 months' fees.",
		print: "Print", lang: "Bahasa Melayu", notFound: "This report link is invalid or has been revoked.",
	},
};

export function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

const fmtDate = (iso: string | null, lang: ReportLang) =>
	iso ? new Intl.DateTimeFormat(lang === "ms" ? "ms-MY" : "en-GB", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Kuala_Lumpur" }).format(new Date(iso)) : "—";

function folderRow(folder: FolderResult, t: (typeof text)[ReportLang]): string {
	const status = folder.unreadable ? "—" : folder.missing === 0 ? t.ok : t.missing(folder.missing);
	const listed = folder.missingList
		.map((m) => `<li>${escapeHtml(m.subject || t.noSubject)} <span class="id">${escapeHtml(m.messageId ?? "")}</span></li>`)
		.join("");
	const extra = folder.missing - folder.missingList.length;
	const details = folder.missing
		? `<details><summary>${t.missingList}</summary><ul>${listed}${extra > 0 ? `<li>${t.more(extra)}</li>` : ""}</ul></details>`
		: "";
	const note = folder.unreadable ? `<div class="note">${t.unreadable}</div>` : "";
	return `<tr class="${folder.missing ? "bad" : ""}"><td>${escapeHtml(folder.folder)}${note}${details}</td><td class="n">${folder.unreadable ? "—" : folder.old}</td><td class="n">${folder.unreadable ? "—" : folder.found}</td><td>${status}</td></tr>`;
}

/** Self-contained printable HTML; every dynamic value is escaped and no credential or host is ever part of the data. */
export function renderReportHtml(report: PindahReport, lang: ReportLang, nonce: string, token: string): string {
	const t = text[lang];
	const other = lang === "ms" ? "en" : "ms";
	const verdict = { pass: [t.pass, t.passNote], fail: [t.fail, t.failNote], pending: [t.pending, t.pendingNote] }[report.verdict];
	const mailboxes = report.rows
		.map((row) => {
			const totals = rowTotals(row.folders);
			const body = row.verified
				? `<div class="scroll"><table><thead><tr><th>${t.folder}</th><th class="n">${t.old}</th><th class="n">${t.now}</th><th>${t.status}</th></tr></thead><tbody>${row.folders.map((f) => folderRow(f, t)).join("")}<tr class="total"><td>${t.totals}</td><td class="n">${totals.old}</td><td class="n">${totals.found}</td><td>${totals.missing === 0 ? t.ok : t.missing(totals.missing)}</td></tr></tbody></table></div>`
				: `<p class="note">${t.notVerified}</p>`;
			return `<section class="card"><h2>${escapeHtml(row.oldAddress)} <span class="arrow">→</span> ${escapeHtml(row.targetAddress)}</h2>${body}</section>`;
		})
		.join("");
	return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${t.title} — ${escapeHtml(report.name)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#f6f8fc;color:#1f2937;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:860px;margin:0 auto;padding:20px 16px 48px}header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
h1{margin:0 0 4px;font-size:22px}h2{margin:0 0 10px;font-size:15px;word-break:break-all}.arrow{color:#6b7280}.meta{color:#4b5563;font-size:14px}.meta b{color:#111827}
.tools{display:flex;gap:8px}.tools a,.tools button{font:inherit;font-size:13px;border:1px solid #d1d5db;background:#fff;border-radius:999px;padding:6px 14px;color:#1f2937;text-decoration:none;cursor:pointer}
.verdict{margin:18px 0;padding:18px;border-radius:16px;background:#ecfdf5;border:1px solid #6ee7b7}.verdict.fail{background:#fef2f2;border-color:#fca5a5}.verdict.pending{background:#fffbeb;border-color:#fcd34d}
.verdict strong{display:block;font-size:22px}.card{background:#fff;border-radius:16px;padding:16px;margin:14px 0;box-shadow:0 1px 2px rgba(0,0,0,.05)}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eef0f4;vertical-align:top}th{color:#6b7280;font-weight:600;font-size:12px}.n{text-align:right;white-space:nowrap}
tr.bad td{background:#fef2f2}tr.total td{font-weight:700;border-bottom:0}.note{color:#6b7280;font-size:13px}.id{color:#6b7280;font-size:12px;word-break:break-all}details{margin-top:6px;font-size:13px}ul{margin:6px 0 0;padding-left:18px}
.promise{background:#fff;border-left:4px solid #2563eb;border-radius:12px;padding:14px 16px;margin-top:20px}.promise h3{margin:0 0 4px;font-size:15px}.foot{margin-top:24px;color:#9ca3af;font-size:12px;text-align:center}
@media (max-width:480px){.w{display:none}th,td{padding:8px 4px}table{font-size:13px}th{font-size:11px}th.n{white-space:normal}}
@media print{body{background:#fff}.tools{display:none}.card,.promise{box-shadow:none;border:1px solid #e5e7eb;break-inside:avoid}}
</style></head><body><main><header><div><h1>${t.title}</h1><div class="meta"><b>${t.company}:</b> ${escapeHtml(report.name)}<br>${report.domainHostname ? `<b>${t.domain}:</b> ${escapeHtml(report.domainHostname)}<br>` : ""}<b>${t.date}:</b> ${fmtDate(report.generatedAt, lang)}<br><b>${t.copy2}:</b> ${fmtDate(report.copy2FinishedAt, lang)}</div></div><div class="tools"><a href="/pindah-report/${encodeURIComponent(token)}?lang=${other}">${t.lang}</a><button type="button" id="print">${t.print}</button></div></header>
<div class="verdict ${report.verdict}"><strong>${verdict[0]}</strong>${verdict[1]}</div>${mailboxes}
<div class="promise"><h3>${t.promiseTitle}</h3>${t.promise}</div><div class="foot">Groupware.my</div></main><script nonce="${nonce}">document.getElementById("print").addEventListener("click",function(){window.print()})</script></body></html>`;
}

export function renderNotFoundHtml(lang: ReportLang): string {
	return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${text[lang].title}</title></head><body style="font:16px system-ui;display:grid;place-items:center;min-height:100vh;margin:0;color:#4b5563;text-align:center;padding:16px"><p>${text[lang].notFound}</p></body></html>`;
}
