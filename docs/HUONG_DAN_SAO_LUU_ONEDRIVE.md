# Sao lưu OneDrive mỗi đêm – hướng dẫn cài đặt

Mỗi đêm 00:00, hàm `onedrive-backup` chép toàn bộ file đính kèm của app (Cloudflare R2) sang OneDrive và xuất số liệu các bảng ra CSV. Cài một lần, khoảng 20 phút.

## Kết quả trên OneDrive

```
VELA_HSTC/
  _index/danh_muc_file.csv          ← mỗi file một dòng: dự án, đối tác, số HĐ, đợt, đường dẫn
  _Du lieu/2026-12-09/bills.csv …   ← số liệu các bảng, mỗi ngày một thư mục
  TTHC2.3(BLOCKA)/
    PHẠM VĂN BÌNH/
      TTHC2.3(BLOCKA)_ĐTC_VELA-PHAMVANBINH_01/
        00_Hop dong/                ← file hợp đồng (phụ lục nằm trong thư mục con)
        Dot 01/ Dot 02/ …           ← file của từng bill
    _To trinh/<số tờ trình>/
  _Da xoa/                          ← file đã xóa trên app (không bao giờ xóa hẳn)
```

## Bước 1 – Đăng ký ứng dụng trên Azure (miễn phí)

1. Mở https://portal.azure.com, đăng nhập bằng tài khoản Microsoft có OneDrive 1 TB.
2. Tìm **App registrations** → **New registration**:
   - Name: `VELA HSTC Backup`
   - Supported account types: **Personal Microsoft accounts only**
   - Redirect URI: để trống → **Register**
3. Chép **Application (client) ID** (dạng `xxxxxxxx-xxxx-…`).
4. Menu **Authentication** → **Allow public client flows** = **Yes** → **Save**.
5. Menu **API permissions** → **Add a permission** → **Microsoft Graph** → **Delegated permissions** → tick **Files.ReadWrite** và **offline_access** → **Add permissions**.

Không cần tạo subscription hay nhập thẻ.

## Bước 2 – Thêm secret trong Supabase

Supabase → dự án VELA_HSTC → **Edge Functions** → **Secrets** → thêm:

| Tên | Giá trị |
|---|---|
| `MS_CLIENT_ID` | Application (client) ID ở bước 1 |
| `BACKUP_CRON_SECRET` | Chuỗi ngẫu nhiên ≥ 32 ký tự (dùng trình tạo mật khẩu). Ghi lại để dùng ở bước 4 |

Bốn secret `R2_…` đã có sẵn từ hàm `r2-storage`, hàm mới dùng lại.

## Bước 3 – Deploy hàm `onedrive-backup`

Supabase → **Edge Functions** → **Deploy a new function** → **Via Editor**:
- Tên: `onedrive-backup`
- Dán toàn bộ nội dung `supabase/functions/onedrive-backup/index.ts` → **Deploy**
- Vào **Details** của hàm → tắt **Enforce JWT Verification** (hàm tự kiểm tra: chỉ Admin hoặc lịch chạy có secret mới gọi được) → **Save**

## Bước 4 – Chạy SQL tạo bảng theo dõi và lịch chạy

Mở `supabase/sql/onedrive_backup.sql`, thay `<CHUOI_BI_MAT>` bằng đúng chuỗi `BACKUP_CRON_SECRET` ở bước 2, rồi chạy trong **SQL Editor**. Cuối file có câu kiểm tra: phải thấy job `onedrive-backup-nightly`, lịch `*/10 17-21 * * *`.

## Bước 5 – Kết nối OneDrive và chạy thử

1. Merge pull request này để app có thẻ **Sao lưu OneDrive** (tab **Người dùng** → **Khai báo**, chỉ Admin thấy).
2. Bấm **Kết nối OneDrive** → mở link hiện ra, nhập mã, đăng nhập đúng tài khoản OneDrive, bấm **Accept**. Thẻ tự báo "Đã kết nối".
3. Bấm **Sao lưu ngay** để chạy thử. Lần đầu khoảng 3 GB nên chạy nhiều lượt; phần còn lại tự làm tiếp lúc 00:00.

## Vận hành

- Lịch: 00:00 → 04:50 (giờ VN), mỗi 10 phút một lượt. Lượt nào hết việc thì thoát ngay.
- File lỗi được thử lại tối đa 5 lần; danh sách lỗi xem trong thẻ Sao lưu OneDrive.
- File > 150 MB không tự chép (ghi lỗi để chép tay).
- Mã kết nối Microsoft tự gia hạn mỗi lần chạy. Nếu thẻ báo lỗi "cần kết nối lại" (để quá 90 ngày không chạy, hoặc đổi mật khẩu Microsoft) → bấm **Kết nối OneDrive** lại.
- Đổi thư mục gốc: `update onedrive_backup_state set root_folder = 'TEN_MOI';`
- Tạm dừng: `select cron.unschedule('onedrive-backup-nightly');`
