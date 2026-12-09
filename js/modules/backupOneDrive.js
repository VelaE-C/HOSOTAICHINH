// ============================================================
// backupOneDrive.js — Thẻ "Sao lưu OneDrive" trong tab Người dùng (chỉ Admin).
// Xem tình trạng sao lưu mỗi đêm, kết nối OneDrive lần đầu (hoặc khi hết hạn),
// và chạy sao lưu ngay khi cần. Mọi việc nặng nằm ở Edge Function onedrive-backup.
// ============================================================
import { supabase } from '../core/config.js';
import { toast } from '../core/utils.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const vnTime = (t) => (t ? new Date(t).toLocaleString('vi-VN', { hour12: false }) : '—');
const STATUS_VN = {
  running: '⏳ Đang chạy', done: '✅ Hoàn tất', done_with_errors: '⚠️ Xong, còn file lỗi',
  partial: '⏳ Đang làm dở, lượt sau làm tiếp', error: '❌ Lỗi',
};

async function call(action) {
  const { data, error } = await supabase.functions.invoke('onedrive-backup', { body: { action } });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch { /* giữ thông báo gốc */ }
    throw new Error(msg);
  }
  return data;
}

export function backupCardHtml() {
  return `
    <div style="display:flex;justify-content:space-between;margin:22px 0 8px;align-items:center">
      <div class="card-title" style="margin:0">Sao lưu OneDrive</div>
      <div style="display:flex;gap:6px">
        <button class="btn btn-secondary btn-sm" id="bkConnect">Kết nối OneDrive</button>
        <button class="btn btn-primary btn-sm" id="bkRun">Sao lưu ngay</button>
      </div>
    </div>
    <div class="card-sub" style="margin-bottom:8px">Mỗi đêm 00:00 tự chép toàn bộ file đính kèm sang OneDrive (thư mục theo Dự án → Đối tác → Hợp đồng → Đợt bill) và xuất số liệu các bảng ra CSV.</div>
    <div class="card" id="bkBody" style="padding:14px;font-size:13px">Đang tải…</div>`;
}

export function bindBackupCard(container) {
  const body = container.querySelector('#bkBody');
  if (!body) return;

  const load = async () => {
    try {
      const s = await call('status');
      const c = s.counts || {};
      const sum = s.last_summary || {};
      body.innerHTML = `
        <table style="width:100%"><tbody>
          <tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Kết nối</td><td>${s.connected ? '🟢 Đã kết nối' : '🔴 Chưa kết nối'} <span style="color:var(--gray4)">(gia hạn lần cuối ${vnTime(s.ms_token_updated_at)})</span></td></tr>
          <tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Lần chạy gần nhất</td><td>${vnTime(s.last_run_at)} · ${esc(STATUS_VN[s.last_status] || s.last_status || '—')}</td></tr>
          <tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Hoàn tất trọn lượt</td><td>${vnTime(s.last_full_pass_at)}</td></tr>
          <tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Đã sao lưu</td><td><b>${c.da_sao_luu ?? 0}</b> / ${c.tong_file_app ?? 0} file · ${c.dung_luong_mb ?? 0} MB${c.loi ? ` · <span style="color:var(--red)">${c.loi} file lỗi</span>` : ''}${c.da_xoa_tren_app ? ` · ${c.da_xoa_tren_app} file đã xóa trên app (giữ trong _Da xoa)` : ''}</td></tr>
          <tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Xuất số liệu</td><td>${esc(s.last_db_export_date || '—')}</td></tr>
          <tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Lượt gần nhất</td><td>tải lên ${sum.uploaded ?? 0} · chuyển ${sum.moved ?? 0} · còn lại ${sum.remaining ?? 0}</td></tr>
          ${s.last_error ? `<tr><td style="color:var(--gray5);padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">Lỗi</td><td style="color:var(--red)">${esc(s.last_error)}</td></tr>` : ''}
        </tbody></table>
        ${(s.errors || []).length ? `<details style="margin-top:8px"><summary>File lỗi (${s.errors.length})</summary>
          <div style="font-size:12px;max-height:180px;overflow:auto">${s.errors.map((e) => `<div>${esc(e.r2_path)} — ${esc(e.error)} (lần ${e.attempts})</div>`).join('')}</div></details>` : ''}`;
    } catch (e) {
      body.innerHTML = `<span style="color:var(--red)">⚠️ ${esc(e.message)}</span>`;
    }
  };

  container.querySelector('#bkConnect')?.addEventListener('click', async () => {
    try {
      const d = await call('connect-start');
      body.innerHTML = `
        <div style="font-size:14px;line-height:1.7">
          1. Mở <a href="${esc(d.verification_uri)}" target="_blank" rel="noopener">${esc(d.verification_uri)}</a><br>
          2. Nhập mã: <b style="font-size:20px;letter-spacing:2px">${esc(d.user_code)}</b><br>
          3. Đăng nhập tài khoản Microsoft chứa OneDrive cần sao lưu và bấm Chấp nhận.<br>
          <span style="color:var(--gray4)">Trang này tự kiểm tra mỗi 5 giây, mã hết hạn sau ${Math.round(d.expires_in / 60)} phút.</span>
        </div>`;
      const until = Date.now() + d.expires_in * 1000;
      const timer = setInterval(async () => {
        try {
          const r = await call('connect-poll');
          if (r.connected) {
            clearInterval(timer);
            toast(`Đã kết nối OneDrive ${r.owner ? 'của ' + r.owner : ''}${r.quota_gb ? ` (${r.quota_gb} GB)` : ''}`, 'success');
            load();
          } else if (!r.pending || Date.now() > until) {
            clearInterval(timer);
            body.innerHTML = `<span style="color:var(--red)">Kết nối không thành công: ${esc(r.error)}</span>`;
          }
        } catch (e) { clearInterval(timer); body.innerHTML = `<span style="color:var(--red)">⚠️ ${esc(e.message)}</span>`; }
      }, 5000);
    } catch (e) { toast(e.message, 'error'); }
  });

  container.querySelector('#bkRun')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true; btn.textContent = 'Đang sao lưu… (tối đa ~6 phút)';
    try {
      const r = await call('run');
      toast(r.skipped ? r.skipped : `Tải lên ${r.uploaded} file, chuyển ${r.moved}, lỗi ${r.failed}${r.remaining ? `, còn ${r.remaining} file — đêm nay làm tiếp` : ''}`, r.failed ? 'warning' : 'success');
    } catch (e) { toast(e.message, 'error'); }
    btn.disabled = false; btn.textContent = 'Sao lưu ngay';
    load();
  });

  load();
}
