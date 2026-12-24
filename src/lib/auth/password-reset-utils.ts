import { getHostBranding, normalizeHost, type HostBrandingEnv } from "@/lib/branding/hosts";
import type { Translator } from "@/lib/i18n/utils";

export function escapeHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildPasswordResetEmail(
	t: Translator,
	{ email, appName, link, minutes }: { email: string; appName: string; link: string; minutes: number },
): { subject: string; text: string; html: string } {
	const ignore = t("auth.resetMail.ignore");
	return {
		subject: t("auth.resetMail.subject", { appName }),
		text: [
			t("auth.resetMail.intro", { email, appName }),
			"",
			t("auth.resetMail.instructions", { minutes }),
			link,
			"",
			ignore,
		].join("\n"),
		html: `<p>${t("auth.resetMail.intro", { email: `<b>${escapeHtml(email)}</b>`, appName: escapeHtml(appName) })}</p><p>${escapeHtml(t("auth.resetMail.instructions", { minutes }))}</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>${escapeHtml(ignore)}</p>`,
	};
}

type ResetOriginEnv = HostBrandingEnv & { APP_URL?: string; MAILFLARE_RUNTIME?: string };

/**
 * The origin a reset link may point at. The link carries a live credential, so it must never come from a header
 * the requester controls. One Worker serves several hosts (APP_HOST, HOST_BRANDING, the host of APP_URL), so the
 * link goes to the host the request arrived on only if that host is one of those configured hosts, otherwise to
 * APP_URL. Without APP_URL, Workers still know their public origin (the edge rejects other Host values) and use the
 * request's; the self-hosted server builds `request.url` from the Host header, so there it returns null and the
 * caller must not send the mail.
 */
export function trustedResetOrigin(env: ResetOriginEnv, requestUrl: string, requestHost?: string | null): string | null {
	const configured = env.APP_URL?.trim();
	let appOrigin: URL | null = null;
	if (configured) {
		try {
			appOrigin = new URL(configured);
		} catch {
			return null;
		}
	}
	const host = normalizeHost(requestHost);
	if (host) {
		if (appOrigin && normalizeHost(appOrigin.host) === host) return appOrigin.origin;
		if (host in getHostBranding(env)) return `https://${host}`;
	}
	if (appOrigin) return appOrigin.origin;
	if (env.MAILFLARE_RUNTIME === "node" || env.MAILFLARE_RUNTIME === "vercel") return null;
	return new URL(requestUrl).origin;
}
