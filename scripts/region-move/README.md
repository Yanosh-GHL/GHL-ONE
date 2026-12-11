# Moving the database from Seoul to Mumbai

Seoul `rarlrohsybktcheyrhiv` (ap-northeast-2) → Mumbai `vzzfmhojajmjcytqotvx` (ap-south-1).

**Rule: Seoul is never changed or deleted.** Everything happens on a copy. The only thing ever done
to Seoul is pausing its scheduled jobs during the cut-over, which is undone with one command.
Seoul is kept for at least 30 days after the move.

## One-time setup (on the machine that runs the copy)

1. Install the PostgreSQL client tools, version **17 or newer** (`pg_dump`, `pg_dumpall`, `psql`).
   On Windows `run.sh` finds `C:/Program Files/PostgreSQL/18` (or 17) by itself; otherwise set
   `PG_BIN` in `.env.local` to their folder. The Supabase CLI must be installed in the repo (`npx supabase`).
2. Mumbai project created with **"Enable RLS on new tables automatically" OFF** and the same or a
   newer Postgres version than Seoul.
3. In Mumbai's dashboard, copy Seoul's Auth settings by hand: Site URL, redirect URLs (include
   `https://one.ghlindiaventures.com/**`), custom SMTP (Resend), email templates, rate limits.
   Turn on leaked-password protection.
4. Add **one** line to `.env.local` (gitignored). Type it in yourself; never paste it into a chat:
   ```
   SUPABASE_ACCESS_TOKEN=<supabase.com → Account → Access Tokens, owner of both projects>
   ```
   With it, `run.sh` asks the Supabase CLI for a **temporary database login** per project (no
   database password needed), and `storage-copy.mjs` fetches each project's service key from the
   Management API — held in memory only, never printed or written. The old variables
   (`SOURCE_DB_URL`, `TARGET_DB_URL`, `*_SUPABASE_URL`, `*_SERVICE_ROLE_KEY`) still win if set.
   **Revoke the token once the move is done.** The app itself never uses a service-role key.
5. `bash scripts/region-move/run.sh check` — confirms tools, versions and that each URL names
   the right project. Changes nothing.

## Rehearsal (normal working day, no downtime)

Seoul keeps running. Proves the procedure and times it.

```bash
bash scripts/region-move/run.sh dump                 # read-only; prints the backup folder
bash scripts/region-move/run.sh restore <folder>     # loads Mumbai; jobs + push stay OFF there
node scripts/region-move/storage-copy.mjs --copy     # files
node scripts/region-move/storage-copy.mjs --verify   # downloads each file back from Mumbai
bash scripts/region-move/run.sh inventory source
bash scripts/region-move/run.sh inventory target
bash scripts/region-move/run.sh compare
```

During a rehearsal `compare` will show **row-count** differences on busy tables (messages,
notifications, `auth.refresh_tokens`…), because Seoul kept working after the dump. Every other section —
access rules, permissions, functions, triggers, jobs, buckets — must be identical. Then reset Mumbai
(see "Starting again") so the real copy starts clean.

## Cut-over (announced 1–2 hour window)

1. Tell staff. Stop the app: on the droplet `pm2 stop ghl-one`; put both Netlify sites in maintenance.
2. `bash scripts/region-move/run.sh pause-source-jobs`. Wait 5 minutes, then confirm Seoul is
   quiet (the newest `messages` / `notifications` / `audit_logs` times stop moving).
3. `dump` (read-only; prints the new backup folder).
4. `reset-target <folder> --commit` — backs Mumbai up, then empties it ("Starting again").
   Then `restore <folder>` → `storage-copy.mjs --copy` → `storage-copy.mjs --verify`.
5. `inventory source` → `inventory target` → `compare`. **It must print IDENTICAL**, and `--verify`
   must report 0 problems. If either does not, stop here and follow "Undo a cut-over".
6. `bash scripts/region-move/run.sh activate-target` — starts the same jobs that ran in Seoul,
   turns push on and points it at the droplet (`PUSH_HOOK_URL` overrides
   `https://one.ghlindiaventures.com/api/hooks/push`). Until this step the copy's hook URL is a
   dead `.invalid` address, because the account-mail trigger posts whether or not push is enabled.
7. Switch the app to Mumbai's URL and anon key:
   - droplet `/var/www/ghl-one/.env.production` → `git pull && npm ci && npm run build && pm2 restart ghl-one --update-env`
     (`NEXT_PUBLIC_*` values are baked in at build time — a restart alone is not enough)
   - both Netlify sites' environment variables, then redeploy
   - `netlify.toml` (the `/sb` proxy target), `scripts/verify.mjs`, your `.env.local`
8. Smoke test before reopening: sign in, open Home and Chat, send a message, receive a
   notification and a push, clock in, upload a file, open a recording, run `platform_self_test()`.
9. Reopen. Everyone is signed out once (new keys); they sign in with their **same password**.

## Undo a cut-over

Nothing was changed in Seoul except its paused jobs. Point the app back at Seoul's URL and key,
rebuild, then resume the jobs that were running:

```sql
-- in Seoul's SQL editor; the list is in region-move-backups/source-jobs-were-active.txt
select cron.alter_job(jobid, active := true) from cron.job where jobname in ('…', '…');
```

## Starting again (Mumbai only)

`restore` refuses to load into a Mumbai project that already has tables. Empty it with

```bash
bash scripts/region-move/run.sh reset-target <backup folder>            # dry run — rolled back
bash scripts/region-move/run.sh reset-target <backup folder> --commit   # backs Mumbai up, then empties it
```

It drops every object in `public` (extension members kept), the `archive` and
`supabase_migrations` schemas, unschedules the cron jobs, and deletes the rows of exactly the
auth/storage tables that `<backup folder>/data.sql` will load. Project settings (Auth, SMTP, keys)
are not in the database and are untouched. Files in object storage stay; `storage-copy --copy`
overwrites them. The heavier alternative is to delete the Mumbai project and create it again with the same settings. A new project has a
new ref: update `TARGET_REF` in **both** `run.sh` and `storage-copy.mjs` (they refuse to write to
anything else), and redo setup step 3 — Auth settings, including the SMTP password, live in the
project, not in the dump. **Never do this to Seoul** — `run.sh` will not
write to Seoul, but the dashboard will let a person delete it.

## What the scripts handle that a plain copy would miss

- **Sign-up triggers on `auth.users`** and **access rules on `storage.objects`**: the standard
  dump skips the `auth` and `storage` schemas, so `extras.sql` regenerates ours from Seoul.
- **Scheduled jobs**: the CLI dump skips the `cron` schema entirely, so `dump` writes them to
  `cron.sql` and `restore` recreates them **switched off in the same transaction**, so a rehearsal
  can never send a digest, an escalation or a webhook from the copy. (Two `platform_self_test()`
  checks — follow-up and registration-reminder crons — fail on the copy for exactly this reason
  and pass after `activate-target`.) `cron.job_run_details` is history and is not carried.
- **Permissions**: the new project grants every new function to signed-out users by default. The
  restore turns that default off while loading, so each object gets exactly Seoul's grants;
  `compare` checks every table and function for `anon` and `authenticated`.
- **Files**: the database brings only the file records; `storage-copy.mjs` copies the files and
  `--verify` downloads each one back to prove it is there.
- **Supabase's own storage bookkeeping** (`vector_indexes`, `buckets_analytics`, multipart uploads,
  lifecycle tables) is owned by Mumbai's storage service and refuses writes; it is left out of the
  data dump, and `dump` **stops** if any of those tables ever holds a row in Seoul.
- **All or nothing**: the restore is one transaction that stops at the first error.
- **Temporary logins expire.** Each CLI call issues a fresh one and retires the last, and a long
  load can outlive one; `dump` and `restore` fetch a new login before each later step.
- **`compare` cannot pass on a half-run inventory**: the query ends with a completion marker and a
  failed query saves nothing. Function bodies are compared ignoring line endings — functions pasted
  into the SQL Editor from Windows carry `\r`, which the dump normalises.
- **Windows `pg_dumpall`** rejects the CLI's abbreviated `--quote-all-identifier`; `run.sh`
  corrects it before running the generated script.

## Rehearsal result — 2026-12-10

Seoul (Postgres 17.6) → Mumbai (17.12), PostgreSQL 18.6 client tools on Windows.
Database dump ~4 min, restore ~3 min, files 56 / 80 MB copied and verified by download.
`compare`: 3,752 fingerprint lines, **one** difference — `auth.refresh_tokens` 2572 vs 2569,
sign-ins on the live site after the dump. `platform_self_test()`: Seoul 46/0, Mumbai 44/2 (the
two paused crons above).

**Full dress rehearsal, same day (reset → fresh copy):** dump 5m40s, back up + empty Mumbai 1m30s,
restore 6m, files copy + verify 1m40s, inventory + compare 2m — **about 17 minutes**. `compare`:
two row counts (`ai_summaries`, `ai_usage`, +3 each — Buddy used on the live site during the copy).
With the app stopped during a real cut-over, it must print IDENTICAL.

The Supabase CLI is pinned to **3.5.0** (`npx --yes supabase@3.5.0`), the version these runs used:
unpinned, `npx` stopped running the cached copy the moment 3.6.0 was published.
