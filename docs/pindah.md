# Pindah (Migrations)

Admin area for moving a customer's old IMAP mailboxes into Fmail and proving that nothing was lost.
Visible to the primary admin and to admins with "manage users".

## Setup

```bash
node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))' | npx wrangler secret put MIGRATION_KEY
```

`MIGRATION_KEY` encrypts the stored app passwords (AES-GCM, the row id is bound as additional data). Without it mailboxes cannot be added.

## Flow

1. Create a migration (customer name, target domain) and add mailboxes (old address, IMAP host/port/TLS, username, app password, target mailbox). A target that does not exist is created through the normal account path. CSV: `old_email,app_password,target_local_part`.
2. **Copy 1** starts the existing IMAP import for every row, at most two rows per host at a time. System folders map to Fmail system folders, other folders become same-named Fmail folders, and "All Mail" / "Archive" is read last because the importer dedupes by Message-ID across the whole mailbox.
3. **Copy 2** runs automatically 24 h after copy 1 finishes (cron, every 5 minutes), or from the button. Re-imports add nothing that already exists.
4. **Verification** runs after copy 2 (and on demand): for every folder of the old server it fetches the Message-ID and Subject headers and checks each against the Message-IDs stored for the target mailbox. Messages without a Message-ID are matched on the importer's `import:<folder>-<uid>.eml:<size>` key. The verdict "Tiada Emel Hilang" requires every folder of every mailbox to have nothing missing.
5. **Report**: a revocable, read-only link at `/pindah-report/<token>` (Bahasa Malaysia, `?lang=en` for English, printable). It never shows credentials or hosts.
6. **Selesai** (complete) deletes every stored password. Otherwise they are deleted 14 days after copy 2, and at the latest 30 days after the migration was created.

## Limits

- Gmail labels are IMAP folders: a message carrying several labels is stored once, in the first folder read (the importer dedupes by Message-ID per mailbox); verification counts it as present.
- The IMAP importer does not skip large messages (only the Gmail Takeout path has the 24 MB skip); a message too large for the Worker's memory shows up as missing, with its size, instead of being excused.
- Verification walks one folder per queue message; a single folder of several hundred thousand messages may exceed a Worker invocation.
- Verification needs the stored passwords, so run it before "Selesai".
