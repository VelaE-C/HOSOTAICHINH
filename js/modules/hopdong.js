// ============================================================
// hopdong.js — Module Hợp đồng đầu vào (NTP/NCC)
// ============================================================
import { supabase } from '../core/config.js';
import { fmt, toast, loading, statusBadge, wireMoneyInputs, parseMoneyInput, formatMoneyInput, pushModalHistory, popModalHistory, normalizeSearchText, paginationHtml, wirePagination, PAGE_SIZE, IS_MOBILE, searchSelectHtml, initSearchSelect, setSearchSelectValue, statusText } from '../core/utils.js';
import { loadApprovalState, railHtml, timelineHtml, wireTimelineAttachments, actionFooterHtml, wireActions, resolveDefaultTemplates, loadStepPreview } from '../core/approvalUI.js';
import { renderAttachments, renderFilePicker, uploadStagedFiles } from '../core/attachments.js';
import { makeSorter } from '../core/tableSort.js';
import { exportListExcel } from './bctcExport.js'; // hàm xuất Excel dùng chung — cùng bộ màu/font với file BCTC

let VIEW_PROJECT = 'ALL';
let VIEW_PAGE = 1;

// Đối tác dùng chung cho ô gõ-tìm ở cả 2 form (Tạo mới / Sửa)
const partnerLabelFn = (p) => p.name;
const partnerSubFn = (p) => `(MST ${p.mst})`;

// Danh sách "Loại hợp đồng" mới — mỗi lựa chọn map thẳng 1-1 với mã trong số hợp đồng
// (NTP/NCC/ĐTC/Khác). Đã đổi từ nguồn cũ (theo loại Đối tác cố định) sang lấy theo
// chính hợp đồng đang tạo — vì 1 đối tác có thể làm nhiều vai trò khác nhau tùy hợp đồng.
const CONTRACT_TYPES = ['Hợp đồng thầu phụ', 'Hợp đồng Nhà cung cấp', 'Hợp đồng Đội thi công', 'Hợp đồng dịch vụ khác'];

// Tách số thứ tự PLHĐ (VD "01") từ cuối doc_number dạng "...HĐTB/VELA-X/PLHD01"
// — trigger sinh số đã có sẵn hậu tố này, chỉ cần bóc ra hiển thị rõ ràng hơn.
function plhdSeqLabel(docNumber) {
  const m = (docNumber || '').match(/PLHD(\d+)$/);
  return m ? `PLHĐ số ${m[1]}` : '—';
}

// Chống vỡ giao diện khi người dùng gõ dấu < > " ' vào ô nội dung tự do.
// Bắt buộc dùng cho thuộc tính title="..." — chỉ một dấu nháy kép trong nội dung
// hợp đồng là đủ làm hỏng cả dòng HTML.
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

// Rút gọn cho tooltip trong bảng danh sách
function shorten(s, n = 180) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

export async function render(container, user) {
  container.innerHTML = `<div class="empty-note">Đang tải…</div>`;

  const [{ data: projects }, { data: contracts, error }] = await Promise.all([
    supabase.from('projects').select('id, code, name').order('code'),
    (VIEW_PROJECT !== 'ALL'
      ? supabase.from('contracts').select('id, doc_number, contract_type, value, status, current_step, to_trinh_id, project_id, created_at, last_activity_at, scope_summary, partners(name), projects(name, code)').eq('project_id', VIEW_PROJECT)
      : supabase.from('contracts').select('id, doc_number, contract_type, value, status, current_step, to_trinh_id, project_id, created_at, last_activity_at, scope_summary, partners(name), projects(name, code)')
    ).neq('status', 'cancelled').order('last_activity_at', { ascending: false, nullsFirst: false }),
  ]);

  if (error) {
    container.innerHTML = `<div class="empty-note">⚠️ Lỗi tải dữ liệu: ${error.message}</div>`;
    return;
  }

  // Ưu tiên: chưa xong (khác 'active') lên trước, trong nhóm thì TÁC VỤ MỚI NHẤT
  // trước — mốc là lần duyệt/trả về/ý kiến gần nhất, không phải ngày tạo. Hồ sơ
  // chưa ai đụng tới thì lấy thời điểm trình.
  const actTime = (x) => new Date(x.last_activity_at || x.created_at).getTime();
  const sorted = [...(contracts || [])].sort((a, b) => {
    const ad = a.status === 'active' ? 1 : 0;
    const bd = b.status === 'active' ? 1 : 0;
    if (ad !== bd) return ad - bd;
    return actTime(b) - actTime(a);
  });

  // Ai đang đứng duyệt ở BƯỚC HIỆN TẠI của từng hồ sơ đang chạy — một truy vấn gộp
  // cho cả danh sách, không lặp từng dòng.
  // ⚠️ PHẢI ghi rõ users!user_id: approval_assignments có HAI khoá ngoại trỏ về users
  // (user_id và acted_by_admin_id). Viết users(full_name) là nhập nhằng -> PostgREST
  // trả lỗi -> data null -> cột trống mà không ai biết vì lỗi bị nuốt.
  const approversByDoc = {};
  const pendingIds = (contracts || []).filter((c) => c.status === 'pending').map((c) => c.id);
  if (pendingIds.length) {
    const { data: assigns, error: assignErr } = await supabase
      .from('approval_assignments')
      .select('document_id, step_no, user_id, users!user_id(full_name)')
      .eq('document_type', 'contract')
      .eq('status', 'pending')
      .in('document_id', pendingIds);
    if (assignErr) console.error('Lỗi tải người duyệt (hợp đồng):', assignErr);
    const stepById = Object.fromEntries((contracts || []).map((c) => [c.id, c.current_step]));
    (assigns || []).forEach((a) => {
      if (a.step_no !== stepById[a.document_id]) return;  // bỏ qua các bước đã qua
      (approversByDoc[a.document_id] ||= []).push(a.users?.full_name || '—');
    });
  }

  container.innerHTML = `
    <div style="display:flex;${IS_MOBILE ? 'flex-direction:column;align-items:stretch' : 'justify-content:space-between;flex-wrap:wrap'};margin-bottom:12px;gap:10px">
      <div style="display:flex;gap:8px;${IS_MOBILE ? 'flex-direction:column' : 'flex-wrap:wrap'}">
        <select class="btn btn-secondary" id="projFilter" style="${IS_MOBILE ? 'width:100%;max-width:100%;box-sizing:border-box' : ''}">
          <option value="ALL" ${VIEW_PROJECT === 'ALL' ? 'selected' : ''}>Tất cả dự án</option>
          ${(projects || []).map((p) => `<option value="${p.id}" ${VIEW_PROJECT === p.id ? 'selected' : ''}>${p.code} — ${p.name}</option>`).join('')}
        </select>
        <input type="text" class="form-input" id="partnerFilter" placeholder="🔎 Lọc theo Đối tác/NCC hoặc nội dung hợp đồng..." style="${IS_MOBILE ? 'width:100%;max-width:100%;box-sizing:border-box' : 'min-width:300px'}">
      </div>
      <div style="display:flex;gap:8px;${IS_MOBILE ? 'flex-direction:column' : ''}">
        <button class="btn btn-secondary" id="btnExport" style="${IS_MOBILE ? 'width:100%;max-width:100%;box-sizing:border-box' : 'white-space:nowrap'}" title="Xuất ra Excel đúng danh sách đang thấy (theo bộ lọc và thứ tự đang sắp)">📊 Xuất Excel</button>
        <button class="btn btn-primary" id="btnNew" style="${IS_MOBILE ? 'width:100%;max-width:100%;box-sizing:border-box' : ''}">+ Trình hợp đồng mới</button>
      </div>
    </div>
    <div class="card" style="padding:0;overflow:hidden">
      <div style="overflow-x:auto"><table><thead><tr>${IS_MOBILE ? '<th>Dự án</th><th>Đối tác / Nội dung</th><th>Giá trị</th>' : '<th>Dự án</th><th>Số hồ sơ</th><th>Đối tác</th><th>Nội dung</th><th>Loại</th><th>Giá trị</th><th>Trạng thái</th><th>Người duyệt</th>'}</tr></thead><tbody id="contractTbody"></tbody></table></div>
      <div id="contractPagination"></div>
    </div>`;

  let currentList = sorted;

  // ---- Sắp xếp theo cột: bấm vào tiêu đề để xếp tăng/giảm ----------------
  // ⚠️ Thứ tự các cột ở đây PHẢI khớp đúng với thứ tự <th> ở trên, và phải
  //    khớp cả ở hai nhánh IS_MOBILE (điện thoại 3 cột, máy tính 8 cột).
  // ⚠️ Sắp xếp chạy trên TOÀN BỘ danh sách rồi mới cắt trang — xem phần
  //    giải thích đầu file js/core/tableSort.js.
  const SORT_COLS = IS_MOBILE
    ? [
        { get: (c) => c.projects?.code },
        { get: (c) => c.partners?.name },
        { get: (c) => Number(c.value) },
      ]
    : [
        { get: (c) => c.projects?.code },
        { get: (c) => c.doc_number },
        { get: (c) => c.partners?.name },
        { get: (c) => c.scope_summary },
        { get: (c) => c.contract_type },
        { get: (c) => Number(c.value) },
        { get: (c) => c.status },
        { get: (c) => (approversByDoc?.[c.id] || []).join(', ') },
      ];

  const sorter = makeSorter({
    key: 'hopdong',
    columns: SORT_COLS,
    onChange: () => { VIEW_PAGE = 1; draw(); },
  });
  sorter.attach(container.querySelector('table'));

  function draw() {
    const view = sorter.apply(currentList);
    const totalPages = Math.max(1, Math.ceil(view.length / PAGE_SIZE));
    VIEW_PAGE = Math.min(Math.max(1, VIEW_PAGE), totalPages);
    const pageItems = view.slice((VIEW_PAGE - 1) * PAGE_SIZE, VIEW_PAGE * PAGE_SIZE);
    container.querySelector('#contractTbody').innerHTML = renderContractRows(pageItems, approversByDoc);
    container.querySelector('#contractPagination').innerHTML = paginationHtml(VIEW_PAGE, currentList.length);
    wirePagination(container.querySelector('#contractPagination'), VIEW_PAGE, currentList.length, (p) => {
      VIEW_PAGE = p;
      draw();
    });
    container.querySelectorAll('[data-id]').forEach((r) => r.addEventListener('click', () => openDetail(r.dataset.id, user, () => render(container, user))));
  }

  container.querySelector('#partnerFilter').addEventListener('input', (e) => {
    const q = normalizeSearchText(e.target.value);
    // Lọc theo cả tên đối tác LẪN nội dung hợp đồng — gõ "cốp pha" hay "bê tông"
    // là ra, không cần nhớ tên công ty
    currentList = q
      ? sorted.filter((c) => normalizeSearchText(`${c.partners?.name || ''} ${c.scope_summary || ''}`).includes(q))
      : sorted;
    VIEW_PAGE = 1;
    draw();
  });

  container.querySelector('#projFilter').addEventListener('change', (e) => {
    VIEW_PROJECT = e.target.value;
    VIEW_PAGE = 1;
    render(container, user);
  });
  container.querySelector('#btnNew').addEventListener('click', () => openCreateModal(user, () => render(container, user)));

  // ---- Xuất Excel ---------------------------------------------------------
  // Xuất ĐÚNG cái đang thấy: đã qua bộ lọc Dự án + ô tìm (tên đối tác hoặc nội
  // dung), và theo đúng thứ tự cột đang sắp. Không cắt theo trang — xuất là để
  // đối chiếu cả danh sách.
  // Phân quyền không cần xử lý gì thêm: biến  contracts  vốn đã do database lọc
  // sẵn theo người đăng nhập (RLS), ai xem được gì thì xuất đúng chừng đó.
  container.querySelector('#btnExport').addEventListener('click', async (e) => {
    const list = sorter.apply(currentList);
    if (!list.length) return toast('Không có hợp đồng nào để xuất', 'error');
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ Đang tạo…';

    const proj = (projects || []).find((p) => p.id === VIEW_PROJECT);
    const locDA = VIEW_PROJECT === 'ALL' ? '' : ` — DỰ ÁN ${proj?.code || ''}`;
    const tuKhoa = container.querySelector('#partnerFilter')?.value.trim();
    // Link bằng chứng: app đã hỗ trợ sẵn đường dẫn dạng  #hopdong/<id>  (xem
    // openDeepLinkIfAny trong core/shell.js) nên dán vào trình duyệt là mở đúng
    // hợp đồng đó. Lấy origin+pathname thay vì ghi cứng tên miền để file xuất
    // từ đâu thì link trỏ về đúng đó.
    const base = `${location.origin}${location.pathname}`;

    await exportListExcel(
      {
        subtitle: `DANH SÁCH HỢP ĐỒNG${locDA}`,
        note: `Tổng cộng: ${list.length} hợp đồng${VIEW_PROJECT !== 'ALL' ? ` · Lọc dự án: ${proj?.code || ''}` : ' · Tất cả dự án'}${tuKhoa ? ` · Lọc: "${tuKhoa}"` : ''} · Người xuất: ${user?.full_name || user?.email || ''}`,
        sheetName: 'Hop dong',
        fileBase: `Danh_sach_hop_dong${VIEW_PROJECT === 'ALL' ? '' : '_' + (proj?.code || '')}_${new Date().toISOString().slice(0, 10)}`,
        columns: [
          { key: 'duAn', header: 'DỰ ÁN', width: 22 },
          { key: 'soHoSo', header: 'SỐ HỒ SƠ', width: 42 },
          { key: 'doiTac', header: 'ĐỐI TÁC', width: 52 },
          { key: 'noiDung', header: 'NỘI DUNG', width: 56 },
          { key: 'loai', header: 'LOẠI', width: 26 },
          { key: 'giaTri', header: 'GIÁ TRỊ', width: 22, num: true },
          { key: 'trangThai', header: 'TRẠNG THÁI', width: 18, center: true },
          { key: 'nguoiDuyet', header: 'NGƯỜI DUYỆT', width: 34 },
          { key: 'link', header: 'LINK HỢP ĐỒNG (BẰNG CHỨNG)', width: 22, center: true, link: true, linkText: 'Mở hợp đồng' },
        ],
        rows: list.map((c) => ({
          duAn: c.projects?.code || '—',
          soHoSo: c.doc_number || '',
          doiTac: c.partners?.name || '—',
          // Trên bảng nội dung bị cắt cho vừa cột, nhưng file Excel ghi ĐỦ —
          // xuất ra là để đối chiếu, cắt bớt ở đây là làm hỏng chính việc đó.
          noiDung: c.scope_summary || '',
          loai: c.contract_type || '',
          giaTri: Number(c.value || 0),
          trangThai: statusText(c.status),
          nguoiDuyet: (approversByDoc?.[c.id] || []).join(', ') || '—',
          link: `${base}#hopdong/${c.id}`,
        })),
      },
      (msg) => toast('Lỗi xuất Excel: ' + msg, 'error'),
    );

    btn.disabled = false;
    btn.textContent = label;
  });

  draw();
}

function renderContractRows(list, approversByDoc) {
  if (!list.length) return `<tr><td colspan="${IS_MOBILE ? 3 : 8}" style="text-align:center;color:var(--gray4);padding:20px">Không có hợp đồng nào — kiểm tra lại bộ lọc Dự án/Đối tác nếu đang lọc</td></tr>`;
  return list
    .map((c) => {
      // Nội dung hợp đồng thường dài hơn bề ngang cột rất nhiều -> cắt bằng CSS cho
      // bảng không bị giãn, còn chữ đầy đủ đưa vào title để rê chuột lên là đọc được.
      const tip = c.scope_summary ? ` title="${esc(shorten(c.scope_summary, 400))}"` : '';
      const scopeCell = c.scope_summary
        ? `<td style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--gray6)">${esc(c.scope_summary)}</td>`
        : `<td style="color:var(--gray3)">—</td>`;
      return IS_MOBILE
        ? `<tr class="click" data-id="${c.id}"${tip}><td>${c.projects?.code || '—'}</td>
    <td><div>${c.partners?.name || '—'}</div>${c.scope_summary ? `<div style="font-size:11px;color:var(--gray5);margin-top:2px">${esc(shorten(c.scope_summary, 70))}</div>` : ''}</td>
    <td class="mono">${fmt(c.value)}</td></tr>`
        : `<tr class="click" data-id="${c.id}"${tip}><td>${c.projects?.code || '—'}</td><td class="mono">${c.doc_number}</td><td>${c.partners?.name || '—'}</td>${scopeCell}<td>${c.contract_type}</td>
    <td class="mono">${fmt(c.value)}</td><td>${statusBadge(c.status)}</td>
    <td style="font-size:12px;color:var(--gray6)">${(approversByDoc?.[c.id] || []).join(', ') || '—'}</td></tr>`;
    })
    .join('');
}

// Xuất tờ cover để kẹp hồ sơ cứng — dùng chức năng In của trình duyệt (không dùng
// thư viện tạo PDF riêng, vì các thư viện đó thường không hiện đúng dấu tiếng Việt
// nếu không nhúng font riêng rất phức tạp). Người dùng chọn "Lưu thành PDF" ở hộp
// thoại in — chắc chắn hiện đúng tiếng Việt 100%.
async function openPrintCoverSheet(c, assignments, logs) {
  const { data: files } = await supabase.from('attachments').select('file_name').eq('owner_type', 'contract').eq('owner_id', c.id);

  const submitLog = logs.find((l) => l.action === 'submit');
  const commentLogs = logs.filter((l) => l.comment);
  const vnDate = (d) => (d ? new Date(d).toLocaleDateString('vi-VN') : '—');

  const workflowRows = assignments
    .map((a) => ({
      step: a.step_no,
      name: a.users?.full_name || '—',
      jobTitle: a.users?.job_title || '',
      status: a.status === 'approved' ? 'Duyệt' : a.status === 'rejected' ? 'Từ chối' : 'Đang chờ',
      doneDate: vnDate(a.acted_at),
    }))
    .sort((x, y) => x.step - y.step);

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${c.doc_number}</title>
    <style>
      body{font-family:Arial,sans-serif;font-size:12.5px;padding:24px;color:#111}
      table{width:100%;border-collapse:collapse;margin-bottom:10px}
      td,th{border:1px solid #333;padding:6px 9px;text-align:left;vertical-align:top}
      th{background:#f0ece3}
      .title{font-size:16px;font-weight:700;text-align:center;padding:10px}
      .label{font-weight:600;width:190px;background:#f7f5f0}
      .no-print{margin-bottom:14px}
      .logo{height:42px;margin-bottom:12px;display:block}
      @media print{.no-print{display:none}}
    </style></head>
    <body>
      <div class="no-print"><button onclick="window.print()" style="padding:8px 16px;font-size:13px">🖨️ In / Lưu thành PDF</button></div>
      <img class="logo" src="https://raw.githubusercontent.com/VelaE-C/HOSOTAICHINH/refs/heads/main/LOGO%20DUNG.JPEG.png" alt="VELA">
      <table>
        <tr><td colspan="2" class="title">WORKFLOW HỢP ĐỒNG, PHỤ LỤC HỢP ĐỒNG</td></tr>
        <tr><td class="label">Số HĐ/PLHĐ</td><td>${c.doc_number}</td></tr>
        <tr><td class="label">Ngày lập</td><td>${vnDate(c.signed_date)}</td></tr>
        <tr><td class="label">Quy trình duyệt</td><td>${c.document_templates?.name || '—'}</td></tr>
        <tr><td class="label">Đối tác</td><td>${esc(c.partners?.name || '—')}</td></tr>
        <tr><td class="label">Dự án</td><td>${esc(c.projects?.name || '—')}</td></tr>
        <tr><td class="label">Gói thầu / Nội dung</td><td style="white-space:pre-wrap">${esc(c.scope_summary || c.projects?.name || '—')}</td></tr>
        <tr><td class="label">Ngày gửi</td><td>${submitLog ? vnDate(submitLog.created_at) : '—'}</td></tr>
        <tr><td class="label">Người lập / Người gửi duyệt</td><td>${c.users?.full_name || '—'}</td></tr>
        <tr><td class="label">Giá trị HĐ/PLHĐ</td><td>${fmt(c.value)} ₫ (đã bao gồm VAT)</td></tr>
      </table>

      <table><tr><th colspan="2">Tài liệu đính kèm</th></tr>
        ${(files || []).length ? files.map((f, i) => `<tr><td style="width:40px">${i + 1}</td><td>${f.file_name}</td></tr>`).join('') : '<tr><td colspan="2" style="color:#888">Không có file đính kèm</td></tr>'}
      </table>

      <table><tr><th colspan="2">Ý kiến</th></tr>
        ${commentLogs.length ? commentLogs.map((l) => `<tr><td style="width:170px;font-weight:600">${l.users?.full_name || '—'}</td><td>${l.comment}</td></tr>`).join('') : '<tr><td colspan="2" style="color:#888">Không có ý kiến bổ sung</td></tr>'}
      </table>

      <table>
        <tr><th>Thứ tự duyệt</th><th>Người thực hiện</th><th>Chức danh</th><th>Trạng thái</th><th>Ngày hoàn thành</th></tr>
        ${workflowRows.map((r) => `<tr><td>${r.step}</td><td>${r.name}</td><td>${r.jobTitle}</td><td>${r.status}</td><td>${r.doneDate}</td></tr>`).join('')}
        <tr><td colspan="4" style="text-align:right;font-weight:700">Hoàn thành duyệt</td><td>${vnDate(c.completed_at)}</td></tr>
      </table>
    </body></html>`;

  const w = window.open('', '_blank');
  if (!w) {
    toast('Trình duyệt đang chặn cửa sổ bật lên — cho phép popup rồi thử lại.', 'error');
    return;
  }
  w.document.write(html);
  w.document.close();
  setTimeout(() => w.print(), 400);
}

export async function openDetail(id, user, onClose) {
  const modal = ensureModal();
  modal.innerHTML = `<div class="panel-box"><div class="empty-note">Đang tải…</div></div>`;
  showModal(modal, onClose, `hopdong/${id}`);

  const { data: c } = await supabase
    .from('contracts')
    .select('*, partners(name), projects(name), to_trinh_chu_truong(doc_number, title), document_templates(name), users!created_by(full_name), parent:parent_contract_id(id, doc_number)')
    .eq('id', id)
    .single();
  if (!c) {
    modal.querySelector('.panel-box').innerHTML = `<div class="empty-note">Không tải được hồ sơ (có thể không còn quyền xem).</div>`;
    return;
  }
  // PLHĐ con của đúng hợp đồng này (chỉ hợp đồng GỐC mới có, PLHĐ không có PLHĐ con lồng nhau)
  const { data: addendums } = !c.parent_contract_id
    ? await supabase.from('contracts').select('id, doc_number, value, status, created_at').eq('parent_contract_id', id).neq('status', 'cancelled').order('created_at')
    : { data: [] };

  const { assignments, logs, logAttachments } = await loadApprovalState('contract', id);
  const preview = c.status === 'pending' ? await loadStepPreview(c.project_id, c.template_id, c.current_step, c.origin_department) : {};

  const canEditNow = c.created_by === user.id && ['draft', 'rejected'].includes(c.status);
  const isAdmin = (user.roles || []).includes('Admin');
  // Người TRÌNH tự hủy được hồ sơ của mình khi còn Nháp / Bị từ chối — không phải
  // nhờ Admin nữa (mở quyền 03/10). Database mới là chốt chặn thật: fn_cancel_document
  // kiểm lại người gọi, trạng thái, và mọi thứ đang bám vào (bill, phụ lục, dòng BCTC).
  const canCancel = (isAdmin || c.created_by === user.id) && ['draft', 'rejected'].includes(c.status);
  const isKscp = (user.roles || []).some((r) => ['Admin', 'QLCPHD_CV', 'QLCPHD_TP'].includes(r));
  const canExportPdf = c.current_step >= 3 || c.status === 'active'; // từ khi TỚI Bước 3 (không cần đợi duyệt xong), hoặc đã hoàn tất
  const box = modal.querySelector('.panel-box');
  box.innerHTML = `
    <div class="panel-header"><div><div id="docNumberDisplay">${c.doc_number}</div><div class="meta">${c.contract_type} · ${c.partners?.name || '—'}</div></div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        ${canEditNow ? `<button class="btn btn-sm btn-secondary" id="btnEdit">✏️ Sửa</button>` : ''}
        ${!c.parent_contract_id ? `<button class="btn btn-sm btn-secondary" id="btnAddPLHD">📎 + Tạo PLHĐ</button>` : ''}
        ${isKscp ? `<button class="btn btn-sm btn-secondary" id="btnEditDocNumber">🔢 Sửa số hồ sơ</button>` : ''}
        ${canCancel ? `<button class="btn btn-sm btn-danger" id="btnCancel">🗑️ Hủy hồ sơ</button>` : ''}
        ${canExportPdf ? `<button class="btn btn-sm btn-secondary" id="btnExportPdf">🖨️ Xuất PDF (tờ cover)</button>` : ''}
        <button class="panel-close" id="pClose">✕</button>
      </div></div>
    <div class="panel-body">
      ${c.parent_contract_id ? `<div class="card" style="background:var(--lblue);border:1px solid #BFDBFE;padding:10px 14px;margin-bottom:12px;font-size:12.5px;color:#1D4ED8;cursor:pointer" id="btnGoParent">📎 Đây là PLHĐ của hợp đồng <b>${c.parent?.doc_number || '—'}</b> — bấm để xem hợp đồng gốc</div>` : ''}
      ${c.parent_contract_id && c.change_note ? `<div class="card" style="padding:10px 14px;margin-bottom:12px"><div style="font-size:11px;text-transform:uppercase;color:var(--gray5);margin-bottom:4px">Nội dung thay đổi so với HĐ cũ</div><div style="font-size:13px;white-space:pre-wrap">${esc(c.change_note)}</div></div>` : ''}
      ${!c.parent_contract_id
        ? c.scope_summary
          ? `<div class="card" style="padding:10px 14px;margin-bottom:12px"><div style="font-size:11px;text-transform:uppercase;color:var(--gray5);margin-bottom:4px">Nội dung hợp đồng</div><div style="font-size:13px;white-space:pre-wrap">${esc(c.scope_summary)}</div></div>`
          : `<div class="card" style="padding:10px 14px;margin-bottom:12px;font-size:12.5px;color:var(--gray4)">Chưa ghi nội dung hợp đồng${canEditNow ? ' — bấm ✏️ Sửa để bổ sung.' : '.'}</div>`
        : ''}
      ${c.pending_addendum_flag ? `<div class="warn-box">⚠️ <div><b>Case 1 — Đang chờ bổ sung phụ lục hợp đồng</b> (bill đã vượt giá trị hợp đồng gốc).</div></div>` : ''}
      <div class="kv">
        <div class="k">Dự án</div><div class="v">${c.projects?.name || '—'}</div>
        <div class="k">${c.parent_contract_id ? 'Giá trị điều chỉnh (PLHĐ)' : 'Giá trị hợp đồng'}</div><div class="v mono" style="font-weight:700">${fmt(c.value)} ₫</div>
        ${c.parent_contract_id ? `<div class="k">Số PLHĐ</div><div class="v"><span class="code-chip">${plhdSeqLabel(c.doc_number)}</span></div>` : ''}
        <div class="k">Ngày ký hồ sơ</div><div class="v">${c.signed_date ? new Date(c.signed_date).toLocaleDateString('vi-VN') : '<span style="color:var(--gray4)">Chưa ghi</span>'}</div>
        ${c.completed_at ? `<div class="k">Ngày hoàn thành</div><div class="v">${new Date(c.completed_at).toLocaleDateString('vi-VN')}</div>` : ''}
        <div class="k">Tờ trình căn cứ</div><div class="v">${c.to_trinh_chu_truong ? `<span class="code-chip">${c.to_trinh_chu_truong.doc_number}</span>` : '<span style="color:var(--amber);font-size:12px">⚠️ Chưa gắn tờ trình chủ trương</span>'}</div>
        <div class="k">Trạng thái</div><div class="v">${statusBadge(c.status)}</div>
      </div>
      ${!c.parent_contract_id ? `<div class="card-title" style="font-size:12px;text-transform:uppercase;color:var(--gray5)">Phụ lục hợp đồng (${addendums?.length || 0})</div>
      <div class="card" style="padding:0;overflow:hidden;margin-bottom:14px">
        ${addendums && addendums.length ? `<table><thead><tr><th>STT</th><th>Số PLHĐ (đầy đủ)</th><th>Giá trị điều chỉnh</th><th>Trạng thái</th></tr></thead><tbody>
        ${addendums.map((a) => `<tr class="click" data-plhd-id="${a.id}"><td class="mono" style="font-weight:700">${plhdSeqLabel(a.doc_number)}</td><td class="mono">${a.doc_number}</td><td class="mono">${fmt(a.value)} ₫</td><td>${statusBadge(a.status)}</td></tr>`).join('')}
        </tbody></table>` : `<div class="empty-note">Chưa có PLHĐ nào</div>`}
      </div>` : ''}
      <div class="card-title" style="font-size:12px;text-transform:uppercase;color:var(--gray5)">Hồ sơ đính kèm</div>
      <div class="card" id="attachArea"></div>
      ${c.status !== 'draft' ? `<div class="card-title" style="font-size:12px;text-transform:uppercase;color:var(--gray5)">Luồng phê duyệt</div>${railHtml(assignments, c.current_step, preview)}
      <div class="card-title" style="font-size:12px;text-transform:uppercase;color:var(--gray5);margin-top:20px">Lịch sử</div>${timelineHtml(logs, logAttachments)}` : `<div class="empty-note">Hồ sơ đang ở trạng thái nháp — bấm Trình duyệt để bắt đầu luồng phê duyệt.</div>`}
    </div>
    ${actionFooterHtml(c, 'contract', user, assignments, (user.roles || []).includes('Admin'))}
  `;

  box.querySelector('#pClose').addEventListener('click', () => closeModal(modal, onClose));
  box.querySelector('#btnEdit')?.addEventListener('click', () => openEditModal(c, user, onClose));
  box.querySelector('#btnGoParent')?.addEventListener('click', () => openDetail(c.parent_contract_id, user, onClose));
  box.querySelector('#btnAddPLHD')?.addEventListener('click', () => openCreatePLHDModal(c, user, onClose));
  box.querySelectorAll('[data-plhd-id]').forEach((row) => row.addEventListener('click', () => openDetail(row.dataset.plhdId, user, onClose)));
  box.querySelector('#btnCancel')?.addEventListener('click', async () => {
    if (!confirm(`Hủy hồ sơ "${c.doc_number}"?\n\nHồ sơ biến khỏi mọi danh sách, nhưng DỮ LIỆU VẪN CÒN NGUYÊN — sau này vẫn tra lại được ai trình, bị trả về vì sao.\n\nNếu còn bill, phụ lục hoặc dòng Báo cáo tài chính đang bám vào, hệ thống sẽ chặn và nói rõ vướng cái gì.\n\nBấm nhầm thì nhờ Admin khôi phục.`)) return;
    const reason = prompt('Lý do hủy (không bắt buộc):') || null;
    loading(true);
    const { error } = await supabase.rpc('fn_cancel_document', { p_doc_type: 'contract', p_doc_id: c.id, p_reason: reason });
    if (error) return toast('Lỗi: ' + error.message, 'error');
    toast('Đã hủy hồ sơ', 'success');
    closeModal(modal, onClose);
  });
  box.querySelector('#btnEditDocNumber')?.addEventListener('click', async () => {
    const newNumber = prompt('Sửa số hồ sơ (dùng khi nhập dữ liệu cũ — cần khớp đúng số hợp đồng thật đã ký):', c.doc_number);
    if (newNumber === null) return; // bấm Hủy
    const trimmed = newNumber.trim();
    if (!trimmed || trimmed === c.doc_number) return;

    loading(true);
    const { error } = await supabase.from('contracts').update({ doc_number: trimmed }).eq('id', c.id);
    if (error) {
      if (error.message.includes('contracts_doc_number_key') || error.message.includes('duplicate key')) {
        return toast(`Số hồ sơ "${trimmed}" đã được dùng cho hợp đồng khác — chọn số khác.`, 'error');
      }
      return toast('Lỗi lưu: ' + error.message, 'error');
    }
    await supabase.from('approval_logs').insert({
      document_type: 'contract', document_id: c.id, step_no: c.current_step, action: 'edit_doc_number',
      comment: `Đổi số hồ sơ: "${c.doc_number}" → "${trimmed}"`, user_id: user.id,
    });
    toast('Đã sửa số hồ sơ', 'success');
    openDetail(c.id, user, onClose);
  });
  box.querySelector('#btnExportPdf')?.addEventListener('click', () => openPrintCoverSheet(c, assignments, logs));
  const canEditAttach = canEditNow;
  // Đang duyệt (pending) NHƯNG chính người tạo hồ sơ này -> mở riêng nút "+ Thêm
  // file" (không mở xóa/sửa file cũ), ghi vào Lịch sử mỗi lần thêm.
  const canAddWhilePending = c.created_by === user.id && c.status === 'pending';
  renderAttachments(box.querySelector('#attachArea'), 'contract', id, user.id, canEditAttach, canAddWhilePending, c.current_step);
  wireTimelineAttachments(box);
  wireActions(box, 'contract', id, c.current_step, assignments, () => {
    closeModal(modal, onClose);
  }, user.id);
}

// PLHĐ (Phụ lục hợp đồng) — chỉ là 1 dòng contracts bình thường, có gắn
// parent_contract_id trỏ về hợp đồng gốc. Dự án + Đối tác + Loại hợp đồng + VAT
// + Tỉ lệ giữ lại KẾ THỪA nguyên từ hợp đồng cha (không cho đổi, tránh PLHĐ lạc
// sang dự án/đối tác khác) — chỉ cần nhập Giá trị điều chỉnh (tăng/giảm) + Ngày ký
// + Mẫu hồ sơ. Số PLHĐ tự sinh dạng [Số HĐ cha]/PLHD01, PLHD02... (đã có sẵn trigger).
async function openCreatePLHDModal(parent, user, onClose) {
  const modal = ensureModal();
  const templates = await resolveDefaultTemplates(user.id, 'contract');
  // Đếm khớp CHÍNH XÁC theo cách trigger sinh số thật đang đếm (không loại bỏ PLHĐ
  // đã hủy — trigger đếm tất cả, kể cả đã hủy) để số dự kiến này luôn đúng thực tế.
  const { count: existingCount } = await supabase.from('contracts').select('id', { count: 'exact', head: true }).eq('parent_contract_id', parent.id);
  const nextSeq = (existingCount || 0) + 1;

  modal.innerHTML = `<div class="panel-box">
    <div class="panel-header"><div>Tạo PLHĐ cho ${parent.doc_number}</div><button class="panel-close" id="pClose">✕</button></div>
    <div class="panel-body">
      <div style="font-size:12px;background:var(--lblue);color:#1D4ED8;padding:9px 12px;border-radius:7px;margin-bottom:14px">ℹ️ Dự án, Đối tác, Loại hợp đồng kế thừa nguyên từ hợp đồng gốc, không đổi được — chỉ nhập giá trị điều chỉnh.</div>
      <div class="kv" style="margin-bottom:13px">
        <div class="k">Số PLHĐ (dự kiến)</div><div class="v"><span class="code-chip" style="font-weight:700">PLHĐ số ${String(nextSeq).padStart(2, '0')}</span> <span style="font-size:11px;color:var(--gray4)">— tự sinh số thật khi lưu, đây chỉ là số dự kiến</span></div>
        <div class="k">Dự án</div><div class="v">${parent.projects?.name || '—'}</div>
        <div class="k">Đối tác</div><div class="v">${parent.partners?.name || '—'}</div>
        <div class="k">Loại hợp đồng</div><div class="v">${parent.contract_type}</div>
      </div>
      <div style="margin-bottom:13px"><label class="form-label">Giá trị điều chỉnh (₫) — nhập số âm nếu là điều chỉnh GIẢM, để 0 nếu PLHĐ chỉ đổi điều khoản/nội dung, không đổi giá trị</label>
        <input type="text" inputmode="numeric" id="fValue" class="form-input money-input"></div>
      <div style="margin-bottom:13px"><label class="form-label">Nội dung thay đổi so với HĐ cũ</label>
        <textarea id="fChangeNote" class="form-input" rows="3" placeholder="VD: Bổ sung hạng mục lắp đặt tủ điện, điều chỉnh đơn giá thép..."></textarea></div>
      <div style="margin-bottom:13px"><label class="form-label">Ngày ký PLHĐ (không bắt buộc)</label>
        <input type="date" id="fSignedDate" class="form-input"></div>
      <div style="margin-bottom:13px"><label class="form-label">Mẫu hồ sơ (luồng duyệt)</label>
        <select id="fTemplate" class="form-input">${(templates || []).map((t) => `<option value="${t.id}">${t.name}</option>`).join('')}</select></div>
      <label class="form-label">Hồ sơ đính kèm</label>
      <div class="card" id="filePickerWrap" style="padding:12px 14px;margin-bottom:13px"></div>
    </div>
    <div class="panel-footer">
      <button class="btn btn-secondary" id="btnSaveDraft">💾 Lưu nháp</button>
      <button class="btn btn-primary" id="btnSubmitNew">Trình duyệt</button>
    </div>
  </div>`;
  showModal(modal, onClose);
  wireMoneyInputs(modal);
  modal.querySelector('#pClose').addEventListener('click', () => openDetail(parent.id, user, onClose));

  const filePicker = renderFilePicker(modal.querySelector('#filePickerWrap'));

  async function doSave(submitAfter) {
    const value = parseMoneyInput(modal.querySelector('#fValue').value);
    const change_note = modal.querySelector('#fChangeNote').value.trim();
    const signed_date = modal.querySelector('#fSignedDate').value || null;
    const template_id = modal.querySelector('#fTemplate').value || null;
    // Giá trị điều chỉnh CHO PHÉP = 0 — một số PLHĐ chỉ đổi điều khoản thanh toán/nội
    // dung, không đổi giá trị hợp đồng. Bắt buộc phải ghi rõ nội dung thay đổi trong
    // trường hợp này, để không tạo ra 1 PLHĐ "rỗng" không ai hiểu để làm gì.
    if (value === 0 && !change_note) return toast('Giá trị điều chỉnh = 0 thì bắt buộc ghi rõ "Nội dung thay đổi" (VD: chỉ đổi điều khoản thanh toán)', 'error');

    loading(true);
    const { data: newId, error } = await supabase.rpc('fn_create_contract', {
      p_project_id: parent.project_id,
      p_partner_id: parent.partner_id,
      p_contract_type: parent.contract_type,
      p_value: value,
      p_signed_date: signed_date,
      p_retention_rate: parent.retention_rate,
      p_vat_rate: parent.vat_rate,
      p_template_id: template_id,
      p_to_trinh_id: null,
      p_doc_number: null,
      p_parent_contract_id: parent.id,
      p_change_note: change_note || null,
    });
    if (error) return toast('Lỗi tạo PLHĐ: ' + error.message, 'error');
    const newPlhd = { id: newId };

    await uploadStagedFiles(filePicker.getFiles(), 'contract', newPlhd.id, user.id);

    if (submitAfter) {
      const { error: subErr } = await supabase.rpc('fn_submit_document', { p_doc_type: 'contract', p_doc_id: newPlhd.id });
      if (subErr) return toast('Đã lưu nháp, nhưng trình lỗi: ' + subErr.message, 'error');
      toast('Đã trình PLHĐ', 'success');
      closeModal(modal, onClose);
    } else {
      toast('Đã lưu nháp — mở lại hồ sơ để đính kèm file', 'success');
      closeModal(modal, () => {});
      openDetail(newPlhd.id, user, onClose);
    }
  }
  modal.querySelector('#btnSaveDraft').addEventListener('click', () => doSave(false));
  modal.querySelector('#btnSubmitNew').addEventListener('click', () => doSave(true));
}

async function openEditModal(c, user, onClose) {
  const modal = ensureModal();
  const { data: projects } = await supabase.from('projects').select('id, code, name').order('code');
  const { data: partners } = await supabase.from('partners').select('id, name, mst, abbr').order('name');
  const { data: templates } = await supabase.from('document_templates').select('id, name').eq('doc_type', 'contract');
  const { data: toTrinhList } = await supabase.from('to_trinh_chu_truong').select('id, doc_number, title').order('doc_number');

  modal.innerHTML = `<div class="panel-box">
    <div class="panel-header"><div>Sửa hợp đồng — ${c.doc_number}</div><button class="panel-close" id="pClose">✕</button></div>
    <div class="panel-body">
      <div style="margin-bottom:13px"><label class="form-label">Mẫu hồ sơ (luồng duyệt)</label>
        <select id="fTemplate" class="form-input">${(templates || []).map((t) => `<option value="${t.id}" ${t.id === c.template_id ? 'selected' : ''}>${t.name}</option>`).join('')}</select></div>
      <div style="margin-bottom:13px"><label class="form-label">Dự án</label>
        <select id="fProject" class="form-input">${(projects || []).map((p) => `<option value="${p.id}" ${p.id === c.project_id ? 'selected' : ''}>${p.code} — ${p.name}</option>`).join('')}</select></div>
      <div style="margin-bottom:13px"><label class="form-label">Đối tác (NTP/NCC)</label>
        ${searchSelectHtml('fPartner', partners, c.partner_id, { placeholder: 'Gõ tên hoặc MST để tìm...', labelFn: partnerLabelFn, subFn: partnerSubFn })}</div>
      <div style="margin-bottom:13px"><label class="form-label">Loại hợp đồng</label>
        <select id="fType" class="form-input">
          ${CONTRACT_TYPES.map((t) => `<option ${t === c.contract_type ? 'selected' : ''}>${t}</option>`).join('')}
          ${!CONTRACT_TYPES.includes(c.contract_type) ? `<option selected>${c.contract_type}</option>` : ''}
        </select></div>
      <div style="margin-bottom:13px"><label class="form-label">Nội dung hợp đồng</label>
        <textarea id="fScope" class="form-input" rows="4" placeholder="VD: Cung cấp và lắp dựng hệ thống cốp pha nhôm cho Block A, bao gồm vận chuyển, lắp dựng, tháo dỡ và bảo trì trong suốt thời gian thi công.">${esc(c.scope_summary || '')}</textarea>
        <div style="font-size:11.5px;color:var(--gray4);margin-top:4px">Tóm tắt phạm vi công việc / hàng hóa của hợp đồng — người duyệt đọc dòng này là hiểu ngay hợp đồng làm gì, khỏi phải mở file đính kèm.</div></div>
      <div style="margin-bottom:13px"><label class="form-label">Giá trị hợp đồng (₫, có VAT)</label>
        <input type="text" inputmode="numeric" id="fValue" class="form-input money-input" value="${formatMoneyInput(c.value)}"></div>
      <div style="margin-bottom:13px"><label class="form-label">Ngày ký hồ sơ (ngày lập, trên bản giấy — không bắt buộc)</label>
        <input type="date" id="fSignedDate" class="form-input" value="${c.signed_date || ''}"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:13px">
        <div><label class="form-label">Tỉ lệ giữ lại bảo hành (%)</label><input type="number" id="fRetention" class="form-input" value="${c.retention_rate ?? 10}" step="0.1"></div>
        <div><label class="form-label">Thuế suất VAT (%)</label><input type="number" id="fVat" class="form-input" value="${c.vat_rate ?? 8}" step="0.1"></div>
      </div>
      <div style="margin-bottom:13px"><label class="form-label">Tờ trình chủ trương làm căn cứ (không bắt buộc)</label>
        <select id="fToTrinh" class="form-input"><option value="">— Chưa gắn —</option>${(toTrinhList || []).map((t) => `<option value="${t.id}" ${t.id === c.to_trinh_id ? 'selected' : ''}>${t.doc_number} — ${t.title}</option>`).join('')}</select></div>
    </div>
    <div class="panel-footer"><button class="btn btn-primary" id="btnSave" style="margin-left:auto">💾 Lưu thay đổi</button></div>
  </div>`;
  showModal(modal, onClose);
  wireMoneyInputs(modal);
  modal.querySelector('#pClose').addEventListener('click', () => openDetail(c.id, user, onClose));
  initSearchSelect(modal, 'fPartner', partners, { labelFn: partnerLabelFn, subFn: partnerSubFn });

  modal.querySelector('#btnSave').addEventListener('click', async () => {
    const project_id = modal.querySelector('#fProject').value;
    const partner_id = modal.querySelector('#fPartner').value;
    const contract_type = modal.querySelector('#fType').value;
    const scope_summary = modal.querySelector('#fScope').value.trim() || null;
    const value = parseMoneyInput(modal.querySelector('#fValue').value);
    const signed_date = modal.querySelector('#fSignedDate').value || null;
    const retention_rate = Number(modal.querySelector('#fRetention').value);
    const vat_rate = Number(modal.querySelector('#fVat').value);
    const template_id = modal.querySelector('#fTemplate').value;
    const to_trinh_id = modal.querySelector('#fToTrinh').value || null;

    if (!project_id || !partner_id || !value) return toast('Điền đủ thông tin bắt buộc', 'error');

    loading(true);
    const { error } = await supabase
      .from('contracts')
      .update({ project_id, partner_id, contract_type, scope_summary, value, signed_date, retention_rate, vat_rate, template_id: template_id || null, to_trinh_id })
      .eq('id', c.id);
    if (error) return toast('Lỗi lưu: ' + error.message, 'error');

    toast('Đã lưu thay đổi', 'success');
    openDetail(c.id, user, onClose);
  });
}

async function openCreateModal(user, onClose) {
  const modal = ensureModal();
  const { data: projects } = await supabase.from('projects').select('id, code, name').order('code');
  const { data: partners } = await supabase.from('partners').select('id, name, mst, abbr').order('name');
  const templates = await resolveDefaultTemplates(user.id, 'contract');
  const { data: toTrinhList } = await supabase.from('to_trinh_chu_truong').select('id, doc_number, title').order('doc_number');

  const box = modal.querySelector('.panel-box') || document.createElement('div');
  modal.innerHTML = `<div class="panel-box">
    <div class="panel-header"><div>Trình hợp đồng mới</div><button class="panel-close" id="pClose">✕</button></div>
    <div class="panel-body">
      <div style="margin-bottom:13px"><label class="form-label">Mẫu hồ sơ (luồng duyệt)</label>
        <select id="fTemplate" class="form-input">${(templates || []).map((t) => `<option value="${t.id}">${t.name}</option>`).join('')}</select>
        <div style="font-size:11px;color:var(--gray4);margin-top:4px">${templates.length <= 1 ? 'Tự nhận diện đúng mẫu theo phòng ban/vai trò của bạn.' : 'Đã lọc sẵn các mẫu phù hợp với bạn — không hiện mẫu của phòng ban khác.'}</div></div>
      <div style="margin-bottom:13px"><label class="form-label">Dự án</label>
        <select id="fProject" class="form-input">${(projects || []).map((p) => `<option value="${p.id}">${p.code} — ${p.name}</option>`).join('')}</select></div>
      <div style="margin-bottom:13px"><label class="form-label">Đối tác (NTP/NCC)</label>
        ${searchSelectHtml('fPartner', partners, null, { placeholder: 'Gõ tên hoặc MST để tìm...', labelFn: partnerLabelFn, subFn: partnerSubFn })}
        <div style="font-size:11.5px;color:var(--gray4);margin-top:4px">Chưa có đối tác? Vào tab Đối tác để khai báo trước, hệ thống tự chống trùng theo MST.</div></div>
      <div style="margin-bottom:13px"><label class="form-label">Loại hợp đồng</label>
        <select id="fType" class="form-input">${CONTRACT_TYPES.map((t) => `<option>${t}</option>`).join('')}</select></div>
      <div style="margin-bottom:13px"><label class="form-label">Nội dung hợp đồng *</label>
        <textarea id="fScope" class="form-input" rows="4" placeholder="VD: Cung cấp và lắp dựng hệ thống cốp pha nhôm cho Block A, bao gồm vận chuyển, lắp dựng, tháo dỡ và bảo trì trong suốt thời gian thi công."></textarea>
        <div style="font-size:11.5px;color:var(--gray4);margin-top:4px">Tóm tắt phạm vi công việc / hàng hóa của hợp đồng — người duyệt đọc dòng này là hiểu ngay hợp đồng làm gì, khỏi phải mở file đính kèm.</div></div>
      <div style="margin-bottom:13px"><label class="form-label">Số hồ sơ</label>
        <input type="text" id="fDocNumber" class="form-input" placeholder="Chọn Dự án + Đối tác + Loại hợp đồng để tự gợi ý số">
        <div id="docNumberNote" style="font-size:11.5px;margin-top:4px"></div>
        <div style="font-size:11.5px;color:var(--gray4);margin-top:4px">Số tự gợi ý theo đúng Dự án + Loại hợp đồng + Đối tác đã chọn — vẫn sửa tay được nếu cần khớp đúng số thật đã có (giai đoạn chuyển đổi số hợp đồng).</div></div>
      <div style="margin-bottom:13px"><label class="form-label">Giá trị hợp đồng (₫, có VAT)</label>
        <input type="text" inputmode="numeric" id="fValue" class="form-input money-input" placeholder="VD: 2.800.000.000"></div>
      <div style="margin-bottom:13px"><label class="form-label">Ngày ký hồ sơ (ngày lập, trên bản giấy — không bắt buộc)</label>
        <input type="date" id="fSignedDate" class="form-input"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:13px">
        <div><label class="form-label">Tỉ lệ giữ lại bảo hành (%)</label><input type="number" id="fRetention" class="form-input" value="10" step="0.1"></div>
        <div><label class="form-label">Thuế suất VAT (%)</label><input type="number" id="fVat" class="form-input" value="8" step="0.1"></div>
      </div>
      <div style="margin-bottom:13px"><label class="form-label">Tờ trình chủ trương làm căn cứ (không bắt buộc)</label>
        <select id="fToTrinh" class="form-input"><option value="">— Chưa gắn —</option>${(toTrinhList || []).map((t) => `<option value="${t.id}">${t.doc_number} — ${t.title}</option>`).join('')}</select>
        <div style="font-size:11px;color:var(--gray4);margin-top:4px">Không có trong danh sách? Vào tab Tờ trình chủ trương tạo trước — hợp đồng vẫn trình được nếu chưa gắn, chỉ hiện cảnh báo nhẹ.</div></div>
      <label class="form-label">Hồ sơ đính kèm</label>
      <div class="card" id="filePickerWrap" style="padding:12px 14px;margin-bottom:13px"></div>
    </div>
    <div class="panel-footer">
      <button class="btn btn-secondary" id="btnSaveDraft">💾 Lưu nháp</button>
      <button class="btn btn-primary" id="btnSubmitNew">Trình duyệt</button>
    </div>
  </div>`;
  showModal(modal, onClose);
  wireMoneyInputs(modal);

  modal.querySelector('#pClose').addEventListener('click', () => closeModal(modal, onClose));
  initSearchSelect(modal, 'fPartner', partners, { labelFn: partnerLabelFn, subFn: partnerSubFn });
  const filePicker = renderFilePicker(modal.querySelector('#filePickerWrap'));

  // Tự gợi ý số hồ sơ mỗi khi đổi Dự án/Đối tác/Loại hợp đồng — vẫn cho sửa tay (giai
  // đoạn chuyển đổi quy tắc số hợp đồng, xem trước bằng RPC riêng KHÔNG tiêu tốn số
  // của bộ đếm thật)
  // ------------------------------------------------------------------
  // CHỐNG TRÙNG SỐ HỢP ĐỒNG
  // Nhiều đối tác đang dùng CHUNG một mã viết tắt (VD Nguyễn Tấn Quỳnh và
  // Nguyễn Thái Quang đều ra "NTQ"). Cùng dự án + cùng loại hợp đồng là số sinh
  // ra y hệt nhau -> hợp đồng thứ hai bị ràng buộc duy nhất chặn, không tạo được.
  // Xử lý: nhảy số thứ tự ở CUỐI số hồ sơ cho tới khi tìm được số còn trống
  //   .../VELA-NTQ/01 (đã có)  ->  .../VELA-NTQ/02
  // ------------------------------------------------------------------

  // Có ai đang giữ số này chưa? Tính cả hợp đồng đã hủy — hủy KHÔNG trả lại số.
  async function docNumberTaken(num) {
    const { count } = await supabase.from('contracts').select('id', { count: 'exact', head: true }).eq('doc_number', num);
    return (count || 0) > 0;
  }

  // Nhảy phần số ở cuối cho tới khi trống. Giữ nguyên số chữ số (01 -> 02, không thành 2).
  async function nextFreeDocNumber(base) {
    const m = (base || '').match(/^(.*\/)(\d+)$/);
    if (!m) return { value: base, bumped: false };
    const [, prefix, seqText] = m;
    const width = seqText.length;
    let n = Number(seqText);
    for (let i = 0; i < 50; i++) {
      const candidate = prefix + String(n).padStart(width, '0');
      if (!(await docNumberTaken(candidate))) return { value: candidate, bumped: candidate !== base };
      n += 1;
    }
    return { value: base, bumped: false }; // quá 50 lần thì thôi, để người dùng tự xử
  }

  function setDocNumberNote(html) {
    const el = modal.querySelector('#docNumberNote');
    if (el) el.innerHTML = html;
  }

  async function refreshSuggestedDocNumber() {
    const project_id = modal.querySelector('#fProject').value;
    const partner_id = modal.querySelector('#fPartner').value;
    const contract_type = modal.querySelector('#fType').value;
    if (!project_id || !partner_id) return;
    const { data: suggested } = await supabase.rpc('fn_preview_contract_doc_number', { p_project_id: project_id, p_partner_id: partner_id, p_contract_type: contract_type });
    if (!suggested) return;

    const { value, bumped } = await nextFreeDocNumber(suggested);
    modal.querySelector('#fDocNumber').value = value;
    setDocNumberNote(
      bumped
        ? `<span style="color:var(--amber);font-weight:600">⚠️ Số <span class="mono">${esc(suggested)}</span> đã có hợp đồng khác dùng rồi — đã tự nhảy lên <span class="mono">${esc(value)}</span> để không trùng.</span>
           <span style="color:var(--gray5)">Thường do 2 đối tác dùng chung mã viết tắt. Vẫn sửa tay được nếu cần.</span>`
        : `<span style="color:var(--green,#16A34A)">✓ Số này chưa ai dùng.</span>`,
    );
  }

  // Sửa tay thì cũng phải soi — nếu không, người dùng gõ đè lại đúng số đã có rồi
  // bấm Lưu, tới lúc đó mới báo lỗi thì đã mất công nhập cả form.
  let docCheckTimer = null;
  modal.querySelector('#fDocNumber').addEventListener('input', (e) => {
    const v = e.target.value.trim();
    clearTimeout(docCheckTimer);
    if (!v) return setDocNumberNote('');
    setDocNumberNote(`<span style="color:var(--gray4)">Đang kiểm tra số…</span>`);
    docCheckTimer = setTimeout(async () => {
      if (await docNumberTaken(v)) {
        const { value } = await nextFreeDocNumber(v);
        setDocNumberNote(`<span style="color:var(--red);font-weight:600">✕ Số <span class="mono">${esc(v)}</span> đã có hợp đồng khác dùng — lưu sẽ bị chặn.</span>
          <span style="color:var(--gray5)">Số trống gần nhất: <span class="mono">${esc(value)}</span></span>
          <button type="button" id="btnUseFree" style="margin-left:6px;font-size:11px;background:none;border:1px solid var(--gray3);border-radius:5px;padding:1px 7px;cursor:pointer">Dùng số này</button>`);
        modal.querySelector('#btnUseFree')?.addEventListener('click', () => {
          modal.querySelector('#fDocNumber').value = value;
          setDocNumberNote(`<span style="color:var(--green,#16A34A)">✓ Số này chưa ai dùng.</span>`);
        });
      } else {
        setDocNumberNote(`<span style="color:var(--green,#16A34A)">✓ Số này chưa ai dùng.</span>`);
      }
    }, 400);
  });

  modal.querySelector('#fProject').addEventListener('change', refreshSuggestedDocNumber);
  modal.querySelector('#fPartner').addEventListener('change', refreshSuggestedDocNumber);
  modal.querySelector('#fType').addEventListener('change', refreshSuggestedDocNumber);
  refreshSuggestedDocNumber(); // Dự án + Loại hợp đồng mặc định đã có sẵn -> gợi ý ngay khi vừa mở form (nếu Đối tác cũng đã có)

  async function doSave(submitAfter) {
    const project_id = modal.querySelector('#fProject').value;
    const partner_id = modal.querySelector('#fPartner').value;
    const contract_type = modal.querySelector('#fType').value;
    const doc_number = modal.querySelector('#fDocNumber').value.trim();
    const scope_summary = modal.querySelector('#fScope').value.trim();
    const value = parseMoneyInput(modal.querySelector('#fValue').value);
    const signed_date = modal.querySelector('#fSignedDate').value || null;
    const retention_rate = Number(modal.querySelector('#fRetention').value);
    const vat_rate = Number(modal.querySelector('#fVat').value);
    const template_id = modal.querySelector('#fTemplate').value;
    const to_trinh_id = modal.querySelector('#fToTrinh').value || null;

    if (!project_id || !partner_id || !value) {
      return toast('Điền đủ thông tin bắt buộc trước khi lưu', 'error');
    }
    // Lưu nháp thì cho phép bỏ trống (đang làm dở), nhưng TRÌNH DUYỆT thì bắt buộc —
    // người duyệt không thể duyệt một hợp đồng không biết nội dung là gì.
    if (submitAfter && !scope_summary) {
      return toast('Ghi "Nội dung hợp đồng" trước khi trình duyệt — người duyệt cần biết hợp đồng này làm gì.', 'error');
    }
    loading(true);

    let { data: newContractId, error } = await supabase.rpc('fn_create_contract', {
      p_project_id: project_id,
      p_partner_id: partner_id,
      p_contract_type: contract_type,
      p_value: value,
      p_signed_date: signed_date,
      p_retention_rate: retention_rate,
      p_vat_rate: vat_rate,
      p_template_id: template_id || null,
      p_to_trinh_id: to_trinh_id,
      p_doc_number: doc_number || null,
    });
    if (error) {
      // Vẫn có thể trùng dù giao diện đã soi: 2 người cùng tạo một lúc, hoặc hợp đồng
      // giữ số đó bị RLS che nên máy mình không nhìn thấy. Tự nhảy số rồi thử LẠI
      // ĐÚNG MỘT LẦN — người dùng không phải nhập lại cả form.
      const isDup = error.message.includes('contracts_doc_number_key') || error.message.includes('duplicate key') || error.message.includes('đã tồn tại');
      if (!isDup) return toast('Lỗi tạo hợp đồng: ' + error.message, 'error');

      const { value: retryNumber } = await nextFreeDocNumber(doc_number);
      if (!retryNumber || retryNumber === doc_number) {
        return toast(`Số hồ sơ "${doc_number}" đã được dùng cho hợp đồng khác — sửa lại số khác rồi lưu lại.`, 'error');
      }
      const retry = await supabase.rpc('fn_create_contract', {
        p_project_id: project_id, p_partner_id: partner_id, p_contract_type: contract_type,
        p_value: value, p_signed_date: signed_date, p_retention_rate: retention_rate,
        p_vat_rate: vat_rate, p_template_id: template_id || null, p_to_trinh_id: to_trinh_id,
        p_doc_number: retryNumber,
      });
      if (retry.error) {
        return toast(`Số "${doc_number}" đã có hợp đồng khác dùng, thử "${retryNumber}" cũng không được. Sửa tay số khác rồi lưu lại.`, 'error');
      }
      newContractId = retry.data;
      modal.querySelector('#fDocNumber').value = retryNumber;
      toast(`Số "${doc_number}" đã có người dùng — đã tự đổi thành "${retryNumber}"`, 'info');
    }
    const newContract = { id: newContractId };

    // Ghi nội dung bằng 1 lệnh update riêng thay vì thêm tham số vào fn_create_contract.
    // Cố ý làm vậy: hàm fn_create_contract đang được nhiều nơi gọi (kể cả tạo PLHĐ),
    // sửa chữ ký hàm là rủi ro không cần thiết. Hồ sơ vừa tạo đang ở trạng thái nháp
    // và do chính người này tạo nên chắc chắn qua được luật ghi.
    if (scope_summary) {
      const { error: scopeErr } = await supabase.from('contracts').update({ scope_summary }).eq('id', newContract.id);
      if (scopeErr) toast('Đã tạo hợp đồng nhưng chưa lưu được Nội dung: ' + scopeErr.message, 'error');
    }

    await uploadStagedFiles(filePicker.getFiles(), 'contract', newContract.id, user.id);

    if (submitAfter) {
      const { error: subErr } = await supabase.rpc('fn_submit_document', { p_doc_type: 'contract', p_doc_id: newContract.id });
      if (subErr) return toast('Đã lưu nháp, nhưng trình lỗi: ' + subErr.message, 'error');
      toast('Đã trình hồ sơ', 'success');
      closeModal(modal, onClose);
    } else {
      toast('Đã lưu nháp — mở lại hồ sơ để đính kèm file', 'success');
      closeModal(modal, () => {});
      openDetail(newContract.id, user, onClose);
    }
  }

  modal.querySelector('#btnSaveDraft').addEventListener('click', () => doSave(false));
  modal.querySelector('#btnSubmitNew').addEventListener('click', () => doSave(true));
}

// ---- tiện ích modal dùng chung trong module này ----
function ensureModal() {
  let modal = document.getElementById('module-overlay');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'module-overlay';
    modal.className = 'overlay';
    modal.innerHTML = `<div class="panel-box"></div>`;
    document.body.appendChild(modal);
  }
  return modal;
}
function showModal(modal, onClose, hashOverride) {
  modal.classList.add('show');
  modal.scrollTop = 0; // đưa về đúng đầu trang — phòng trình duyệt di động giữ vị trí cuộn cũ
  pushModalHistory(hashOverride);
  // Cố tình KHÔNG đóng khi bấm ra ngoài — tránh mất dữ liệu đang nhập nếu lỡ tay bấm trượt.
  // Chỉ đóng bằng nút X (hoặc nút Hủy/nút quay lại chi tiết).
}
function closeModal(modal, onClose) {
  modal.classList.remove('show');
  popModalHistory();
  if (onClose) onClose();
}
