/** The AI assistant is a per-user feature (users.ai_enabled); every /api/agent route and job goes through this. */
export function aiAccessError(user: { aiEnabled: boolean } | null | undefined) {
	return user && !user.aiEnabled
		? Response.json({ error: "The AI assistant is not included in your plan" }, { status: 403 })
		: null;
}
