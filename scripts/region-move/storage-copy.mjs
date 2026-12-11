/**
 * Region move — copy every stored file from Seoul to Mumbai, and prove it arrived.
 *
 *   node scripts/region-move/storage-copy.mjs            plan: count files and bytes in Seoul (read-only)
 *   node scripts/region-move/storage-copy.mjs --copy     copy every file Seoul → Mumbai (never deletes)
 *   node scripts/region-move/storage-copy.mjs --verify   download each file BACK from Mumbai and
 *                                                        compare its size with Seoul's (read-only)
 *
 * Why it is needed: the database restore brings over `storage.objects` — the RECORDS of the files —
 * but not the files themselves, which live in object storage. Without this step every avatar,
 * attachment, HR document and recording would be a record pointing at nothing. That is also why
 * --verify downloads each file instead of listing: a listing reads those restored records and
 * would report success with no files present.
 *
 * Settings from .env.local (gitignored; typed in by a person, never pasted into chat):
 *   SOURCE_SUPABASE_URL      https://rarlrohsybktcheyrhiv.supabase.co
 *   SOURCE_SERVICE_ROLE_KEY  Seoul  → Project Settings → API Keys → service_role
 *   TARGET_SUPABASE_URL      https://vzzfmhojajmjcytqotvx.supabase.co
 *   TARGET_SERVICE_ROLE_KEY  Mumbai → Project Settings → API Keys → service_role
 * Service-role keys bypass every access rule. They are used here, out of band, and NEVER by the
 * app (CLAUDE.md: the running app holds no service-role key). Remove them from .env.local after.
 *
 * Seoul is only ever read. Mumbai is only ever written with upsert — nothing is deleted anywhere.
 */
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

const SOURCE_REF = "rarlrohsybktcheyrhiv";
const TARGET_REF = "vzzfmhojajmjcytqotvx";

const file = path.join(process.cwd(), ".env.local");
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const env = (k) => process.env[k] || stop(`${k} is not set in .env.local`);
function stop(msg) { console.error("STOP: " + msg); process.exit(1); }

/**
 * The service key for a project: from .env.local if a person put it there, otherwise fetched with
 * SUPABASE_ACCESS_TOKEN from the Management API. Held in memory only — never printed, never written.
 */
async function serviceKey(ref, envName) {
  if (process.env[envName]) return process.env[envName];
  const token = process.env.SUPABASE_ACCESS_TOKEN || stop(`neither ${envName} nor SUPABASE_ACCESS_TOKEN is set in .env.local`);
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/api-keys?reveal=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) stop(`could not read the API keys of ${ref} (HTTP ${res.status})`);
  const keys = await res.json();
  const k = keys.find((x) => x.name === "service_role") ?? keys.find((x) => x.type === "secret");
  return k?.api_key || stop(`project ${ref} returned no service key`);
}

const srcUrl = process.env.SOURCE_SUPABASE_URL || `https://${SOURCE_REF}.supabase.co`;
const dstUrl = process.env.TARGET_SUPABASE_URL || `https://${TARGET_REF}.supabase.co`;
if (!srcUrl.includes(SOURCE_REF)) stop(`SOURCE_SUPABASE_URL is not the Seoul project (${SOURCE_REF})`);
if (!dstUrl.includes(TARGET_REF) || dstUrl.includes(SOURCE_REF)) stop(`TARGET_SUPABASE_URL is not the Mumbai project (${TARGET_REF}) — refusing to write`);
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const src = createClient(srcUrl, await serviceKey(SOURCE_REF, "SOURCE_SERVICE_ROLE_KEY"), opts);
const dst = createClient(dstUrl, await serviceKey(TARGET_REF, "TARGET_SERVICE_ROLE_KEY"), opts);

const mode = process.argv.includes("--copy") ? "copy" : process.argv.includes("--verify") ? "verify" : "plan";

/** Every file in a bucket, recursively: [{ name, size, mimetype, cacheControl }]. */
async function listAll(client, bucket, prefix = "") {
  const out = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await client.storage.from(bucket).list(prefix, { limit: 100, offset, sortBy: { column: "name", order: "asc" } });
    if (error) throw new Error(`${bucket}/${prefix}: ${error.message}`);
    for (const item of data) {
      const full = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) out.push(...(await listAll(client, bucket, full))); // a folder
      else out.push({ name: full, size: Number(item.metadata?.size ?? 0), mimetype: item.metadata?.mimetype, cacheControl: item.metadata?.cacheControl });
    }
    if (data.length < 100) break;
  }
  return out;
}

const { data: buckets, error: bErr } = await src.storage.listBuckets();
if (bErr) stop(`cannot list Seoul's buckets: ${bErr.message}`);

let totalFiles = 0, totalBytes = 0, problems = 0;
for (const b of buckets) {
  const files = await listAll(src, b.id);
  const bytes = files.reduce((a, f) => a + f.size, 0);
  totalFiles += files.length; totalBytes += bytes;

  if (mode === "copy") {
    const { data: exists } = await dst.storage.getBucket(b.id);
    if (!exists) {
      const { error } = await dst.storage.createBucket(b.id, { public: b.public, fileSizeLimit: b.file_size_limit ?? undefined, allowedMimeTypes: b.allowed_mime_types ?? undefined });
      if (error) { console.error(`  bucket ${b.id}: ${error.message}`); problems++; continue; }
    }
    let done = 0;
    for (const f of files) {
      const { data: blob, error: dErr } = await src.storage.from(b.id).download(f.name);
      if (dErr) { console.error(`  read ${b.id}/${f.name}: ${dErr.message}`); problems++; continue; }
      const { error: uErr } = await dst.storage.from(b.id).upload(f.name, blob, { upsert: true, contentType: f.mimetype, cacheControl: f.cacheControl?.replace(/^max-age=/, "") });
      if (uErr) { console.error(`  write ${b.id}/${f.name}: ${uErr.message}`); problems++; continue; }
      done++;
    }
    console.log(`${b.id}: copied ${done}/${files.length} files`);
  } else if (mode === "verify") {
    let ok = 0;
    for (const f of files) {
      const { data: blob, error } = await dst.storage.from(b.id).download(f.name);
      if (error || !blob) { console.error(`  MISSING in Mumbai: ${b.id}/${f.name}`); problems++; continue; }
      if (blob.size !== f.size) { console.error(`  SIZE DIFFERS: ${b.id}/${f.name} Seoul ${f.size} Mumbai ${blob.size}`); problems++; continue; }
      ok++;
    }
    console.log(`${b.id}: ${ok}/${files.length} files present in Mumbai with the same size`);
  } else {
    console.log(`${b.id}: ${files.length} files, ${(bytes / 1048576).toFixed(1)} MB${b.public ? " (public)" : ""}`);
  }
}
console.log(`\n${mode.toUpperCase()}: ${totalFiles} files, ${(totalBytes / 1048576).toFixed(1)} MB in ${buckets.length} buckets` + (mode === "plan" ? "" : ` — ${problems} problem(s)`));
process.exit(problems ? 2 : 0);
