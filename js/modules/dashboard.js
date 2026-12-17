// ============================================================
// dashboard.js — Tổng quan: 3 ô số · biểu đồ Doanh thu–Chi phí theo dự án ·
// Dự án đang âm. Dữ liệu lấy thật từ Supabase,
// RLS tự lọc theo vai trò nên module này không tự kiểm tra quyền.
//
// ⚠️ HAI CỘT LẤY NGƯỢC NHAU — CỐ Ý, ĐỪNG 'SỬA CHO ĐỒNG BỘ':
//   · GIÁ TRỊ HĐ: chỉ lấy đợt claim MỚI NHẤT (mỗi phiếu chụp lại giá trị HĐ tại
//     thời điểm đó; cộng dồn 3 đợt = gấp 3 mà vẫn ra số trông hợp lý).
//   · DOANH THU: CỘNG mọi đợt (amount_before_vat là phần tăng thêm của riêng kỳ).
//     Đợt 2 trở đi chỉ nhập PHẦN TĂNG THÊM, nhập lũy kế là cộng đôi.
// ============================================================
import { supabase } from '../core/config.js';
import { fmt, IS_MOBILE } from '../core/utils.js';
// Vai trò cấp toàn công ty — nhập từ shell.js, KHÔNG chép lại (sửa 1 chỗ quên chỗ kia).
import { COMPANY_WIDE_ROLES } from '../core/shell.js';

// Chống vỡ HTML khi tên đối tác/dự án có ký tự đặc biệt (&, <, ">, dấu nháy)
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

const DOC_TYPE_LABEL = { contract: 'Hợp đồng', bill: 'Bill', totrinh: 'Tờ trình', bctc: 'BCTC' };

export async function render(container, user) {
  container.innerHTML = `<div class="empty-note">Đang tải dữ liệu…</div>`;

  const isTopLevel = (user.roles || []).some((r) => COMPANY_WIDE_ROLES.includes(r));

  const [{ data: projects }, { data: contracts }, { data: bills }, { data: myAssignments }, { data: claims }] =
    await Promise.all([
      supabase.from('projects').select('id, code, name').order('code'),
          // status/projects để tra dự án; contract_type cho khối Cam kết
      supabase.from('contracts').select('id, doc_number, value, value_adjustment, status, contract_type, parent_contract_id, project_id, origin_department, partners(name), projects(code, name)'),
          // ⚠️ KHÔNG lấy val_e..val_h — chốt 20/11: chi phí CHỈ tính theo sản lượng (val_d).
          //   Lấy về mà không dùng chỉ khiến người đọc sau tưởng công thức vẫn cộng mấy ô đó.
          //   created_at: mốc xếp chi phí vào tháng nào cho biểu đồ theo tháng
      supabase.from('bills').select('id, doc_number, contract_id, project_id, partner_id, period_no, status, val_d, vat_rate, created_at'),
      supabase.from('project_role_assignments').select('role_type, project_id, projects(code)').eq('user_id', user.id).is('effective_to', null),
      // contract_amount + vo_amount: nguồn cột "Giá trị HĐ"
      // period_month: kỳ khối lượng — mốc xếp doanh thu vào tháng nào
      supabase.from('owner_progress_claims').select('project_id, package, claim_no, amount_before_vat, contract_amount, vo_amount, confirmed_date, period_month'),
    ]);


  if (!projects || projects.length === 0) {
    container.innerHTML = `<div class="empty-note">Chưa có dự án nào trong hệ thống, hoặc bạn chưa được phân công dự án nào.</div>`;
    return;
  }

      // Người CÓ gắn dự án cụ thể (CHT/GĐDA/QS...) chỉ thấy dự án đó; vai trò văn
      // phòng thuần (Kế toán/Pháp chế/QLCP&HĐ) vẫn thấy toàn bộ, đúng vai trò của họ.
  const myProjectIds = new Set((myAssignments || []).map((a) => a.project_id).filter(Boolean));
  const isSiteLimited = myProjectIds.size > 0 && !(user.roles || []).some((r) => COMPANY_WIDE_ROLES.includes(r));



      // ============================================================
      // SỐ THEO DỰ ÁN. Nhãn 'Chi phí' khớp đúng tên biến chiPhi (đổi nhãn 20/11).
          //   chia (1+VAT) về trước thuế. BẢN CŨ LẤY I = D+E+F+G+H VÀ ĐÓ LÀ SAI:
          //   F = tạm ứng (khối lượng CHƯA LÀM — VEGA20CAN-MEP phồng 515 triệu),
          //   E = giữ lại (bị trừ dù công đã làm — HANGHAI thiếu 1,01 tỷ).
          //   Toàn công ty thiếu ~2,18 tỷ. Nay hai vế cùng thước đo nên Chênh lệch
          //   mới đúng nghĩa LÃI GỘP THỰC HIỆN. ⚠️ KHÁC 'tiền đã chi'.
          // Gom theo hợp đồng; bill chưa gắn HĐ gom theo Dự án+Đối tác để không sót.
          // ============================================================
  const validBills = (bills || []).filter((b) => !['draft', 'cancelled', 'rejected'].includes(b.status));
  const latestBillByGroup = {};
  validBills.forEach((b) => {
    const key = b.contract_id || `np:${b.project_id}|${b.partner_id}`;
    const cur = latestBillByGroup[key];
    if (!cur || Number(b.period_no || 0) > Number(cur.period_no || 0)) latestBillByGroup[key] = b;
  });
  const costByProject = {};
  Object.values(latestBillByGroup).forEach((b) => {
    const projectId = b.project_id || contractById2(b.contract_id)?.project_id;
    if (!projectId) return;
    const div = 1 + (Number(b.vat_rate ?? 8) || 0) / 100;
    costByProject[projectId] = (costByProject[projectId] || 0) + Math.round(Number(b.val_d || 0) / (div || 1));
  });
  function contractById2(id) {
    if (!id) return null;
    return (contracts || []).find((c) => c.id === id) || null;
  }

  // GIÁ TRỊ HĐ — ĐỢT CLAIM MỚI NHẤT mỗi dự án, KHÔNG cộng dồn (xem đầu file).
  // ⚠️ GOM THEO DỰ ÁN + GÓI THẦU CĐT (sửa 28/11/2026), KHÔNG chỉ theo dự án.
  //   Một dự án có thể ký NHIỀU gói riêng với CĐT: VEGACITY66CAN có gói 62 căn
  //   và gói 4 căn mẫu, mỗi gói một bộ claim, một trần hợp đồng, một dãy số đợt.
  //   Lấy đợt mới nhất THEO DỰ ÁN thôi thì chỉ còn trần của MỘT gói, mất gói kia
  //   — giá trị HĐ của dự án hụt đi đúng phần gói bị bỏ.
  //   Đúng là: lấy đợt mới nhất của TỪNG gói, rồi CỘNG các gói lại.
  const pkgKey = (r) => `${r.project_id}||${String(r.package || '').trim()}`;
  const latestClaimByPkg = {};
  (claims || []).forEach((r) => {
    const k = pkgKey(r);
    const cur = latestClaimByPkg[k];
    if (!cur || Number(r.claim_no || 0) > Number(cur.claim_no || 0)) latestClaimByPkg[k] = r;
  });
  const contractValueByProject = {};
  Object.values(latestClaimByPkg).forEach((r) => {
    const v = Number(r.contract_amount || 0) + Number(r.vo_amount || 0);
    if (v > 0) contractValueByProject[r.project_id] = (contractValueByProject[r.project_id] || 0) + v;
    else if (!(r.project_id in contractValueByProject)) contractValueByProject[r.project_id] = null; // 0/trống = CHƯA NHẬP
  });

  // DOANH THU — CỘNG mọi đợt (ngược cột trên, xem đầu file).
  const claimByProject = {};
  (claims || []).forEach((r) => (claimByProject[r.project_id] = (claimByProject[r.project_id] || 0) + Number(r.amount_before_vat || 0)));

  // CHT/GĐDA/QS: chỉ dự án mình phụ trách. Vai trò cấp công ty: xem hết.
  const summaryProjects = (projects || []).filter((p) => (isSiteLimited ? myProjectIds.has(p.id) : true));

  const summaryRows = summaryProjects.map((p) => {
    const giaTriHD = contractValueByProject[p.id] ?? null; // null = chưa nhập giá trị HĐ trên phiếu claim
    const doanhThu = claimByProject[p.id] || 0;
    const chiPhi = costByProject[p.id] || 0;
    const chenhLech = doanhThu - chiPhi;
    const thuPct = giaTriHD ? (doanhThu / giaTriHD) * 100 : null;
    return { p, giaTriHD, doanhThu, chiPhi, chenhLech, thuPct };
  });

  const tGiaTriHD = summaryRows.reduce((s2, r) => s2 + (r.giaTriHD || 0), 0);
  const tDoanhThu = summaryRows.reduce((s2, r) => s2 + r.doanhThu, 0);
  const tChiPhi = summaryRows.reduce((s2, r) => s2 + r.chiPhi, 0);
  const tChenhLech = tDoanhThu - tChiPhi;

  const tyVnd = (n) => (Number(n) / 1e9).toLocaleString('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  // Chênh lệch 2 số lẻ: 1 số lẻ thì 149 và 126 triệu đều ra "0,1 tỷ".
  const tyVnd2 = (n) => (Number(n) / 1e9).toLocaleString('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct1 = (v) => Number(v).toLocaleString('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  // Dưới 1% ghi "<1" — làm tròn về 0 khiến người đọc tưởng chưa claim đồng nào
  const pctInt = (v) => (v > 0 && v < 1 ? '<1' : Math.round(v).toLocaleString('vi-VN'));

      // Xếp theo chênh lệch từ cao xuống thấp — dự án âm rơi xuống cuối, đúng chỗ người đọc tìm.




      // ============================================================
      // BỐ CỤC 20/11 — trang này CEO và PTGĐ đọc trực tiếp.
      // ⚠️ KHÔNG dựng 3 khối Ngân sách–Thực tế / Phải thu / Phải trả: soi DB 20/11
      //   thấy chỉ 1/11 dự án có BCTC còn hiệu lực, claim không có ô 'CĐT đã trả',
      //   bill không có trạng thái 'đã duyệt, chưa chi'. Vẽ ô trống cho lãnh đạo xem
      //   còn tệ hơn không vẽ.
      // ⚠️ Lấy NGUYÊN số từ summaryRows/tGiaTriHD ở trên, KHÔNG tính lại.
      // ============================================================

  const amRows = summaryRows.filter((r) => r.chenhLech < 0).sort((a, b) => a.chenhLech - b.chenhLech);

      // Ô 'Chênh lệch' tổng đã bỏ 20/11 theo yêu cầu — còn 3 ô, xem chênh lệch theo
      // từng dự án trên biểu đồ. ⚠️ Điện thoại 3 ô MỘT HÀNG, nhãn ngắn lại: bản cũ
      // xếp 2+1 với nhãn dài, 3 con số ăn gần 1/4 màn hình.
  const TILES = [
    { k: IS_MOBILE ? 'Giá trị HĐ' : 'Giá trị hợp đồng đã ký với CĐT', v: tyVnd(tGiaTriHD), color: '',
      f: IS_MOBILE ? '' : `${fmt(tGiaTriHD)} đ` },
    { k: IS_MOBILE ? 'Doanh thu' : 'Doanh thu — CĐT đã xác nhận', v: tyVnd(tDoanhThu), color: '#1b7f3b',
      f: tGiaTriHD ? `đạt ${pct1((tDoanhThu / tGiaTriHD) * 100)}%${IS_MOBILE ? ' HĐ' : ' giá trị hợp đồng'}` : 'chưa có giá trị HĐ' },
    { k: IS_MOBILE ? 'Chi phí' : 'Chi phí — tổng bill các đơn vị', v: tyVnd(tChiPhi), color: '#e5484d',
      f: tDoanhThu ? `bằng ${pct1((tChiPhi / tDoanhThu) * 100)}%${IS_MOBILE ? ' DT' : ' doanh thu'}` : '—' },
  ];
  const tilesHtml = `
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:${IS_MOBILE ? 8 : 14}px;margin-bottom:${IS_MOBILE ? 12 : 16}px">
      ${TILES.map((t) => `<div class="card" style="${IS_MOBILE ? 'padding:10px 11px' : ''}">
        <div class="card-sub" style="margin:0 0 4px;${IS_MOBILE ? 'font-size:11px;white-space:nowrap' : ''}">${t.k}</div>
        <div style="font-size:${IS_MOBILE ? 19 : 29}px;font-weight:800;letter-spacing:-.5px;white-space:nowrap;${t.color ? `color:${t.color}` : ''}">${t.v} tỷ</div>
        ${t.f ? `<div style="font-size:${IS_MOBILE ? 10.5 : 11.5}px;color:var(--gray4);margin-top:4px;white-space:nowrap">${t.f}</div>` : ''}
      </div>`).join('')}
    </div>`;

      // ---- Biểu đồ Doanh thu vs Chi phí ----
      // Xanh lá #1b7f3b (doanh thu) / đỏ #e5484d (chi phí) — đổi 07/12 theo yêu cầu.
      // ⚠️ Đỏ–xanh lá là cặp màu người mù màu đỏ-lục khó phân biệt nhất. Nên CỐ Ý
      //   chọn xanh lá ĐẬM và đỏ SÁNG: lệch nhau về độ sáng, in đen trắng hoặc mắt
      //   mù màu vẫn tách được thanh trên với thanh dưới. Đừng đổi thành xanh lá
      //   sáng hoặc đỏ sẫm — hai thanh sẽ thành một mảng xám như nhau.
      // ⚠️ Số nằm ngay sau mỗi thanh nên BAR_W phải chừa chỗ: thanh dài nhất + nhãn
      //   vẫn chưa chạm cột chênh lệch. Sửa BAR_W mà quên dời LAB_X là chữ đè nhau.
  const chartRows = [...summaryRows].sort((a, b) => b.chenhLech - a.chenhLech);
  const maxChart = Math.max(1, ...chartRows.map((r) => Math.max(r.doanhThu, r.chiPhi)));

      // ⚠️ HAI HÌNH DẠNG KHÁC HẲN, KHÔNG PHẢI MỘT HÌNH THU NHỎ: máy tính xếp NGANG
      //   (tên | thanh | chênh lệch), màn hẹp xếp DỌC (tên+chênh lệch một dòng, hai
      //   thanh nằm dưới). Bê khung 1060px xuống màn 412px thì chữ co còn ~5px.
      //
      // ⚠️ KHUNG MÀN HẸP ĐO THEO BỀ NGANG MÁY, KHÔNG ĐẶT CỨNG (sửa 20/11): IS_MOBILE
      //   trong utils.js xét user-agent, KHÔNG xét bề ngang — màn gập mở ra vẫn là
      //   IS_MOBILE nhưng rộng gấp đôi, khung cứng 400px bị phóng ~1,7 lần, CHỮ TO VỐNG.
      //   Nay lấy innerWidth trừ lề (≈48), chặn trong [330, 760].
  const VPW = (typeof window !== 'undefined' && window.innerWidth) || 400;
  const mobW = Math.max(330, Math.min(VPW - 48, 760));
  const CH = IS_MOBILE
    ? { W: mobW, ROW: 62, BAR_X: 0, BAR_W: mobW - 50, BAR_H: 12, PAD_TOP: 16, PAD_BOT: 24 }
    : { W: 1060, ROW: 50, BAR_X: 262, BAR_W: 420, BAR_H: 14, PAD_TOP: 34, PAD_BOT: 46 };
  const LAB_X = CH.BAR_X + CH.BAR_W + 82;   // mốc cột "Chênh lệch" (chỉ máy tính)
  const chartH = chartRows.length * CH.ROW + CH.PAD_BOT;
  const barLen = (v) => (v > 0 ? Math.max(3, (v / maxChart) * CH.BAR_W) : 0);

  const tickStep = maxChart > 40e9 ? 10e9 : maxChart > 15e9 ? 5e9 : maxChart > 5e9 ? 2e9 : 1e9;
  let gridSvg = '';
  for (let t = 0; t <= maxChart; t += tickStep) {
    const x = CH.BAR_X + (t / maxChart) * CH.BAR_W;
    // Vạch đầu căn trái, vạch cuối căn phải — căn giữa thì nửa chữ số lòi ra
    // ngoài khung svg và bị cắt mất (lỗi thấy trên màn gập 412px).
    const anchor = t === 0 ? 'start' : t + tickStep > maxChart ? 'end' : 'middle';
    gridSvg += `<line x1="${x}" y1="${IS_MOBILE ? 4 : 28}" x2="${x}" y2="${chartH - 18}" stroke="var(--gray2)" stroke-width="1"/>
      <text x="${x}" y="${chartH - 4}" text-anchor="${anchor}" font-size="10.5" fill="var(--gray4)">${t / 1e9}</text>`;
  }

  const tip = (r) => `${esc(r.p.code)} — ${esc(r.p.name)}
Giá trị HĐ: ${r.giaTriHD == null ? 'chưa nhập' : fmt(r.giaTriHD) + ' đ'}
Doanh thu: ${fmt(r.doanhThu)} đ
Chi phí: ${fmt(r.chiPhi)} đ
Chênh lệch: ${r.chenhLech >= 0 ? '+' : '−'}${fmt(Math.abs(r.chenhLech))} đ`;

  const barsSvg = chartRows.map((r, i) => {
    const y = CH.PAD_TOP + i * CH.ROW;
    const neg = r.chenhLech < 0;
    const wDt = barLen(r.doanhThu), wSl = barLen(r.chiPhi);
    const col = neg ? 'var(--red)' : 'var(--green)';
    const chenh = `${neg ? '−' : '+'}${tyVnd2(Math.abs(r.chenhLech))} tỷ`;
    const hd = r.giaTriHD == null ? 'chưa có giá trị HĐ' : `HĐ ${tyVnd(r.giaTriHD)} tỷ`;
    const pctTxt = r.thuPct == null ? '' : `đạt ${pctInt(r.thuPct)}% HĐ`;

    if (IS_MOBILE) {
      // Dòng 1: mã dự án (trái) · chênh lệch (phải). Dòng 2: giá trị HĐ · % HĐ.
      // Dòng 3-4: hai thanh, số ngay sau đuôi thanh.
      return `<g><title>${tip(r)}</title>
      <text x="0" y="${y}" font-size="12.5" font-weight="700" fill="var(--gray7)">${esc(r.p.code)}</text>
      <text x="${CH.W}" y="${y}" text-anchor="end" font-size="12.5" font-weight="700" fill="${col}">${chenh}</text>
      <text x="0" y="${y + 13}" font-size="10" fill="var(--gray4)">${hd}</text>
      <text x="${CH.W}" y="${y + 13}" text-anchor="end" font-size="10" fill="var(--gray4)">${pctTxt}</text>
      <rect x="0" y="${y + 19}" width="${wDt}" height="${CH.BAR_H}" rx="3" fill="#1b7f3b"/>
      <text x="${wDt + 6}" y="${y + 29}" font-size="10.5" font-weight="600" fill="var(--gray7)">${tyVnd2(r.doanhThu)}</text>
      <rect x="0" y="${y + 19 + CH.BAR_H + 2}" width="${wSl}" height="${CH.BAR_H}" rx="3" fill="#e5484d"/>
      <text x="${wSl + 6}" y="${y + 29 + CH.BAR_H + 2}" font-size="10.5" font-weight="600" fill="var(--gray7)">${tyVnd2(r.chiPhi)}</text>
    </g>`;
    }
    return `<g><title>${tip(r)}</title>
      <rect x="0" y="${y - 10}" width="${CH.W}" height="${CH.ROW - 6}" fill="transparent"/>
      <text x="250" y="${y + 12}" text-anchor="end" font-size="13.5" font-weight="700" fill="var(--gray7)">${esc(r.p.code)}</text>
      <text x="250" y="${y + 27}" text-anchor="end" font-size="10.5" fill="var(--gray4)">${hd}</text>
      <rect x="${CH.BAR_X}" y="${y}" width="${wDt}" height="${CH.BAR_H}" rx="4" fill="#1b7f3b"/>
      <text x="${CH.BAR_X + wDt + 7}" y="${y + 12}" font-size="11.5" font-weight="600" fill="var(--gray7)">${tyVnd(r.doanhThu)}</text>
      <rect x="${CH.BAR_X}" y="${y + CH.BAR_H + 2}" width="${wSl}" height="${CH.BAR_H}" rx="4" fill="#e5484d"/>
      <text x="${CH.BAR_X + wSl + 7}" y="${y + CH.BAR_H + 14}" font-size="11.5" font-weight="600" fill="var(--gray7)">${tyVnd(r.chiPhi)}</text>
      <text x="${LAB_X}" y="${y + 13}" font-size="14" font-weight="700" fill="${col}">${chenh}</text>
      <text x="${LAB_X}" y="${y + 29}" font-size="11" fill="var(--gray4)">${r.thuPct == null ? 'chưa có giá trị HĐ' : `đạt ${pctInt(r.thuPct)}% giá trị HĐ`}</text>
    </g>`;
  }).join('');

  const chartHtml = `
    <div class="card" style="margin-bottom:12px${IS_MOBILE ? ';padding:14px 12px' : ''}">
      <div class="card-title" style="margin:0">Doanh thu và chi phí theo dự án</div>
      <div class="card-sub">Xếp theo chênh lệch từ cao xuống thấp · đơn vị: tỷ đồng</div>
      <div style="display:flex;gap:${IS_MOBILE ? 12 : 18}px;margin:10px 0 2px;font-size:${IS_MOBILE ? 11.5 : 13}px;color:var(--gray6);flex-wrap:wrap">
        <span><span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:#1b7f3b;margin-right:6px"></span>Doanh thu${IS_MOBILE ? '' : ' (CĐT xác nhận)'}</span>
        <span><span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:#e5484d;margin-right:6px"></span>Chi phí${IS_MOBILE ? '' : ' (tổng bill các đơn vị)'}</span>
      </div>
      <!-- ⚠️ height cứng + max-width = CH.W + xMinYMin: ba thứ đi liền nhau, bỏ một
           là svg tự phóng theo container và chữ to vống (lỗi màn gập 20/11). -->
      <svg viewBox="0 0 ${CH.W} ${chartH}" width="100%" height="${chartH}"
           preserveAspectRatio="xMinYMin meet"
           style="max-width:${CH.W}px;display:block">${gridSvg}${barsSvg}</svg>
    </div>`;

      // ============================================================
      // ---- Biểu đồ DOANH THU – CHI PHÍ THEO THÁNG (thêm 07/12/2026) --------
      //
      // HAI VẾ LẤY HAI MỐC NGÀY KHÁC NHAU — CỐ Ý, cùng nghĩa "tháng công việc
      // phát sinh" chứ không phải tháng tiền ra vào:
      //   · DOANH THU -> period_month của phiếu claim (KỲ KHỐI LƯỢNG).
      //     KHÔNG dùng confirmed_date: đó là ngày xuất hóa đơn, lệch 1-2 tháng
      //     so với tháng làm ra khối lượng.
      //   · CHI PHÍ   -> created_at của bill (NGÀY LẬP HỒ SƠ). BCH lập bill ngay
      //     sau khi nghiệm thu khối lượng trong tháng nên đây là mốc gần tháng
      //     phát sinh nhất, và 100% bill đều có.
      //     KHÔNG dùng completed_at (ngày duyệt xong): độ trễ duyệt 6-70 ngày
      //     đẩy bill tháng 10 sang tháng 11-12, nhìn biểu đồ ra kết luận ngược.
      //     KHÔNG dùng signed_date (chỉ 37% bill có) và budget_forecast_month
      //     (trống 100%) — đã soi dữ liệu ngày 07/12.
      //
      // ⚠️ val_d LÀ LŨY KẾ TỪ ĐẦU HỢP ĐỒNG. Cộng thẳng val_d theo tháng là đếm
      //   lại toàn bộ công việc cũ ở MỌI tháng, số phồng lên gấp nhiều lần. Phải
      //   lấy HIỆU với đợt liền trước trong cùng chuỗi. Cộng các tháng theo cách
      //   này ra đúng tổng ở ô 'Chi phí' trên cùng (đối chiếu 07/12: 122,84 tỷ).
      //
      // ⚠️ Chuỗi gom y hệt phần tính chi phí ở trên (hợp đồng, hoặc dự án+đối tác
      //   khi chưa gắn hợp đồng). Sửa một chỗ mà quên chỗ kia là hai con số trên
      //   cùng một trang đá nhau.
      // ============================================================
      // Trước 08/2026 chỉ có 165 bill chốt sổ kế toán mà chưa có claim đối ứng —
      // vẽ vào thì 4 tháng đầu chỉ có cột đỏ, người đọc tưởng lỗ nặng.
  const THANG_BAT_DAU = '2026-08';
  const ymThang = (d) => (d ? String(d).slice(0, 7) : '');

      // ⚠️ GOM CHUỖI PHẢI LỌC DỰ ÁN TRƯỚC KHI LẤY HIỆU. Lọc sau khi đã tính hiệu
      //   thì đợt đầu tiên còn lại của dự án sẽ bị tính nguyên cả phần lũy kế của
      //   các đợt đã bị loại — số phồng lên. Chuỗi không bao giờ nằm vắt qua 2 dự án
      //   nên lọc trước là an toàn.
      // ⚠️ 'ALL' KHÔNG CÓ NGHĨA LÀ TOÀN CÔNG TY. Với người chỉ được giao vài dự
      //   án (CHT/GĐDA/QS/QLCP&HĐ chuyên viên), 'ALL' = toàn bộ dự án HỌ ĐƯỢC
      //   XEM, đúng bằng danh sách ở ba thẻ đầu trang và khối theo dự án. Bản cũ
      //   lấy sạch mọi dự án ở nhánh 'ALL' nên đường lũy kế doanh thu vọt lên
      //   mức toàn công ty trong khi phần còn lại của trang chỉ hiện 2 dự án —
      //   hai con số trên cùng một màn hình đá nhau (phát hiện 17/12/2026).
  const duocXemDuAn = (pid) => !isSiteLimited || myProjectIds.has(pid);
  const trongPhamVi = (pid, duAn) => (duAn === 'ALL' ? duocXemDuAn(pid) : pid === duAn);

  function cpTheoThangCua(duAn) {
    const chuoiBill = {};
    validBills.filter((b) => trongPhamVi(b.project_id, duAn)).forEach((b) => {
      const k = b.contract_id || `np:${b.project_id}|${b.partner_id}`;
      (chuoiBill[k] ||= []).push(b);
    });
    const ra = {};
    Object.values(chuoiBill).forEach((ds) => {
      ds.sort((x, y2) => Number(x.period_no || 0) - Number(y2.period_no || 0));
      let luyKeTruoc = 0;
      ds.forEach((b) => {
        const luyKeNay = Math.round(Number(b.val_d || 0) / (1 + (Number(b.vat_rate ?? 8) || 0) / 100));
        const tangThem = luyKeNay - luyKeTruoc;
        luyKeTruoc = luyKeNay;
        const k = ymThang(b.created_at);
        if (k) ra[k] = (ra[k] || 0) + tangThem;
      });
    });
    return ra;
  }
  function dtTheoThangCua(duAn) {
    const ra = {};
    (claims || []).filter((r) => trongPhamVi(r.project_id, duAn)).forEach((r) => {
      const k = ymThang(r.period_month);
      if (k) ra[k] = (ra[k] || 0) + Number(r.amount_before_vat || 0);
    });
    return ra;
  }

      // ⚠️ VẼ LẠI ĐƯỢC NHIỀU LẦN: đổi bộ lọc dự án là gọi lại hàm này rồi thay ruột
      //   thẻ #bodyThang, KHÔNG gọi lại render() — gọi render() sẽ tải lại toàn bộ
      //   dữ liệu từ Supabase chỉ để đổi một biểu đồ.
  function veBieuDoThang(duAn) {
    const dtT = dtTheoThangCua(duAn);
    const cpT = cpTheoThangCua(duAn);
        // Màn hẹp chỉ 6 tháng gần nhất: 12 nhóm cột trên 330px thì mỗi cột còn 4px.
    const ds = [...new Set([...Object.keys(dtT), ...Object.keys(cpT)])]
      .filter((k) => k >= THANG_BAT_DAU)
      .sort()
      .slice(IS_MOBILE ? -6 : -12);
    if (!ds.length) return `<div class="empty-note" style="padding:26px 0">Dự án này chưa có doanh thu hay chi phí nào từ ${THANG_BAT_DAU.slice(5)}/${THANG_BAT_DAU.slice(0, 4)}.</div>`;

        // ---- LŨY KẾ: cộng dồn từ THÁNG ĐẦU TIÊN CÓ DỮ LIỆU, kể cả các tháng nằm
        //   trước mốc hiển thị. Nhờ vậy điểm cuối của đường khớp ĐÚNG hai ô Doanh
        //   thu / Chi phí trên đầu trang. Nếu chỉ cộng trong phạm vi vẽ thì đường
        //   kết thúc ở một con số không có ở đâu khác trên trang, lãnh đạo đối
        //   chiếu không ra.
    const dsAll = [...new Set([...Object.keys(dtT), ...Object.keys(cpT)])].sort();
    const luyDt = {}, luyCp = {};
    let congDt = 0, congCp = 0;
    dsAll.forEach((k) => {
      congDt += dtT[k] || 0; congCp += cpT[k] || 0;
      luyDt[k] = congDt; luyCp[k] = congCp;
    });

        // ⚠️ HAI TRỤC DỌC, HAI THANG ĐO KHÁC NHAU — CỐ Ý.
        //   Trái = số của riêng từng tháng (cột). Phải = lũy kế (đường).
        //   Lũy kế lớn gấp hàng chục lần số tháng; ép chung một thang thì cột tháng
        //   bẹp xuống thành vạch sát đáy, nhìn không ra gì.
        //   => ĐỪNG so chiều cao cột với chiều cao đường, hai thứ khác thang đo.
        // Lề trái/phải chừa thêm ~14px so với bản cũ để nhét TÊN TRỤC dựng đứng.
        // Dòng chú thích "cột = tháng, đường = lũy kế" trước đây nằm dưới tiêu đề,
        // nay bỏ hẳn: đặt thẳng tên lên từng trục thì người đọc biết ngay cột nào
        // đọc theo trục nào, khỏi phải nhớ.
    const M = IS_MOBILE
      ? { W: mobW, H: 226, L: 40, R: 42, T: 18, B: 44 }
      : { W: 1060, H: 272, L: 58, R: 54, T: 26, B: 34 };
    const plotW = M.W - M.L - M.R;
    const plotH = M.H - M.T - M.B;
    const maxTh = Math.max(1, ...ds.map((k) => Math.max(dtT[k] || 0, cpT[k] || 0)));
    const maxLuy = Math.max(1, ...ds.map((k) => Math.max(luyDt[k] || 0, luyCp[k] || 0)));
    const chiaBuoc = (m) => (m > 300e9 ? 100e9 : m > 150e9 ? 50e9 : m > 60e9 ? 20e9 : m > 30e9 ? 10e9 : m > 12e9 ? 5e9 : m > 4e9 ? 2e9 : 1e9);

    let luoiTh = '';
    for (let t = 0; t <= maxTh; t += chiaBuoc(maxTh)) {
      const y = M.T + plotH - (t / maxTh) * plotH;
      luoiTh += `<line x1="${M.L}" y1="${y}" x2="${M.W - M.R}" y2="${y}" stroke="var(--gray2)" stroke-width="1"/>
        <text x="${M.L - 5}" y="${y + 3.5}" text-anchor="end" font-size="${IS_MOBILE ? 9 : 10.5}" fill="var(--gray4)">${t / 1e9}</text>`;
    }
        // Trục phải chỉ vạch ngắn, KHÔNG kẻ ngang hết khung — hai bộ đường kẻ ngang
        // chồng nhau làm biểu đồ rối không đọc được.
    for (let t = 0; t <= maxLuy; t += chiaBuoc(maxLuy)) {
      const y = M.T + plotH - (t / maxLuy) * plotH;
      luoiTh += `<line x1="${M.W - M.R}" y1="${y}" x2="${M.W - M.R + 4}" y2="${y}" stroke="var(--gray3)" stroke-width="1"/>
        <text x="${M.W - M.R + 7}" y="${y + 3.5}" font-size="${IS_MOBILE ? 8.5 : 10}" fill="var(--gray5)">${t / 1e9}</text>`;
    }

        // TÊN TRỤC dựng đứng, tô đúng màu của thứ nó đo: trái màu cột, phải màu
        // đường. Nhờ màu mà không cần đọc chữ cũng biết trục nào của ai.
    const giuaY = M.T + plotH / 2;
    const cTruc = IS_MOBILE ? 9 : 11;
    luoiTh += `
      <text transform="rotate(-90 ${cTruc} ${giuaY})" x="${cTruc}" y="${giuaY}" text-anchor="middle"
            font-size="${IS_MOBILE ? 9 : 11}" font-weight="700" fill="var(--gray6)">Từng tháng (tỷ)</text>
      <text transform="rotate(90 ${M.W - cTruc} ${giuaY})" x="${M.W - cTruc}" y="${giuaY}" text-anchor="middle"
            font-size="${IS_MOBILE ? 9 : 11}" font-weight="700" fill="var(--gray6)">Lũy kế (tỷ)</text>`;

    const nhomW = plotW / ds.length;
    const thanhW = Math.max(5, Math.min(IS_MOBILE ? 15 : 30, nhomW * 0.34));
    const tamX = (i) => M.L + nhomW * i + nhomW / 2;
    const yLuy = (v) => M.T + plotH - (v / maxLuy) * plotH;

        // Thanh + vùng rê chuột. Nhãn số và đường line vẽ RIÊNG ở dưới để nằm đè lên trên.
    const thanhTh = ds.map((k, i) => {
      const dt = dtT[k] || 0, cp = cpT[k] || 0, ch = dt - cp;
      const cx = tamX(i);
      const xDt = cx - thanhW - 1, xCp = cx + 1;
      const hDt = dt > 0 ? Math.max(2, (dt / maxTh) * plotH) : 0;
      const hCp = cp > 0 ? Math.max(2, (cp / maxTh) * plotH) : 0;
      return `<g><title>Tháng ${k.slice(5)}/${k.slice(0, 4)}
Doanh thu tháng: ${fmt(dt)} đ
Chi phí tháng: ${fmt(cp)} đ
Chênh lệch tháng: ${ch >= 0 ? '+' : '−'}${fmt(Math.abs(ch))} đ
───────────
Lũy kế doanh thu: ${fmt(luyDt[k] || 0)} đ
Lũy kế chi phí: ${fmt(luyCp[k] || 0)} đ
Lũy kế chênh lệch: ${(luyDt[k] || 0) - (luyCp[k] || 0) >= 0 ? '+' : '−'}${fmt(Math.abs((luyDt[k] || 0) - (luyCp[k] || 0)))} đ</title>
        <rect x="${cx - nhomW / 2}" y="${M.T}" width="${nhomW}" height="${plotH}" fill="transparent"/>
        <rect x="${xDt}" y="${M.T + plotH - hDt}" width="${thanhW}" height="${hDt}" rx="2" fill="#1b7f3b" opacity="0.88"/>
        <rect x="${xCp}" y="${M.T + plotH - hCp}" width="${thanhW}" height="${hCp}" rx="2" fill="#e5484d" opacity="0.88"/>
      </g>`;
    }).join('');

        // ---- ĐƯỜNG LŨY KẾ (thêm 07/12) ----
        // Cột trả lời "tháng này làm được bao nhiêu", đường lũy kế trả lời "từ đầu
        // tới giờ cộng lại được bao nhiêu, và khoảng cách thu – chi đang doãng ra
        // hay khép lại". Hai đường càng tách xa nhau thì lãi lũy kế càng dày.
        // Đường đọc theo TRỤC PHẢI. Tô đậm hơn thân cột một bậc để nổi lên trên,
        // pointer-events:none để không chắn chuột khỏi vùng rê xem số.
        // Nhãn số nằm đè lên đường line -> viền trắng mỏng quanh chữ cho dễ đọc.
        // paint-order="stroke" bắt trình duyệt vẽ viền TRƯỚC rồi mới tô chữ, không
        // có nó thì viền trắng đè lên chính nét chữ, chữ mảnh đi trông như bị mờ.
    const VIEN = 'stroke="#fff" stroke-width="2.6" paint-order="stroke" stroke-linejoin="round"';
    const diem = (lay) => ds.map((k, i) => `${tamX(i).toFixed(1)},${yLuy(lay(k)).toFixed(1)}`).join(' ');
    const cham = (lay, mau) => ds.map((k, i) =>
      `<circle cx="${tamX(i).toFixed(1)}" cy="${yLuy(lay(k)).toFixed(1)}" r="${IS_MOBILE ? 2.6 : 3.4}" fill="#fff" stroke="${mau}" stroke-width="${IS_MOBILE ? 1.6 : 2}"/>`).join('');
    const layDt = (k) => luyDt[k] || 0, layCp = (k) => luyCp[k] || 0;
        // Ghi số ngay tại điểm cuối hai đường: đó là con số lãnh đạo tìm — tổng
        // doanh thu và tổng chi phí tới nay. Neo 'end' để chữ không lòi khỏi khung.
    const kC = ds[ds.length - 1];
    const lineTh = `<g style="pointer-events:none">
      <polyline points="${diem(layDt)}" fill="none" stroke="#0f5c2a" stroke-width="${IS_MOBILE ? 1.8 : 2.4}" stroke-linejoin="round" stroke-linecap="round"/>
      <polyline points="${diem(layCp)}" fill="none" stroke="#b3261e" stroke-width="${IS_MOBILE ? 1.8 : 2.4}" stroke-linejoin="round" stroke-linecap="round"/>
      ${cham(layDt, '#0f5c2a')}${cham(layCp, '#b3261e')}
      <text x="${tamX(ds.length - 1) - 5}" y="${yLuy(layDt(kC)) - 8}" text-anchor="end" font-size="${IS_MOBILE ? 9 : 11}" font-weight="700" fill="#0f5c2a" ${VIEN}>${tyVnd(layDt(kC))}</text>
      <text x="${tamX(ds.length - 1) - 5}" y="${yLuy(layCp(kC)) + 15}" text-anchor="end" font-size="${IS_MOBILE ? 9 : 11}" font-weight="700" fill="#b3261e" ${VIEN}>${tyVnd(layCp(kC))}</text></g>`;

        // Nhãn số: máy tính đặt TRÊN ĐẦU từng cột. Màn hẹp cột chỉ rộng ~15px nên
        // hai số trên đầu sẽ đè nhau -> dồn xuống MỘT DÒNG dưới nhãn tháng, tô màu
        // theo cột để biết số nào của ai. Bỏ hẳn số thì lãnh đạo đọc trên điện thoại
        // chỉ đoán được chiều cao, không đọc được giá trị.
    const nhanTh = ds.map((k, i) => {
      const dt = dtT[k] || 0, cp = cpT[k] || 0;
      const cx = tamX(i);
      const xDt = cx - thanhW - 1, xCp = cx + 1;
      const hDt = dt > 0 ? Math.max(2, (dt / maxTh) * plotH) : 0;
      const hCp = cp > 0 ? Math.max(2, (cp / maxTh) * plotH) : 0;
      return `<g style="pointer-events:none">
        ${IS_MOBILE
          ? `<text x="${cx}" y="${M.H - 10}" text-anchor="middle" font-size="9" font-weight="700">
               <tspan fill="#1b7f3b">${tyVnd(dt)}</tspan><tspan fill="var(--gray4)"> · </tspan><tspan fill="#e5484d">${tyVnd(cp)}</tspan>
             </text>`
          : `<text x="${xDt + thanhW / 2}" y="${M.T + plotH - hDt - 8}" text-anchor="middle" font-size="10" font-weight="700" fill="#1b7f3b" ${VIEN}>${tyVnd(dt)}</text>
        <text x="${xCp + thanhW / 2}" y="${M.T + plotH - hCp - 8}" text-anchor="middle" font-size="10" font-weight="700" fill="#e5484d" ${VIEN}>${tyVnd(cp)}</text>`}
        <text x="${cx}" y="${M.H - (IS_MOBILE ? 24 : 11)}" text-anchor="middle" font-size="${IS_MOBILE ? 9.5 : 11.5}" fill="var(--gray6)">${k.slice(5)}/${k.slice(2, 4)}</text>
      </g>`;
    }).join('');

    return `<svg viewBox="0 0 ${M.W} ${M.H}" width="100%" height="${M.H}"
         preserveAspectRatio="xMinYMin meet"
         style="max-width:${M.W}px;display:block">${luoiTh}${thanhTh}${lineTh}${nhanTh}</svg>`;
  }

      // Bộ lọc mặc định 'ALL' = toàn công ty. Danh sách dự án lấy từ summaryProjects
      // nên người chỉ được giao vài dự án sẽ chỉ thấy đúng mấy dự án đó.
  const chartThangHtml = `
      <div class="card" style="margin-bottom:12px${IS_MOBILE ? ';padding:14px 12px' : ''}">
        <div class="card-title" style="margin:0">Doanh thu và chi phí theo tháng</div>
        <select class="btn btn-secondary" id="fDuAnThang"
                style="margin:10px 0 2px;${IS_MOBILE ? 'width:100%;max-width:100%;box-sizing:border-box' : 'min-width:300px'}">
          <option value="ALL">Tất cả dự án</option>
          ${summaryProjects.map((p) => `<option value="${p.id}">${esc(p.code)} — ${esc(p.name)}</option>`).join('')}
        </select>
        <div style="display:flex;gap:${IS_MOBILE ? 10 : 16}px;margin:10px 0 2px;font-size:${IS_MOBILE ? 11 : 12.5}px;color:var(--gray6);flex-wrap:wrap">
          <span><span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:#1b7f3b;margin-right:5px"></span>Doanh thu tháng</span>
          <span><span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:#e5484d;margin-right:5px"></span>Chi phí tháng</span>
          <span><span style="display:inline-block;width:16px;height:3px;border-radius:2px;background:#0f5c2a;margin-right:5px;vertical-align:middle"></span>Lũy kế doanh thu</span>
          <span><span style="display:inline-block;width:16px;height:3px;border-radius:2px;background:#b3261e;margin-right:5px;vertical-align:middle"></span>Lũy kế chi phí</span>
        </div>
        <div id="bodyThang">${veBieuDoThang('ALL')}</div>
      </div>`;

      // Khối 'Việc đang chờ xử lý' đã bỏ 20/11 — đã tra được ở tab Duyệt hồ sơ / Hồ sơ của tôi.
      // Khối 'Cam kết theo loại hợp đồng' đã bỏ 01/12 — gộp giá trị hợp đồng theo
      // loại (Đội thi công / Thầu phụ / NCC...) không nói lên điều gì để ra quyết định.

  // ---- Dự án đang âm ---------------------------------------------------------
  const amHtml = amRows.length
    ? `<div class="card" style="margin-bottom:16px">
        <div class="card-title" style="margin:0">${amRows.length} dự án đang âm</div>
        <div class="card-sub">Chi phí đã vượt doanh thu CĐT xác nhận</div>
        ${amRows.map((r) => `
          <div style="border-left:3px solid var(--red);padding:9px 0 9px 12px;margin-top:11px">
            <div style="font-size:13px;font-weight:700;color:var(--red)">${esc(r.p.code)} · −${fmt(Math.abs(r.chenhLech))} đ</div>
            <div style="font-size:12px;color:var(--gray6);margin-top:4px;line-height:1.6">
              Chi phí ${tyVnd(r.chiPhi)} tỷ so với doanh thu ${tyVnd(r.doanhThu)} tỷ${r.thuPct != null ? ` — CĐT mới xác nhận ${pctInt(r.thuPct)}% giá trị hợp đồng` : ' — dự án chưa có hợp đồng CĐT'}.
            </div>
          </div>`).join('')}
      </div>`
    : '';


      // Nén cho vừa MỘT màn hình (20/11): chỉ thu padding, KHÔNG thu cỡ chữ số tiền
      // — lãnh đạo đọc con số, không đọc khoảng trắng.
  const compactCss = `<style>
    #dashCompact .card{margin-bottom:12px}
    #dashCompact td{padding:7px 10px}
    #dashCompact th{padding:7px 10px}
    #dashCompact .card-sub{margin-bottom:8px}
  </style>`;

  container.innerHTML =
    compactCss +
    '<div id="dashCompact">' +
    tilesHtml +
    (IS_MOBILE
      ? chartHtml + chartThangHtml + amHtml
      : `<div style="display:grid;grid-template-columns:minmax(0,2.2fr) minmax(300px,1fr);gap:16px;align-items:start">
           <div>${chartHtml}${chartThangHtml}</div>
           <div>${amHtml}</div>
         </div>`) +
    '</div>';

      // Đổi dự án -> vẽ lại RIÊNG ruột biểu đồ tháng. Không đụng tới phần còn lại
      // của trang và không gọi lại Supabase.
  const selThang = container.querySelector('#fDuAnThang');
  selThang?.addEventListener('change', () => {
    const body = container.querySelector('#bodyThang');
    if (body) body.innerHTML = veBieuDoThang(selThang.value);
  });
}
