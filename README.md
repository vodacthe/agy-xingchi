# agy-xingchi

Cài **XingchiAPI** hoặc **Beeknoee** gọn nhất cho cả **agy CLI**, **Antigravity Desktop** và **Antigravity IDE** — chỉ cần truyền API key.

Một codebase, hai provider. Dùng chung file cấu hình mã hóa, chung proxy `127.0.0.1:50999`, chung bộ vá Desktop/IDE. Model của hai provider sống cạnh nhau trong cùng `custom_models.json`.

## Yêu cầu / Requirements

- **Node.js >= 22**
- API key của provider: **XingchiAPI** (`sk-...`) hoặc **Beeknoee** (`sk-bee-...`)

## Cài đặt nhanh

### Beeknoee — Windows (PowerShell)

```powershell
$env:BEEKNOEE_API_KEY="sk-bee-your-key"; irm https://github.com/vodacthe/agy-xingchi/releases/latest/download/install-beeknoee.ps1 | iex
```

### Beeknoee — macOS / Linux

```bash
BEEKNOEE_API_KEY="sk-bee-your-key" bash -c "curl -fsSL https://github.com/vodacthe/agy-xingchi/releases/latest/download/install-beeknoee.sh | bash"
```

### XingchiAPI — Windows (PowerShell)

```powershell
$env:XINGCHI_API_KEY="sk-your-key"; irm https://github.com/vodacthe/agy-xingchi/releases/latest/download/install.ps1 | iex
```

### XingchiAPI — macOS / Linux

```bash
curl -fsSL https://github.com/vodacthe/agy-xingchi/releases/latest/download/install.sh | bash -s -- --api-key "sk-your-key"
```

### Cài cả hai provider

Installer chọn provider theo `--provider` / `AGY_PROVIDER`, không có thì theo key có mặt (`BEEKNOEE_API_KEY` một mình → Beeknoee, còn lại → Xingchi). Cài thêm provider thứ hai sau đó bằng một lệnh sync — không cần chạy lại installer:

```bash
agy-xingchi sync --api-key "sk-xingchi-key"
agy-beeknoee sync --api-key "sk-bee-key"
```

### Cài trực tiếp từ GitHub Release npm package

```bash
npm i -g https://github.com/vodacthe/agy-xingchi/releases/latest/download/agy-xingchi.tgz
agy-xingchi install --api-key "sk-your-key"              # XingchiAPI
agy-beeknoee install --api-key "sk-bee-your-key"         # Beeknoee
```

Nếu Antigravity Desktop đang mở, sau khi đóng app chạy thêm:

```powershell
agy-xingchi install --target desktop --wait
agy-beeknoee install --target desktop --wait
```

## Beeknoee

Model Beeknoee dùng chuẩn **OpenAI Chat Completions** tại `https://platform.beeknoee.com/v1`, nên proxy chạy thẳng qua translator `openai`.

- **Sync tự động**: `GET /v1/models` (368 model tính đến bản này), kèm metadata `context_window`, `supports_vision`, `supports_thinking`.
- **Giá lấy từ catalog công khai**: trang `/text-embedding-models`, `/image-video-models`, `/audio-models` nhúng payload RSC; Thần parse ra `inputPrice`/`outputPrice`/`fixedPriceVND`/`pricingTiers`/`discountPercent` rồi quy về VND theo công thức của chính site (tỷ giá 26.000đ/USD, hệ số token tham chiếu 260).
- **Sắp xếp**: model **FREE lên đầu**, sau đó **giá rẻ → mắc**. Model không có giá xếp cuối. Áp dụng cho cả list trong Settings, flyout trong Model Picker và output `agy-beeknoee models`.
- **Nhãn giá**: `FREE`, `FREE (5đ/req)`, `130đ/req`, `$0.1/$0.4`, `$5/1M`.
- **Không đụng model Xingchi**: `syncBeeknoee` chỉ thay các entry provider `beeknoee`, `syncXingchi` chỉ thay entry `xingchi`. Key đã mã hóa của provider còn lại giữ nguyên.

### Lệnh Beeknoee

```bash
agy-beeknoee install --api-key "sk-bee-..."          # cài + sync + cấu hình cli/ide/desktop
agy-beeknoee sync [--api-key "sk-bee-..."]           # đồng bộ lại danh sách model + giá
agy-beeknoee add bee-tok/deepseek-v4.1-flash-1214    # thêm tay một model
agy-beeknoee effort high [model-id]                  # đổi reasoning effort
agy-beeknoee models                                  # liệt kê: tên, format, trạng thái, giá
agy-beeknoee remove <model-id|tên>                   # xóa model Beeknoee
agy-beeknoee cli [agy args...]                       # mở agy CLI qua proxy Beeknoee
agy-beeknoee status                                  # trạng thái proxy, CLI, IDE, Desktop + số model
agy-beeknoee proxy <start|stop|status|run> [--port 50999]
```

Mọi lệnh trên tương đương `agy-xingchi beeknoee <lệnh>`.

Trong **Antigravity Desktop → Settings → Models & Usage** có thêm khối **Beeknoee**: ô nhập key, nút **Sync Beeknoee**, ô thêm model thủ công (format + effort). Model Picker có mục **Beeknoee** riêng, badge giá trên từng dòng, sắp xếp free-first.

## Tính năng chính

- **Tự đồng bộ model** từ `https://api.xingchiapi.com/v1/models` (XingchiAPI) và `https://platform.beeknoee.com/v1/models` (Beeknoee), tự chọn format (`responses`, `anthropic`, `openai`).
- **Tương thích cả 3 nền tảng** từ một file cấu hình mã hóa AES-256-GCM dùng chung (`~/.gemini/antigravity/custom_models.json`):
  - **agy CLI**: bật local proxy `127.0.0.1:50999` + cấu hình `CLOUD_CODE_URL`.
  - **Antigravity IDE**: cấu hình `jetski.cloudCodeUrl` + vá hub launcher sạch, có backup để rollback.
  - **Antigravity Desktop**: vá `app.asar` an toàn (lưu backup SHA-256), hiện thanh nhập key & đồng bộ ngay trong **Settings → Models & Usage**, tìm kiếm trong Model Picker.
- **Xem quota / budget USD còn lại** (chỉ XingchiAPI) từ `GET https://api.xingchiapi.com/v1/usage`, trên CLI (`agy-xingchi quota`) lẫn trong popup **View Usage** của Desktop.

## Lệnh CLI (XingchiAPI)

```bash
agy-xingchi install --api-key "sk-..."   # cài + đồng bộ tất cả (cli, ide, desktop)
agy-xingchi add gpt-6.3-astra            # thêm model thủ công (mặc định responses)
agy-xingchi models                       # xem danh sách model đã lưu (kèm giá nếu có)
agy-xingchi remove gpt-6.3-astra         # xóa model đã lưu
agy-xingchi cli [args...]                # mở agy CLI đã trỏ sẵn qua proxy
agy-xingchi quota                        # xem budget / số dư USD còn lại
agy-xingchi sync [--api-key "sk-..."]    # đồng bộ lại danh sách model
agy-xingchi status                       # trạng thái proxy, CLI, IDE, Desktop + số model mỗi provider
agy-xingchi uninstall                    # gỡ sạch và khôi phục file gốc
```

## Cấu trúc

```
bin/agy-xingchi.mjs          CLI chính (có namespace `beeknoee`)
bin/agy-beeknoee.mjs         shim: `agy-beeknoee x` → `agy-xingchi beeknoee x`
src/providers.ts             preset provider (xingchi, beeknoee, custom)
src/xingchi.ts               sync/quota/format cho XingchiAPI
src/beeknoee.ts              sync/parse giá/sort cho Beeknoee
src/modelManagement.ts       sync, add, probe, resolve key theo provider
src/modelStore.ts            lưu mã hóa, replaceMatching (không xóa chéo provider)
src/customPreload.ts         UI Desktop: settings bar, Model Picker, badge giá
scripts/deploy.mjs           vá app.asar Desktop có backup/rollback
install.ps1 / install.sh     installer dùng chung, chọn provider
install-beeknoee.*           wrapper gọi installer với --provider beeknoee
```

## License

Apache-2.0 — rút gọn và phát triển chuyên biệt cho XingchiAPI từ [antigravity-add-model](https://github.com/vahapogut/antigravity-add-model), mở rộng thêm provider Beeknoee.
