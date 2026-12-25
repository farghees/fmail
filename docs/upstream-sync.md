# Upstream sync

fmail is a fork of [Mailflare](https://github.com/coworkinc/mailflare) (AGPL-3.0). The two histories are unrelated: fmail starts from one squashed commit, so git cannot find the common ancestor by itself.

| | Tag | Commit |
|---|---|---|
| Original base | `v0.5.5` | `2fc186484253b6d19c84246b99390aebf8b8e4a4` |
| **Merged up to** | `v0.5.7` | `b3ab4664c0f54dfc267acbca9da0532958696e01` |

## Next sync

Use the "merged up to" tag as the common ancestor. In a new worktree on a new branch:

```bash
git fetch --no-tags <mailflare clone> refs/tags/v0.5.7:refs/upstream/v0.5.7 refs/tags/NEW:refs/upstream/NEW
ours=$(git rev-parse HEAD)
git checkout --detach "$(git commit-tree 'HEAD^{tree}' -p refs/upstream/v0.5.7 -m synthetic)"
git -c merge.renameLimit=20000 -c merge.conflictstyle=diff3 merge --no-commit --no-ff refs/upstream/NEW
rm "$(git rev-parse --git-dir)/MERGE_HEAD" && git symbolic-ref HEAD refs/heads/<your branch>   # still at $ours
```

Then update the table above and put the tag and commit in the commit message.

## Rules that keep the next sync easy

- **Migrations**: never edit or rename one, theirs or ours. The runner and Wrangler both track by file name, so two files with the same number are fine and a file that sorts before an applied one still runs. Name ours so the file name differs from any upstream one, and use column names upstream does not have. In each `meta/_journal.json`, sort the new entries by tag and renumber `idx`.
- **Translations**: merge `en.json` and `public/locales/*.json` key by key and write "Mailflare" as "fmail" (`applyBrandName` swaps "fmail" for the host's name).
- `wrangler.jsonc` is not tracked here; only `wrangler.jsonc.example` is.

## Where fmail differs on purpose

- `users.totp_last_used_step` (0097) is no longer written; the code records steps in upstream's `users.totp_last_step`. `claimTotpStep` still requires the old column to be null or lower than the step, so a code used just before the deploy is refused once more. The column stays.
- Spam strictness defaults to `normal` (Spam at 70, as before 0.5.6). Upstream defaults to `strict` (55). See migration `0104_spam_strictness_normal`.
- Pindah imports set `forMailboxOwner` in the import spec: the administrator has no access to the customer's mailbox, and drafts are private to their author, so imported mail belongs to the mailbox owner (`src/lib/import/jobs.ts`, migration `0105_pindah_message_owner`).
- An emailed password reset is refused for passkey-only accounts. Upstream allows it and then asks for the passkey.
- Reset links may point at any configured host (`APP_HOST`, `HOST_BRANDING`), not only `APP_URL`.
- Inbound queue: exponential backoff, and the last failed attempt copies the raw mail to `dead/`. `max_retries` stays 3 (upstream 12) and must match `INBOUND_MAX_RETRIES`.
- `DAV_RATE_LIMIT` uses namespace `1006`; upstream's `1004` is our `RELAY_IP_RATE_LIMIT`.
- A saved "DNS not ready" answer is looked up again (`src/lib/domains/dns-view.ts`), so the "Mail won't arrive" banner clears by itself for customers who may not press Recheck.
- `Message-ID` is dropped before a Cloudflare Email Sending call, which refuses it (a retry after Resend would carry one).
- The default Email Routing worker name is `fmail`.
- Licence: `MAILFLARE_SELF_LICENSED=1` in `src/lib/licenses/service.ts`.

## Progress of the v0.5.7 merge

Only results produced after the 2026-12-25 server restart are listed; earlier runs lost their logs and were repeated. Scripts and logs are kept outside the repository.

- [x] Conflicts resolved, merge committed (`7e4fe8f3`)
- [x] Selection tests repaired: they need a page width since the split layout measures itself
- [x] Migrations (2026-12-25): on a local D1 at our live schema (100 files, up to 0097) with rows in all 65 tables, Wrangler and the in-app runner each apply the 18 pending files and give the same 286 objects as a fresh install. Only the 3 Pindah rows (0105) and the JMAP change log changed; no duplicate columns; the applied files are untouched. PostgreSQL 14 and MySQL 8.4: upgrade (18 files) and fresh `db:smoke` 67/67
- [x] Six tests fail here and also on untouched v0.5.7 (checked file by file 2026-12-25): `i18n` "every registered catalog" (upstream left strings untranslated; so did our Pindah keys on main), `contacts-vcard` "quoted-printable" (a 100 ms time limit), `message-list-refresh` ×2, `message-split-hover-actions` "compact rail", `message-undo-toast-ui` "stack anchors". Five do not exist on our main; the `i18n` file does not load there
- [x] `tsc` clean; production build passes; Worker upload 9,477 KiB, gzip 2,519 KiB (live build: 8,248 / 2,175; limit 3 MiB gzip on Free, 10 MiB on Paid)
- [x] Real browser against a local Worker and an upgraded local D1, both hostnames: branding, Google sign-up form (the Google callback itself was simulated by its database row), AI off for Free, password login, TOTP (enrol, reuse refused), logout, live receive, mock-Resend send, Drive upload and quota, Pindah job creation, 8 admin and settings pages
- [x] Groupware-site's own `sending.js` and relay Worker code against the local Worker: relay registration, sending setup, signed mail, replay 409, forged 401, unknown mailbox bounced
- [x] Rollback: the pre-merge build works on the upgraded database (login, receive, list, draft, calendar)
- [x] Full suite at `80c71d1b`: 2321 tests, 2313 pass, 6 fail (the upstream six above), 2 skipped. Main: 853 tests, 836 pass, 15 fail, 2 skipped. Three TOTP checks were added back afterwards (`tests/totp-replay.test.mjs`, 10/10)
- [x] Review fixes (2026-12-25): `claimTotpStep` also honours `users.totp_last_used_step` (`tests/totp-replay.test.mjs`, 11/11); parse5 8.1.1 (8.0.1 threw on two lone low surrogates; `tests/email-html.test.mjs`, 21/21). Full suite 2326 tests, 2318 pass, the same 6 failures as above, 2 skipped; `tsc` clean; production build passes (Worker upload 9,491 KiB, gzip 2,521 KiB)
- [x] Deploy runbook rehearsed on a local D1 at the live schema, including the key move, a password change with the key still valid, and the pre-merge build on the migrated database (the private deploy runbook, section 7)
- [ ] Not run: a real Google sign-in, a real IMAP copy by Pindah (the fetch is mocked in `tests/pindah-import-owner.test.mjs`), anything against live Cloudflare or Resend

### Deploy v0.5.7

Follow the private deploy runbook (bookmark, no Pindah copy running, the Groupware-site key moved to its own account, migrations, deploy, post-deploy SQL, checks, rollback). It was rehearsed on a local D1 at the live schema.
