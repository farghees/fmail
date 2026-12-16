import { getEnv } from "@/lib/cloudflare";
import { renderNotFoundHtml, renderReportHtml, reportLang } from "@/lib/pindah/report";
import { getReportByToken } from "@/lib/pindah/service";

/** Public, read-only customer report. Access is the unguessable token alone; revoking clears it. */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
	const { token } = await params;
	const lang = reportLang(new URL(request.url).searchParams.get("lang"));
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const report = await getReportByToken(getEnv(), token).catch((error) => {
		console.error("Pindah report failed", error);
		return null;
	});
	const headers = {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "private, no-store",
		"X-Robots-Tag": "noindex, nofollow",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	};
	if (!report) return new Response(renderNotFoundHtml(lang), { status: 404, headers });
	return new Response(renderReportHtml(report, lang, nonce, token), { headers });
}
