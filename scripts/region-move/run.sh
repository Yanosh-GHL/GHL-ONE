#!/usr/bin/env bash
# ============================================================================================
# Region move: Seoul (rarlrohsybktcheyrhiv) → Mumbai (vzzfmhojajmjcytqotvx). See README.md.
#
#   bash scripts/region-move/run.sh check              tools, settings and guards — changes nothing
#   bash scripts/region-move/run.sh inventory source   read-only inventory of Seoul
#   bash scripts/region-move/run.sh inventory target   read-only inventory of Mumbai
#   bash scripts/region-move/run.sh dump               read-only full backup of Seoul to $OUT
#   bash scripts/region-move/run.sh restore <dir>      load a backup into MUMBAI (refuses Seoul)
#   bash scripts/region-move/run.sh compare            Seoul vs Mumbai, line by line
#   bash scripts/region-move/run.sh pause-source-jobs  cut-over only: pause Seoul's scheduled jobs
#   bash scripts/region-move/run.sh activate-target    cut-over only: start Mumbai's jobs + push
#   bash scripts/region-move/run.sh reset-target <dir> [--commit]
#                                                      empty MUMBAI so <dir> can be restored again.
#                                                      Without --commit: dry run, rolled back.
#                                                      With --commit: backs Mumbai up first.
#
# Settings come from .env.local (gitignored), typed in by a person — never pasted into chat:
#   SUPABASE_ACCESS_TOKEN  enough on its own: temporary logins are fetched per project
#   SOURCE_DB_URL   Seoul  session-pooler connection string (Dashboard → Connect → Session pooler)
#   TARGET_DB_URL   Mumbai session-pooler connection string
#   PG_BIN          optional, folder holding pg_dump / psql 17+ (e.g. C:/Program Files/PostgreSQL/17/bin)
#   REGION_MOVE_DIR optional, where backups go (default: ../region-move-backups, OUTSIDE the repo —
#                   a backup holds every row of company data, including password hashes)
#
# Safety rails, all enforced below:
#   * Seoul is only ever READ, except `pause-source-jobs`, which pauses its scheduled jobs (and
#     records which were active, so they can be resumed) — and only when asked for by name.
#   * `restore` and `activate-target` refuse unless the URL names the Mumbai project and not Seoul.
#   * `restore` runs as ONE transaction that stops at the first error: it loads everything or nothing.
#   * Restored scheduled jobs and push are switched OFF in that same transaction, so a rehearsal can
#     never send a webhook, digest or notification from the copy.
# ============================================================================================
set -euo pipefail

SOURCE_REF="rarlrohsybktcheyrhiv"
TARGET_REF="vzzfmhojajmjcytqotvx"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

# --- settings from .env.local, without echoing them
if [ -f "$ROOT/.env.local" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in SOURCE_DB_URL=*|TARGET_DB_URL=*|PG_BIN=*|REGION_MOVE_DIR=*|SUPABASE_ACCESS_TOKEN=*)
      key="${line%%=*}"; val="${line#*=}"; val="${val%\"}"; val="${val#\"}"
      [ -z "${!key:-}" ] && export "$key=$val" ;;
    esac
  done < "$ROOT/.env.local"
fi
if [ -z "${PG_BIN:-}" ]; then
  for v in 18 17; do [ -x "/c/Program Files/PostgreSQL/$v/bin/pg_dump.exe" ] && { PG_BIN="/c/Program Files/PostgreSQL/$v/bin"; break; }; done
fi
[ -n "${PG_BIN:-}" ] && export PATH="$PG_BIN:$PATH"

# With SUPABASE_ACCESS_TOKEN (an owner's personal access token) no database password is needed:
# the Supabase CLI provisions a temporary login for the project (`cli_login_postgres`) and prints
# it in its dry-run script. Read it from there into a URL that lives only in this process.
derive_url() { # <project ref>
  [ -n "${SUPABASE_ACCESS_TOKEN:-}" ] || return 1
  local exports h p u w d
  exports="$( cd "$ROOT" && npx --yes supabase@3.5.0 db dump --dry-run --remote="$1" 2>/dev/null | grep -E '^export PG' )" || return 1
  h="$(sed -n 's/^export PGHOST="\(.*\)"$/\1/p' <<<"$exports")"
  p="$(sed -n 's/^export PGPORT="\(.*\)"$/\1/p' <<<"$exports")"
  u="$(sed -n 's/^export PGUSER="\(.*\)"$/\1/p' <<<"$exports")"
  w="$(sed -n 's/^export PGPASSWORD="\(.*\)"$/\1/p' <<<"$exports")"
  d="$(sed -n 's/^export PGDATABASE="\(.*\)"$/\1/p' <<<"$exports")"
  [ -n "$h" ] && [ -n "$u" ] && [ -n "$w" ] || return 1
  w="$(python -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$w")"
  printf 'postgresql://%s:%s@%s:%s/%s' "$u" "$w" "$h" "${p:-5432}" "${d:-postgres}"
}
OUT="${REGION_MOVE_DIR:-$ROOT/../region-move-backups}"

die() { echo "STOP: $*" >&2; exit 1; }
need_source() { [ -n "${SOURCE_DB_URL:-}" ] && SOURCE_URL_GIVEN=1; [ -n "${SOURCE_DB_URL:-}" ] || SOURCE_DB_URL="$(derive_url "$SOURCE_REF")" || die "set SUPABASE_ACCESS_TOKEN (or SOURCE_DB_URL) in .env.local"; [[ "$SOURCE_DB_URL" == *"$SOURCE_REF"* ]] || die "SOURCE_DB_URL does not name the Seoul project ($SOURCE_REF)"; }
need_target() {
  [ -n "${TARGET_DB_URL:-}" ] && TARGET_URL_GIVEN=1
  [ -n "${TARGET_DB_URL:-}" ] || TARGET_DB_URL="$(derive_url "$TARGET_REF")" || die "set SUPABASE_ACCESS_TOKEN (or TARGET_DB_URL) in .env.local"
  [[ "$TARGET_DB_URL" == *"$TARGET_REF"* ]] || die "TARGET_DB_URL does not name the Mumbai project ($TARGET_REF) — refusing to write"
  [[ "$TARGET_DB_URL" != *"$SOURCE_REF"* ]] || die "TARGET_DB_URL names the Seoul project — refusing to write"
}
need_tools() {
  for t in psql pg_dump pg_dumpall; do command -v "$t" >/dev/null || die "$t not found (install PostgreSQL 17 client tools, or set PG_BIN)"; done
  local v; v="$(pg_dump --version | grep -oE '[0-9]+' | head -1)"
  [ "$v" -ge 17 ] || die "pg_dump $v is too old — Supabase runs Postgres 17, so use pg_dump 17 or newer"
}
# Always act as `postgres` (the CLI's temporary login is a member of it), so objects are created,
# owned and default-privileged exactly as they are in Seoul.
q() { psql "$1" -X -At -q -v ON_ERROR_STOP=1 -c "set role postgres" "${@:2}"; }

# Run one of the Supabase CLI's own dump scripts (printed with --dry-run) against Seoul.
# The generated script carries the connection settings, so it is written to a private temp file
# inside the backup folder and deleted straight after.
cli_dump() { # <output file> <extra flags...>
  local outfile="$1"; shift
  local script="$DEST/.dump-script.sh"
  ( cd "$ROOT" && npx --yes supabase@3.5.0 db dump --dry-run --remote="${DUMP_REF:-$SOURCE_REF}" "$@" 2>/dev/null ) \
    | sed -n '/^#!\/usr\/bin\/env bash/,$p' | sed 's/--quote-all-identifier /--quote-all-identifiers /' > "$script"  # Windows pg_dump rejects the CLI's abbreviated flag
  [ -s "$script" ] || { rm -f "$script"; die "the Supabase CLI did not produce a dump script for: $*"; }
  bash "$script" > "$outfile"
  rm -f "$script"
  echo "  $(basename "$outfile"): $(wc -c < "$outfile") bytes"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  check)
    need_tools; echo "tools: $(pg_dump --version)"
    need_source; echo "source: names Seoul ($SOURCE_REF): ok — server $(q "$SOURCE_DB_URL" -c 'show server_version')"
    need_target; echo "target: names Mumbai ($TARGET_REF): ok — server $(q "$TARGET_DB_URL" -c 'show server_version')"
    echo "target public tables right now: $(q "$TARGET_DB_URL" -c "select count(*) from pg_tables where schemaname='public'") (expected 0 before the first restore)"
    echo "backups go to: $OUT"
    ;;

  inventory)
    need_tools; mkdir -p "$OUT"
    case "${1:-}" in
      source) need_source; url="$SOURCE_DB_URL" ;;
      target) need_target; url="$TARGET_DB_URL" ;;
      *) die "say which: inventory source | inventory target" ;;
    esac
    q "$url" -c "set default_transaction_read_only = on" -f "$HERE/inventory.sql" > "$OUT/inventory-$1.txt" \
      || { rm -f "$OUT/inventory-$1.txt"; die "the inventory query failed — nothing was saved"; }
    echo "$OUT/inventory-$1.txt: $(wc -l < "$OUT/inventory-$1.txt") lines"
    ;;

  dump)
    need_tools; need_source
    DEST="$OUT/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$DEST"
    echo "Backing up Seoul (read-only) to $DEST"
    cli_dump "$DEST/roles.sql"          --role-only
    cli_dump "$DEST/schema.sql"
    # Supabase's internal storage bookkeeping: Mumbai's storage service owns these and refuses writes.
    # Only storage.buckets and storage.objects carry our data; the guard below proves the rest are empty.
    SKIP_STORAGE="buckets_vectors vector_indexes buckets_analytics bucket_lifecycle_states lifecycle_abandoned_artifacts s3_multipart_uploads s3_multipart_uploads_parts"
    xflags=(); for t in $SKIP_STORAGE; do xflags+=(-x "storage.$t"); done
    cli_dump "$DEST/data.sql"           --data-only --use-copy "${xflags[@]}"
    cli_dump "$DEST/history_schema.sql" --schema supabase_migrations
    cli_dump "$DEST/history_data.sql"   --data-only --use-copy --schema supabase_migrations
    # each CLI call above issued a fresh temporary login and retired the previous one — fetch a current one
    [ -n "${SOURCE_URL_GIVEN:-}" ] || SOURCE_DB_URL="$(derive_url "$SOURCE_REF")" || die "could not refresh the Seoul login"
    for t in $SKIP_STORAGE; do
      n="$(q "$SOURCE_DB_URL" -c "select case when to_regclass('storage.$t') is null then 0 else (xpath('/row/c/text()', query_to_xml('select count(*) as c from storage.$t', false, true, '')))[1]::text::int end")"
      [ "$n" = 0 ] || die "storage.$t has $n rows in Seoul but is left out of the dump — stop and include it"
    done
    q "$SOURCE_DB_URL" -f "$HERE/extras.sql" > "$DEST/extras.sql"
    q "$SOURCE_DB_URL" -c "select format('create extension if not exists %I with schema %I;', e.extname, n.nspname) from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname <> 'plpgsql' order by 1" > "$DEST/extensions.sql"
    q "$SOURCE_DB_URL" -c "select jobname from cron.job where active order by 1" > "$DEST/active-jobs.txt"
    # the CLI dump skips the cron schema, so the jobs are written out here — recreated OFF, started by activate-target
    q "$SOURCE_DB_URL" -c "select format('select cron.schedule(%L, %L, %L);', jobname, schedule, command) from cron.job order by jobname" > "$DEST/cron.sql"
    # (cron.schedule records the owner as the current role, postgres, as in Seoul; schedule_in_database with an
    #  explicit owner is refused because the temporary login is not postgres itself)
    [ "$(q "$SOURCE_DB_URL" -c "select count(*) from cron.job where username <> 'postgres' or database <> 'postgres'")" = 0 ] \
      || die "a cron job in Seoul is owned by someone other than postgres — cron.sql would not reproduce it"
    echo "  extras.sql, extensions.sql, active-jobs.txt ($(wc -l < "$DEST/active-jobs.txt") active jobs)"
    echo "Done. Keep this folder: it is a complete offline backup of Seoul."
    ;;

  restore)
    need_tools; need_target
    DEST="${1:-}"; [ -d "$DEST" ] || die "give the backup folder: restore <dir>"
    for f in roles schema data history_schema history_data extras extensions cron; do [ -s "$DEST/$f.sql" ] || [ "$f" = roles ] || die "$DEST/$f.sql is missing or empty"; done
    n="$(q "$TARGET_DB_URL" -c "select count(*) from pg_tables where schemaname='public'")"
    [ "$n" = 0 ] || die "Mumbai already has $n public tables. Reset it first (README → 'Starting again') — never load twice."
    echo "1/4 extensions on Mumbai"
    q "$TARGET_DB_URL" -f "$DEST/extensions.sql" >/dev/null
    echo "2/4 default privileges off while loading (each object then gets exactly Seoul's grants)"
    q "$TARGET_DB_URL" -c "alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
                           alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;
                           alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role;" >/dev/null
    echo "3/4 schema + data + extras, ONE transaction (all or nothing), triggers off while loading"
    psql "$TARGET_DB_URL" -X --single-transaction -v ON_ERROR_STOP=1 -q \
      -c "set role postgres" \
      -f "$DEST/roles.sql" \
      -f "$DEST/schema.sql" \
      -c "SET session_replication_role = replica" \
      -f "$DEST/data.sql" \
      -c "RESET session_replication_role" \
      -f "$DEST/extras.sql" \
      -f "$DEST/cron.sql" \
      -c "select cron.alter_job(jobid, active := false) from cron.job" \
      -c "update public.push_config set enabled = false, hook_url = 'https://not-live-yet.invalid/api/hooks/push' where id = 1" >/dev/null
    # (the account-mail trigger posts to hook_url whether or not push is enabled — until activate-target
    #  names the droplet, the copy must not be able to reach any live site)
    echo "4/4 migration history"
    [ -n "${TARGET_URL_GIVEN:-}" ] || TARGET_DB_URL="$(derive_url "$TARGET_REF")" || die "could not refresh the Mumbai login"
    psql "$TARGET_DB_URL" -X --single-transaction -v ON_ERROR_STOP=1 -q -c "set role postgres" -f "$DEST/history_schema.sql" -f "$DEST/history_data.sql" >/dev/null
    echo "Restored. Scheduled jobs and push are OFF on Mumbai. Next: inventory target, then compare."
    ;;

  compare)
    [ -f "$OUT/inventory-source.txt" ] && [ -f "$OUT/inventory-target.txt" ] || die "run inventory source and inventory target first"
    for s in source target; do [ "$(tail -n1 "$OUT/inventory-$s.txt")" = "end|complete" ] || die "inventory-$s.txt is incomplete — run inventory $s again"; done
    # Expected differences, reported but not counted: extension versions, the platform's own
    # migration tables, and the jobs' active flag (paused on Mumbai until cut-over).
    norm() { grep -vE '^(ext\||rows\|(auth\.schema_migrations|storage\.migrations|supabase_migrations\.|cron\.job_run_details)|defacl\|supabase_admin)' "$1" | sed -E 's/^(cron\|[^|]+\|[^|]+)\|(true|false)\|/\1|_|/'; }
    if diff <(norm "$OUT/inventory-source.txt") <(norm "$OUT/inventory-target.txt") > "$OUT/compare.diff"; then
      echo "IDENTICAL: every table's row count, every access rule, permission, function, trigger, job, bucket and file record matches."
    else
      echo "DIFFERENCES ($(grep -c '^[<>]' "$OUT/compare.diff") lines) — '<' is Seoul, '>' is Mumbai. Full list: $OUT/compare.diff"
      grep '^[<>]' "$OUT/compare.diff" | cut -d'|' -f1 | sort | uniq -c
      head -40 "$OUT/compare.diff"
      exit 2
    fi
    ;;

  pause-source-jobs)
    need_tools; need_source
    q "$SOURCE_DB_URL" -c "select jobname from cron.job where active order by 1" > "$OUT/source-jobs-were-active.txt"
    q "$SOURCE_DB_URL" -c "select count(cron.alter_job(jobid, active := false)) from cron.job where active"
    echo "Seoul's jobs paused. Resume with: README → 'Undo a cut-over'."
    ;;

  reset-target)
    # Empties MUMBAI so a fresh backup can be restored into it. Seoul is never touched (need_target
    # refuses any URL but Mumbai's). It clears exactly what `restore` fills: every object in public
    # (extension members excluded), the archive and supabase_migrations schemas, the auth/storage
    # tables named in <dir>/data.sql, and the cron jobs. Without --commit it runs inside a
    # transaction, prints what is left, and ROLLS BACK.
    need_tools; need_target
    SRC="${1:-}"; [ -s "$SRC/data.sql" ] || die "give the backup folder that will be restored next: reset-target <dir> [--commit]"
    mode="${2:-dry-run}"
    tables="$(awk '/^COPY "/{print $2}' "$SRC/data.sql" | grep -vE '^"(public|archive)"\.' | sort -u | paste -sd, -)"
    [ -n "$tables" ] || die "no auth/storage tables found in $SRC/data.sql"
    if [ "$mode" = "--commit" ]; then
      DEST="$OUT/mumbai-before-reset-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$DEST"
      echo "Backing up Mumbai as it is now to $DEST"
      DUMP_REF="$TARGET_REF" cli_dump "$DEST/schema.sql"
      DUMP_REF="$TARGET_REF" cli_dump "$DEST/data.sql" --data-only --use-copy -x "storage.vector_indexes" -x "storage.buckets_vectors"
      [ -n "${TARGET_URL_GIVEN:-}" ] || TARGET_DB_URL="$(derive_url "$TARGET_REF")" || die "could not refresh the Mumbai login"
      finish="commit"
    elif [ "$mode" = "dry-run" ]; then finish="rollback"
    else die "second argument must be --commit, or nothing for a dry run"; fi
    echo "Emptying Mumbai ($mode)"
    psql "$TARGET_DB_URL" -X -At -q -v ON_ERROR_STOP=1 <<SQL
set role postgres;
begin;
select count(cron.unschedule(jobid)) from cron.job;
do \$\$
declare r text;  -- each list is read in full before anything is dropped
begin
  -- tables first (their views, sequences, policies and triggers go with them)
  foreach r in array coalesce((select array_agg(format('drop table if exists %I.%I cascade', n.nspname, c.relname))
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('r','p')
              and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')), '{}')
  loop execute r; end loop;
  foreach r in array coalesce((select array_agg(format('drop %s if exists %I.%I cascade', case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' else 'foreign table' end, n.nspname, c.relname))
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('v','m','S','f')
              and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')), '{}')
  loop execute r; end loop;
  -- functions (the auth sign-up triggers and storage policies that call them go with them)
  foreach r in array coalesce((select array_agg(format('drop routine if exists %s cascade', p.oid::regprocedure))
             from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')), '{}')
  loop execute r; end loop;
  -- types: enums, domains, ranges, standalone composites
  foreach r in array coalesce((select array_agg(format('drop %s if exists %I.%I cascade', case t.typtype when 'd' then 'domain' else 'type' end, n.nspname, t.typname))
             from pg_type t join pg_namespace n on n.oid = t.typnamespace
            where n.nspname = 'public' and t.typtype in ('e','d','r','c','m')
              and (t.typtype <> 'c' or (select relkind from pg_class where oid = t.typrelid) = 'c')
              and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e')), '{}')
  loop execute r; end loop;
end
\$\$;
drop schema if exists archive cascade;
drop schema if exists supabase_migrations cascade;
set local session_replication_role = replica;
do \$\$
declare t text;
begin
  foreach t in array string_to_array('$(echo "$tables" | sed "s/\"//g")', ',') loop
    execute format('delete from %s', (select format('%I.%I', split_part(t,'.',1), split_part(t,'.',2))));
  end loop;
end
\$\$;
select 'left in public — tables: ' || (select count(*) from pg_tables where schemaname = 'public')
    || ', functions: ' || (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and not exists (select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e'))
    || ', types: ' || (select count(*) from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e','d','r') and not exists (select 1 from pg_depend d where d.classid='pg_type'::regclass and d.objid=t.oid and d.deptype='e'));
select 'left elsewhere — archive schema: ' || (select count(*) from pg_namespace where nspname = 'archive')
    || ', auth.users: ' || (select count(*) from auth.users)
    || ', storage.objects: ' || (select count(*) from storage.objects)
    || ', storage.buckets: ' || (select count(*) from storage.buckets)
    || ', cron jobs: ' || (select count(*) from cron.job);
select 'extensions kept: ' || string_agg(extname, ' ' order by extname) from pg_extension;
$finish;
SQL
    [ "$finish" = commit ] && echo "Mumbai is empty. Next: restore <dir>." || echo "Dry run — everything above was ROLLED BACK. Nothing changed. Add --commit to do it."
    ;;

  activate-target)
    need_tools; need_target
    [ -f "$OUT/source-jobs-were-active.txt" ] || die "run pause-source-jobs first, so the same jobs are started here"
    jobs="$(sed "s/.*/'&'/" "$OUT/source-jobs-were-active.txt" | paste -sd, -)"
    q "$TARGET_DB_URL" -c "select count(cron.alter_job(jobid, active := true)) from cron.job where jobname in ($jobs)"
    hook="${PUSH_HOOK_URL:-https://one.ghlindiaventures.com/api/hooks/push}"
    q "$TARGET_DB_URL" -c "update public.push_config set enabled = true, hook_url = '$hook' where id = 1"
    echo "Mumbai's scheduled jobs and push are ON (push → $hook)."
    ;;

  *) sed -n '2,15p' "$0"; exit 1 ;;
esac
