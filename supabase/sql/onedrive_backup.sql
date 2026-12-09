-- =====================================================================
-- SAO LƯU ONEDRIVE – BẢNG THEO DÕI + LỊCH CHẠY MỖI ĐÊM
-- Chạy MỘT LẦN trong Supabase → SQL Editor, SAU KHI đã deploy hàm onedrive-backup.
-- Không đụng bảng nào của app; chỉ tạo 2 bảng riêng + 1 hàm đếm + 1 lịch cron.
--
-- TRƯỚC KHI CHẠY: thay <CHUOI_BI_MAT> ở bước 4 bằng đúng chuỗi đã đặt cho
-- secret BACKUP_CRON_SECRET của Edge Function.
-- =====================================================================

-- 1. Trạng thái chung (1 dòng duy nhất). Có chứa mã kết nối OneDrive →
--    bật RLS, KHÔNG tạo policy: chỉ hàm chạy bằng service role đọc/ghi được.
create table if not exists public.onedrive_backup_state (
  id                  int primary key default 1 check (id = 1),
  root_folder         text not null default 'VELA_HSTC',
  ms_refresh_token    text,
  ms_token_updated_at timestamptz,
  device_code         text,
  device_expires_at   timestamptz,
  last_run_at         timestamptz,
  last_status         text,
  last_error          text,
  last_summary        jsonb,
  last_full_pass_at   timestamptz,
  last_db_export_date date,
  last_index_date     date
);
insert into public.onedrive_backup_state (id) values (1) on conflict (id) do nothing;

-- 2. Từng file đã sao lưu (khóa = id file đính kèm trong app)
create table if not exists public.onedrive_backup_files (
  attachment_id    uuid primary key,
  r2_path          text,
  folder           text,
  onedrive_path    text,
  onedrive_item_id text,
  size_kb          numeric,
  status           text not null default 'ok',   -- ok | error | deleted_in_app
  error            text,
  attempts         int not null default 0,
  synced_at        timestamptz
);
create index if not exists onedrive_backup_files_status_idx on public.onedrive_backup_files (status);

alter table public.onedrive_backup_state enable row level security;
alter table public.onedrive_backup_files enable row level security;
revoke all on public.onedrive_backup_state from anon, authenticated;
revoke all on public.onedrive_backup_files from anon, authenticated;

-- 3. Hàm đếm cho màn hình trạng thái
create or replace function public.fn_onedrive_backup_counts()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'tong_file_app',   (select count(*) from public.attachments),
    'da_sao_luu',      (select count(*) from public.onedrive_backup_files where status = 'ok'),
    'loi',             (select count(*) from public.onedrive_backup_files where status = 'error'),
    'da_xoa_tren_app', (select count(*) from public.onedrive_backup_files where status = 'deleted_in_app'),
    'dung_luong_mb',   (select round(coalesce(sum(size_kb), 0) / 1024.0) from public.onedrive_backup_files where status = 'ok')
  )
$$;
revoke all on function public.fn_onedrive_backup_counts() from public, anon, authenticated;
grant execute on function public.fn_onedrive_backup_counts() to service_role;

-- 4. Lịch chạy: 00:00 → 04:50 giờ VN (= 17:00 → 21:50 UTC), mỗi 10 phút.
--    Lượt 00:00 làm phần chính; các lượt sau chỉ làm tiếp nếu còn dở
--    (lần đầu ~3 GB cần nhiều lượt), xong rồi thì thoát ngay, gần như không tốn gì.
select vault.create_secret('<CHUOI_BI_MAT>', 'onedrive_backup_cron_secret')
where not exists (select 1 from vault.secrets where name = 'onedrive_backup_cron_secret');

select cron.unschedule('onedrive-backup-nightly')
where exists (select 1 from cron.job where jobname = 'onedrive-backup-nightly');

select cron.schedule(
  'onedrive-backup-nightly',
  '*/10 17-21 * * *',
  $job$
  select net.http_post(
    url     := 'https://gvhwjemqarnevatwuktq.supabase.co/functions/v1/onedrive-backup',
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'x-backup-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'onedrive_backup_cron_secret')),
    body    := '{"action":"run"}'::jsonb,
    timeout_milliseconds := 400000
  );
  $job$
);

-- Kiểm tra:
select jobname, schedule, active from cron.job where jobname = 'onedrive-backup-nightly';
select * from public.fn_onedrive_backup_counts();
