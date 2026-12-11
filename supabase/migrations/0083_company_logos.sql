-- 0083 — Company logos are uploaded, not typed in.
--
-- A company's logo was a free-text "Logo URL" box. Nothing validated it, so a company could end up
-- with a website address instead of an image (Jamin Bazaar's is "www.jaminbazaar.in") and a broken
-- picture everywhere it is shown. This adds a public `branding` bucket with one folder per company:
--   branding/<org_id>/logo-<timestamp>.<png|jpg|webp>
-- `organizations.logo_url` still holds the public URL, so every place that already shows a logo
-- (company cards, the company page, the workspace switcher) needs no change. No existing row is touched.
--
-- Who may write a company's folder mirrors exactly who may already edit the company row
-- (`org_admin` on organizations): that company's own administrators, or platform staff who can
-- reach it. Reading is public — a logo appears on screens shown before anybody signs in.
-- Formats are limited to PNG, JPEG and WebP at 2 MB. SVG is deliberately excluded: an SVG can
-- carry script, and a public bucket would serve it from our storage domain.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('branding', 'branding', true, 2097152, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

-- The first path segment must be a company id the caller may edit. Fails closed: a malformed
-- folder name, an unknown company or no session all answer false.
create or replace function can_manage_company_branding(p_folder text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare v_org uuid;
begin
  if auth.uid() is null or p_folder is null or p_folder !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_org := p_folder::uuid;
  if not exists (select 1 from organizations where id = v_org) then return false; end if;
  return coalesce((v_org = current_org() and is_admin()) or platform_can_touch(v_org), false);
end $$;

revoke execute on function can_manage_company_branding(text) from public, anon;
grant execute on function can_manage_company_branding(text) to authenticated;

create policy "branding_read" on storage.objects for select
  using (bucket_id = 'branding');
create policy "branding_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'branding' and can_manage_company_branding((storage.foldername(name))[1]));
create policy "branding_update" on storage.objects for update to authenticated
  using (bucket_id = 'branding' and can_manage_company_branding((storage.foldername(name))[1]))
  with check (bucket_id = 'branding' and can_manage_company_branding((storage.foldername(name))[1]));
create policy "branding_delete" on storage.objects for delete to authenticated
  using (bucket_id = 'branding' and can_manage_company_branding((storage.foldername(name))[1]));
