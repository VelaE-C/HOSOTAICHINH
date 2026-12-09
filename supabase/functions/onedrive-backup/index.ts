// ============================================================
// EDGE FUNCTION: onedrive-backup
// Sao lưu mỗi đêm toàn bộ file đính kèm của app (đang nằm trên Cloudflare R2)
// sang OneDrive, xếp thư mục theo Dự án → Đối tác → Hợp đồng → Đợt bill,
// kèm bản xuất số liệu (CSV) các bảng chính để phòng Supabase/R2 gặp sự cố.
//
// Cách gọi (POST, body JSON {action}):
//   run            — pg_cron gọi lúc 00:00 và mỗi 10 phút tới 04:50 (giờ VN).
//                    Mỗi lần chạy tối đa ~5,5 phút, làm tiếp chỗ còn dở.
//   status         — Admin xem tình trạng (màn Người dùng → Sao lưu OneDrive)
//   connect-start  — Admin bắt đầu kết nối OneDrive (mã đăng nhập thiết bị)
//   connect-poll   — Admin hoàn tất kết nối sau khi nhập mã trên microsoft.com/devicelogin
//
// Quyền: header x-backup-secret khớp BACKUP_CRON_SECRET (pg_cron), HOẶC
//        JWT của người dùng có vai trò Admin. Deploy với verify_jwt = false
//        (hàm tự kiểm tra như trên).
//
// Secret cần có (Edge Functions → Secrets):
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET  (đã có sẵn cho r2-storage)
//   MS_CLIENT_ID          — Application (client) ID của ứng dụng đăng ký trên Azure
//   BACKUP_CRON_SECRET    — chuỗi ngẫu nhiên, trùng với secret trong Vault
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY  (Supabase tự cấp)
//
// Chỉ ĐỌC dữ liệu app; chỉ GHI vào 2 bảng riêng của nó:
//   onedrive_backup_state, onedrive_backup_files
// Không bao giờ xóa file trên OneDrive: file bị xóa trên app được CHUYỂN vào _Da xoa.
// ============================================================
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";
import { AwsClient } from "npm:aws4fetch@1.0.17";

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const ANON_KEY = env("SUPABASE_ANON_KEY");
const MS_CLIENT_ID = env("MS_CLIENT_ID");
const CRON_SECRET = env("BACKUP_CRON_SECRET");
const R2_ENDPOINT = `https://${env("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`;
const R2_BUCKET = env("R2_BUCKET");

const MS_AUTH = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const MS_SCOPE = "Files.ReadWrite offline_access";
const GRAPH = "https://graph.microsoft.com/v1.0";
const TIME_BUDGET_MS = 330_000; // dừng nhận việc mới sau 5,5 phút (giới hạn hàm ~400 giây)
const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024; // <= 4 MB: PUT một lần
const CHUNK = 320 * 1024 * 32; // 10 MiB, bội số 320 KiB theo yêu cầu của OneDrive
const MAX_FILE_BYTES = 150 * 1024 * 1024; // file > 150 MB: bỏ qua, ghi lỗi để xử lý tay
const MAX_ATTEMPTS = 5;
const EXPORT_TABLES = [
  "projects", "partners", "contracts", "bills", "approval_logs", "approval_assignments",
  "attachments", "to_trinh_chu_truong", "contract_budget_lines", "bill_budget_lines",
  "budget_revisions", "budget_revision_lines", "budget_categories", "owner_progress_claims",
  "revenue_contracts", "bctc_revisions", "bctc_lines", "users", "user_roles",
  "project_role_assignments", "document_templates", "template_steps",
];

const r2 = new AwsClient({
  accessKeyId: env("R2_ACCESS_KEY_ID"),
  secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
  service: "s3",
  region: "auto",
});

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-backup-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// ---------------- tiện ích tên/đường dẫn ----------------
// OneDrive cấm: " * : < > ? / \ | và tên kết thúc bằng dấu chấm/khoảng trắng
const clean = (s: unknown, fallback = "_") => {
  const t = String(s ?? "").replace(/["*:<>?/\\|]/g, "_").replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  return (t || fallback).slice(0, 120);
};
const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const vnToday = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows: Record<string, unknown>[]) => {
  if (!rows.length) return "﻿";
  const cols = Array.from(rows.reduce((set, r) => { Object.keys(r).forEach((k) => set.add(k)); return set; }, new Set<string>()));
  return "﻿" + [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\r\n");
};

// ---------------- Microsoft Graph ----------------
class Graph {
  token = "";
  constructor(private db: SupabaseClient) {}

  async init() {
    const { data: st } = await this.db.from("onedrive_backup_state").select("ms_refresh_token").eq("id", 1).single();
    if (!st?.ms_refresh_token) throw new Error("Chưa kết nối OneDrive (vào Người dùng → Sao lưu OneDrive → Kết nối).");
    const res = await fetch(`${MS_AUTH}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: MS_CLIENT_ID, grant_type: "refresh_token", refresh_token: st.ms_refresh_token, scope: MS_SCOPE }),
    });
    const t = await res.json();
    if (!res.ok) throw new Error(`Không lấy được quyền OneDrive (cần kết nối lại): ${t.error_description || t.error}`);
    this.token = t.access_token;
    // Microsoft xoay vòng refresh token — luôn lưu bản mới nhất
    if (t.refresh_token) {
      await this.db.from("onedrive_backup_state").update({ ms_refresh_token: t.refresh_token, ms_token_updated_at: new Date().toISOString() }).eq("id", 1);
    }
  }

  async call(method: string, url: string, body?: BodyInit | null, headers: Record<string, string> = {}, retry = 3): Promise<Response> {
    for (let i = 0; ; i++) {
      const res = await fetch(url.startsWith("http") ? url : GRAPH + url, {
        method, body, headers: { Authorization: `Bearer ${this.token}`, ...headers },
      });
      if ((res.status === 429 || res.status >= 500) && i < retry) {
        const wait = Number(res.headers.get("Retry-After") || 2 ** i) * 1000;
        await new Promise((r) => setTimeout(r, Math.min(wait, 20_000)));
        continue;
      }
      return res;
    }
  }

  private folders = new Set<string>();
  // Tạo chuỗi thư mục (bỏ qua nếu đã có)
  async ensureFolder(path: string) {
    if (!path || this.folders.has(path)) return;
    const parts = path.split("/");
    let cur = "";
    for (const name of parts) {
      const parent = cur;
      cur = cur ? `${cur}/${name}` : name;
      if (this.folders.has(cur)) continue;
      const url = parent ? `/me/drive/root:/${encPath(parent)}:/children` : `/me/drive/root/children`;
      const res = await this.call("POST", url, JSON.stringify({ name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }), { "Content-Type": "application/json" });
      if (!res.ok && res.status !== 409) throw new Error(`Không tạo được thư mục ${cur}: ${res.status} ${await res.text()}`);
      if (res.body) await res.body.cancel?.();
      this.folders.add(cur);
    }
  }

  // Tải nội dung lên; conflict=rename để không ghi đè file trùng tên. Trả về {id, path}
  async upload(folder: string, name: string, data: Uint8Array, conflict: "rename" | "replace" = "rename") {
    await this.ensureFolder(folder);
    const target = `${folder}/${name}`;
    let item: any;
    if (data.byteLength <= SIMPLE_UPLOAD_MAX) {
      const res = await this.call("PUT", `/me/drive/root:/${encPath(target)}:/content?@microsoft.graph.conflictBehavior=${conflict}`, data as unknown as BodyInit, { "Content-Type": "application/octet-stream" });
      if (!res.ok) throw new Error(`Upload lỗi ${res.status}: ${await res.text()}`);
      item = await res.json();
    } else {
      const s = await this.call("POST", `/me/drive/root:/${encPath(target)}:/createUploadSession`,
        JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": conflict } }), { "Content-Type": "application/json" });
      if (!s.ok) throw new Error(`Mở phiên upload lỗi ${s.status}: ${await s.text()}`);
      const { uploadUrl } = await s.json();
      for (let start = 0; start < data.byteLength; start += CHUNK) {
        const end = Math.min(start + CHUNK, data.byteLength);
        // uploadUrl đã ký sẵn — KHÔNG gửi Authorization
        const res = await fetch(uploadUrl, {
          method: "PUT", body: data.subarray(start, end) as unknown as BodyInit,
          headers: { "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}` },
        });
        if (!res.ok && res.status !== 202) throw new Error(`Upload phần ${start}-${end} lỗi ${res.status}: ${await res.text()}`);
        if (end === data.byteLength) item = await res.json(); else await res.body?.cancel();
      }
    }
    const parentPath = String(item?.parentReference?.path || "").replace(/^\/drive\/root:\/?/, "");
    return { id: item.id as string, path: decodeURIComponent(parentPath ? `${parentPath}/${item.name}` : item.name) };
  }

  // Chuyển file sang thư mục khác (giữ tên; trùng tên thì OneDrive tự đổi)
  async move(itemId: string, folder: string) {
    await this.ensureFolder(folder);
    const res = await this.call("PATCH", `/me/drive/items/${itemId}?@microsoft.graph.conflictBehavior=rename`,
      JSON.stringify({ parentReference: { path: `/drive/root:/${folder}` } }), { "Content-Type": "application/json" });
    if (!res.ok) throw new Error(`Chuyển file lỗi ${res.status}: ${await res.text()}`);
    const item = await res.json();
    return `${folder}/${item.name}`;
  }
}

// ---------------- đọc dữ liệu app (phân trang 1000 dòng) ----------------
async function selectAll(db: SupabaseClient, table: string, columns = "*") {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(columns).range(from, from + 999);
    if (error) throw new Error(`Đọc ${table} lỗi: ${error.message}`);
    out.push(...(data as unknown as Record<string, unknown>[]));
    if (!data || data.length < 1000) return out;
  }
}

// Đường dẫn thư mục đích của từng file đính kèm — theo đúng cấu trúc app
async function buildDesired(db: SupabaseClient, root: string) {
  const [att, projects, partners, contracts, bills, totrinh] = await Promise.all([
    selectAll(db, "attachments", "id, owner_type, owner_id, file_name, file_url, file_size_kb, uploaded_at"),
    selectAll(db, "projects", "id, code"),
    selectAll(db, "partners", "id, name"),
    selectAll(db, "contracts", "id, project_id, partner_id, doc_number, parent_contract_id"),
    selectAll(db, "bills", "id, project_id, partner_id, contract_id, doc_number, period_no"),
    selectAll(db, "to_trinh_chu_truong", "id, project_id, doc_number"),
  ]);
  const by = (rows: Record<string, unknown>[]) => new Map(rows.map((r) => [r.id as string, r as any]));
  const P = by(projects), PA = by(partners), C = by(contracts), B = by(bills), T = by(totrinh);
  // Phụ lục HĐ nằm chung thư mục hợp đồng gốc
  const rootContract = (c: any) => { let x = c; for (let i = 0; i < 5 && x?.parent_contract_id && C.get(x.parent_contract_id); i++) x = C.get(x.parent_contract_id); return x; };

  return att.map((a: any) => {
    let folder = `${root}/_Khong ro`, project = "", partner = "", doc = "", period: number | null = null;
    if (a.owner_type === "contract" && C.get(a.owner_id)) {
      const c = C.get(a.owner_id), rc = rootContract(c);
      project = P.get(c.project_id)?.code ?? ""; partner = PA.get(c.partner_id)?.name ?? ""; doc = c.doc_number;
      const sub = rc.id === c.id ? "00_Hop dong" : `00_Hop dong/${clean(c.doc_number)}`;
      folder = `${root}/${clean(project)}/${clean(partner)}/${clean(rc.doc_number)}/${sub}`;
    } else if (a.owner_type === "bill" && B.get(a.owner_id)) {
      const b = B.get(a.owner_id), c = b.contract_id ? rootContract(C.get(b.contract_id)) : null;
      project = P.get(b.project_id)?.code ?? ""; partner = PA.get(b.partner_id)?.name ?? ""; doc = b.doc_number; period = b.period_no;
      const hd = c ? clean(c.doc_number) : "_Chua gan HD";
      folder = `${root}/${clean(project)}/${clean(partner)}/${hd}/Dot ${String(b.period_no).padStart(2, "0")}`;
    } else if (a.owner_type === "totrinh" && T.get(a.owner_id)) {
      const t = T.get(a.owner_id);
      project = P.get(t.project_id)?.code ?? ""; doc = t.doc_number;
      folder = `${root}/${clean(project)}/_To trinh/${clean(t.doc_number)}`;
    } else if (a.owner_type === "bctc") {
      folder = `${root}/_Bao cao tai chinh`;
    }
    return { ...a, folder, project, partner, doc, period };
  });
}

async function readSource(db: SupabaseClient, path: string): Promise<Uint8Array> {
  const res = await r2.fetch(`${R2_ENDPOINT}/${R2_BUCKET}/${encPath(path)}`, { method: "GET" });
  if (res.ok) return new Uint8Array(await res.arrayBuffer());
  await res.body?.cancel();
  // File cũ trước khi chuyển sang R2 có thể còn ở Supabase Storage
  const { data, error } = await db.storage.from("attachments").download(path);
  if (data) return new Uint8Array(await data.arrayBuffer());
  throw new Error(`Không đọc được file nguồn (R2 ${res.status}${error ? `, Storage: ${error.message}` : ""})`);
}

// ---------------- việc chính ----------------
async function run(db: SupabaseClient) {
  const started = Date.now();
  const timeLeft = () => TIME_BUDGET_MS - (Date.now() - started);
  const { data: st } = await db.from("onedrive_backup_state").select("*").eq("id", 1).single();
  // Lần chạy trước còn đang chạy (chưa quá 8 phút) → bỏ lượt này, tránh chạy chồng
  if (st?.last_status === "running" && st?.last_run_at && Date.now() - new Date(st.last_run_at).getTime() < 8 * 60_000) {
    return { skipped: "Lần chạy trước chưa xong" };
  }
  const root = clean(st?.root_folder || "VELA_HSTC");
  const g = new Graph(db); await g.init();
  const sum = { exported: 0, uploaded: 0, moved: 0, archived: 0, failed: 0, remaining: 0, index: false };
  await db.from("onedrive_backup_state").update({ last_run_at: new Date().toISOString(), last_status: "running", last_error: null }).eq("id", 1);

  // 1) Bản xuất số liệu mỗi ngày một lần
  const today = vnToday();
  if (st?.last_db_export_date !== today) {
    for (const t of EXPORT_TABLES) {
      try {
        const rows = await selectAll(db, t);
        await g.upload(`${root}/_Du lieu/${today}`, `${t}.csv`, new TextEncoder().encode(toCsv(rows)), "replace");
        sum.exported++;
      } catch (e) { console.error(`export ${t}:`, (e as Error).message); }
    }
    await db.from("onedrive_backup_state").update({ last_db_export_date: today }).eq("id", 1);
  }

  // 2) Đối chiếu file đính kèm
  const desired = await buildDesired(db, root);
  const done = new Map((await selectAll(db, "onedrive_backup_files")).map((r: any) => [r.attachment_id, r]));
  const want = new Set(desired.map((d: any) => d.id));
  let changed = false;

  // 2a) Tải lên file mới / file lỗi lần trước (file nhỏ trước, cũ trước)
  const todo = desired.filter((d: any) => { const r = done.get(d.id); return !r || (r.status === "error" && (r.attempts ?? 0) < MAX_ATTEMPTS); })
    .sort((a: any, b: any) => String(a.uploaded_at).localeCompare(String(b.uploaded_at)));
  for (const d of todo) {
    if (timeLeft() < 30_000) { sum.remaining++; continue; }
    const prev = done.get(d.id);
    try {
      if ((d.file_size_kb ?? 0) * 1024 > MAX_FILE_BYTES) throw new Error(`File > ${MAX_FILE_BYTES / 1048576} MB, cần chép tay`);
      const data = await readSource(db, d.file_url);
      const up = await g.upload(d.folder, clean(d.file_name, "file"), data);
      await db.from("onedrive_backup_files").upsert({
        attachment_id: d.id, r2_path: d.file_url, onedrive_path: up.path, onedrive_item_id: up.id, folder: d.folder,
        size_kb: d.file_size_kb, status: "ok", error: null, attempts: (prev?.attempts ?? 0) + 1, synced_at: new Date().toISOString(),
      });
      sum.uploaded++; changed = true;
    } catch (e) {
      await db.from("onedrive_backup_files").upsert({
        attachment_id: d.id, r2_path: d.file_url, folder: d.folder, size_kb: d.file_size_kb,
        status: "error", error: (e as Error).message.slice(0, 500), attempts: (prev?.attempts ?? 0) + 1, synced_at: new Date().toISOString(),
      });
      sum.failed++;
    }
  }

  // 2b) Hồ sơ đổi số hiệu / đổi đối tác → chuyển file sang thư mục mới
  for (const d of desired) {
    const r: any = done.get(d.id);
    if (!r || r.status !== "ok" || !r.onedrive_item_id || r.folder === d.folder) continue;
    if (timeLeft() < 20_000) { sum.remaining++; continue; }
    try {
      const path = await g.move(r.onedrive_item_id, d.folder);
      await db.from("onedrive_backup_files").update({ folder: d.folder, onedrive_path: path, synced_at: new Date().toISOString() }).eq("attachment_id", d.id);
      sum.moved++; changed = true;
    } catch (e) { console.error("move:", (e as Error).message); }
  }

  // 2c) File đã bị xóa trên app → chuyển vào _Da xoa (không xóa)
  for (const [id, r] of done as Map<string, any>) {
    if (want.has(id) || r.status !== "ok" || !r.onedrive_item_id) continue;
    if (timeLeft() < 15_000) { sum.remaining++; continue; }
    try {
      const rel = String(r.folder || "").replace(new RegExp(`^${root}/?`), "");
      const path = await g.move(r.onedrive_item_id, `${root}/_Da xoa/${rel}`.replace(/\/$/, ""));
      await db.from("onedrive_backup_files").update({ status: "deleted_in_app", onedrive_path: path, synced_at: new Date().toISOString() }).eq("attachment_id", id);
      sum.archived++; changed = true;
    } catch (e) { console.error("archive:", (e as Error).message); }
  }

  // 3) Danh mục file — cầu nối giữa số liệu Supabase và file trên OneDrive
  const needIndex = changed || st?.last_index_date !== today;
  if (needIndex && timeLeft() > 10_000) {
    const rows = await selectAll(db, "onedrive_backup_files");
    const R = new Map(rows.map((r: any) => [r.attachment_id, r]));
    const idx = desired.map((d: any) => {
      const r: any = R.get(d.id) || {};
      return {
        attachment_id: d.id, du_an: d.project, loai_ho_so: d.owner_type, ma_ho_so: d.owner_id, so_ho_so: d.doc, dot: d.period,
        doi_tac: d.partner, ten_file: d.file_name, dung_luong_kb: d.file_size_kb, ngay_tai_len: d.uploaded_at,
        duong_dan_onedrive: r.onedrive_path || "", trang_thai: r.status || "chua_sao_luu", loi: r.error || "", ngay_sao_luu: r.synced_at || "",
      };
    });
    rows.filter((r: any) => r.status === "deleted_in_app").forEach((r: any) =>
      idx.push({ attachment_id: r.attachment_id, du_an: "", loai_ho_so: "", ma_ho_so: "", so_ho_so: "", dot: null, doi_tac: "", ten_file: "", dung_luong_kb: r.size_kb, ngay_tai_len: "", duong_dan_onedrive: r.onedrive_path, trang_thai: "da_xoa_tren_app", loi: "", ngay_sao_luu: r.synced_at }));
    await g.upload(`${root}/_index`, "danh_muc_file.csv", new TextEncoder().encode(toCsv(idx)), "replace");
    sum.index = true;
    await db.from("onedrive_backup_state").update({ last_index_date: today }).eq("id", 1);
  }

  const complete = sum.remaining === 0;
  await db.from("onedrive_backup_state").update({
    last_status: complete ? (sum.failed ? "done_with_errors" : "done") : "partial",
    last_summary: sum, ...(complete ? { last_full_pass_at: new Date().toISOString() } : {}),
  }).eq("id", 1);
  return sum;
}

// ---------------- kết nối OneDrive (device code) ----------------
async function connectStart(db: SupabaseClient) {
  if (!MS_CLIENT_ID) throw new Error("Thiếu secret MS_CLIENT_ID");
  const res = await fetch(`${MS_AUTH}/devicecode`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: MS_CLIENT_ID, scope: MS_SCOPE }),
  });
  const d = await res.json();
  if (!res.ok) throw new Error(d.error_description || d.error);
  await db.from("onedrive_backup_state").update({ device_code: d.device_code, device_expires_at: new Date(Date.now() + d.expires_in * 1000).toISOString() }).eq("id", 1);
  return { user_code: d.user_code, verification_uri: d.verification_uri, expires_in: d.expires_in };
}

async function connectPoll(db: SupabaseClient) {
  const { data: st } = await db.from("onedrive_backup_state").select("device_code, root_folder").eq("id", 1).single();
  if (!st?.device_code) throw new Error("Chưa bấm Kết nối");
  const res = await fetch(`${MS_AUTH}/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: MS_CLIENT_ID, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: st.device_code }),
  });
  const t = await res.json();
  if (!res.ok) return { connected: false, pending: t.error === "authorization_pending" || t.error === "slow_down", error: t.error_description || t.error };
  await db.from("onedrive_backup_state").update({ ms_refresh_token: t.refresh_token, ms_token_updated_at: new Date().toISOString(), device_code: null, device_expires_at: null }).eq("id", 1);
  const me = await (await fetch(`${GRAPH}/me/drive`, { headers: { Authorization: `Bearer ${t.access_token}` } })).json();
  return { connected: true, owner: me?.owner?.user?.displayName ?? "", quota_gb: me?.quota ? Math.round(me.quota.total / 1e9) : null };
}

async function status(db: SupabaseClient) {
  const { data: st } = await db.from("onedrive_backup_state")
    .select("root_folder, ms_token_updated_at, last_run_at, last_status, last_error, last_summary, last_full_pass_at, last_db_export_date").eq("id", 1).single();
  const { data: counts } = await db.rpc("fn_onedrive_backup_counts");
  const { data: errors } = await db.from("onedrive_backup_files").select("r2_path, error, attempts").eq("status", "error").order("synced_at", { ascending: false }).limit(20);
  const { data: conn } = await db.from("onedrive_backup_state").select("ms_refresh_token").eq("id", 1).single();
  return { ...st, connected: !!conn?.ms_refresh_token, counts, errors };
}

// ---------------- cổng vào ----------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
  let action = "status";
  try { action = (await req.json())?.action ?? "status"; } catch { /* body rỗng */ }

  // Kiểm tra quyền
  const viaCron = !!CRON_SECRET && req.headers.get("x-backup-secret") === CRON_SECRET;
  if (!viaCron) {
    const auth = req.headers.get("Authorization") ?? "";
    const userDb = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: isAdmin } = await userDb.rpc("has_role", { p_role: "Admin" });
    if (isAdmin !== true) return json({ error: "Chỉ Admin hoặc lịch chạy tự động mới được gọi" }, 403);
  }

  try {
    if (action === "run") return json(await run(db));
    if (action === "status") return json(await status(db));
    if (action === "connect-start") return json(await connectStart(db));
    if (action === "connect-poll") return json(await connectPoll(db));
    return json({ error: "action không hợp lệ" }, 400);
  } catch (e) {
    const msg = (e as Error).message;
    await db.from("onedrive_backup_state").update({ last_status: "error", last_error: msg.slice(0, 1000) }).eq("id", 1);
    return json({ error: msg }, 500);
  }
});
