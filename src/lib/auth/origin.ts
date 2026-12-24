/**
 * Strict same-origin test for a state-changing browser request that authenticates by cookie.
 * The request must prove it comes from this app's own pages: `Sec-Fetch-Site: same-origin`, or an
 * `Origin` equal to the request's own origin. A missing Origin is not accepted on its own (a form
 * post from a sibling subdomain or an old client may omit it), and `same-site` never is.
 */
export function isSameOriginRequest(request: Request): boolean {
	const fetchSite = request.headers.get("Sec-Fetch-Site");
	if (fetchSite === "same-origin") return true;
	if (fetchSite === "cross-site" || fetchSite === "same-site") return false;
	const origin = request.headers.get("Origin");
	return origin !== null && origin === new URL(request.url).origin;
}

/** Call only after session authentication. Bearer tokens are not sent automatically by browsers. */
export function hasValidSessionMutationOrigin(request: Request): boolean {
	if (request.headers.get("Authorization")?.startsWith("Bearer ")) return true;
	return isSameOriginRequest(request);
}
