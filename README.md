# agy-xingchi

Cài **XingchiAPI** gọn nhất cho cả **agy CLI**, **Antigravity Desktop** và **Antigravity IDE** — chỉ cần truyền API key.

## Yêu cầu / Requirements

- **Node.js >= 22**
- **XingchiAPI key** (`sk-...`)

## Cài đặt nhanh (chỉ truyền API key) / Quick Install

### Windows (PowerShell)

```powershell
$env:XINGCHI_API_KEY="sk-your-key"; irm https://github.com/vodacthe/agy-xingchi/releases/latest/download/install.ps1 | iex
```

Nếu Antigravity Desktop đang mở, sau khi đóng app chạy thêm:

```powershell
agy-xingchi install --target desktop --wait
```

### macOS / Linux

```bash
curl -fsSL https://github.com/vodacthe/agy-xingchi/releases/latest/download/install.sh | bash -s -- --api-key "sk-your-key"
```

### Cài trực tiếp từ GitHub Release npm package

```bash
npm i -g https://github.com/vodacthe/agy-xingchi/releases/latest/download/agy-xingchi.tgz
agy-xingchi install --api-key "sk-your-key"
```

## Tính năng chính

- **Tự đồng bộ model** từ `https://api.xingchiapi.com/v1/models` và tự chọn format (`responses`, `anthropic`, `openai`).
- **Tương thích cả 3 nền tảng** từ một file cấu hình mã hóa AES-256-GCM dùng chung (`~/.gemini/antigravity/custom_models.json`):
  - **agy CLI**: bật local proxy `127.0.0.1:50999` + cấu hình `CLOUD_CODE_URL`.
  - **Antigravity IDE**: cấu hình `jetski.cloudCodeUrl` + vá hub launcher sạch, có backup để rollback.
  - **Antigravity Desktop**: vá `app.asar` an toàn (lưu backup SHA-256), hiện thanh nhập key & đồng bộ ngay trong **Settings -> Models & Usage**, tìm kiếm trong Model Picker, và hiển thị **USD budget/balance** trong **View Usage**.
- **Xem quota / budget USD còn lại** từ `GET https://api.xingchiapi.com/v1/usage` (trên CLI lẫn trong popup **View Usage** của Desktop).

## Lệnh CLI

```bash
agy-xingchi install --api-key "sk-..."   # cài + đồng bộ tất cả (cli, ide, desktop)
agy-xingchi add gpt-6.3-astra            # thêm model thủ công (mặc định responses)
agy-xingchi models                       # xem danh sách model đã lưu
agy-xingchi remove gpt-6.3-astra         # xóa model đã lưu
agy-xingchi cli [args...]                # mở agy CLI đã trỏ sẵn qua proxy Xingchi
agy-xingchi quota                        # xem budget / số dư USD còn lại
agy-xingchi sync [--api-key "sk-..."]    # đồng bộ lại danh sách model
agy-xingchi status                       # kiểm tra trạng thái proxy, CLI, IDE, Desktop
agy-xingchi uninstall                    # gỡ sạch và khôi phục file gốc
```

## License

Apache-2.0 — rút gọn và phát triển chuyên biệt cho XingchiAPI từ [antigravity-add-model](https://github.com/vahapogut/antigravity-add-model).
