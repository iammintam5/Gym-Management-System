# Aura Gym — Gym Management System

Hệ thống quản lý phòng gym dành cho quản trị viên, lễ tân, huấn luyện viên và hội viên. Dự án được phát triển trong học phần **Phân tích và Thiết kế Hệ thống**, sử dụng kiến trúc monorepo với Next.js, NestJS và PostgreSQL trên Supabase.

## Tính năng

- **Quản lý hội viên:** đăng ký, cập nhật hồ sơ và chụp ảnh nhận diện tại quầy.
- **Quản lý gói tập:** đăng ký, kích hoạt, gia hạn nối tiếp, bảo lưu và hủy gói; quyền vào Gym không giới hạn số lượt trong thời hạn gói.
- **Thu ngân:** thanh toán bằng tiền mặt hoặc chuyển khoản, xuất biên lai và xử lý hoàn tiền theo phân quyền.
- **Check-in khuôn mặt:** nhận diện tự động tại trạm camera, kiểm tra quyền vào phòng tập và đồng bộ kết quả về màn lễ tân.
- **Lớp học nhóm:** quản lý lịch học, huấn luyện viên, sức chứa, đặt chỗ và điểm danh.
- **Hạn mức lớp nhóm:** theo dõi số buổi được cấp, giữ chỗ, sử dụng và hoàn lại; check-in Gym không trừ buổi.
- **Báo cáo:** doanh thu, lượt check-in, tình hình lớp học và hoạt động giảng dạy.

## Vai trò người dùng

| Vai trò   | Quyền sử dụng chính                                                             |
| --------- | ------------------------------------------------------------------------------- |
| `ADMIN`   | Quản lý hệ thống, nhân viên, HLV, gói tập, lớp học, báo cáo và hoàn tiền        |
| `STAFF`   | Quản lý hồ sơ hội viên, bán/gia hạn gói, thu ngân, bảo lưu và theo dõi check-in |
| `TRAINER` | Theo dõi lịch dạy, danh sách học viên và điểm danh lớp được phân công           |
| `MEMBER`  | Xem hồ sơ, gói tập, thanh toán, đặt/hủy lớp và gửi yêu cầu bảo lưu              |

## Công nghệ

| Thành phần          | Công nghệ                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Frontend            | Next.js 16, React 19, Tailwind CSS, TanStack Query, Zustand                                                |
| Backend             | NestJS 11, TypeScript, JWT, Swagger                                                                        |
| Database            | Supabase PostgreSQL, Prisma ORM 7                                                                          |
| Nhận diện khuôn mặt | Python, ONNX Runtime, InsightFace `buffalo_m` phía server; `face-api` phát hiện sự hiện diện ở trình duyệt |
| Monorepo            | pnpm workspaces, Turborepo                                                                                 |
| Chất lượng mã nguồn | ESLint, Prettier, TypeScript strict mode, Node.js Test Runner                                              |

Web truy cập dữ liệu thông qua API NestJS. API kết nối PostgreSQL trên Supabase bằng Prisma; xác thực và phân quyền được xử lý bằng JWT tại backend.

## Cấu trúc thư mục

```text
Gym-Management-System/
├── apps/
│   ├── api/                  # NestJS API và integration tests
│   └── web/                  # Next.js web application
├── packages/
│   ├── contracts/            # Kiểu dữ liệu và quy tắc nghiệp vụ dùng chung
│   ├── database/             # Prisma schema, migrations và seed
│   ├── ui/                   # Thành phần giao diện dùng chung
│   ├── eslint-config/
│   └── typescript-config/
├── scripts/                  # Thiết lập môi trường và chạy demo
├── deploy/                   # Đóng gói container và hướng dẫn triển khai
├── .env.example
├── pnpm-workspace.yaml
└── turbo.json
```

## Cài đặt

### Yêu cầu

- Node.js **>= 22.12.0**; khuyến nghị Node.js 24 để đồng nhất với CI.
- pnpm **10.32.1**.
- Database PostgreSQL trên Supabase và chuỗi kết nối được cấp cho project.
- Trình duyệt hỗ trợ camera để sử dụng chụp ảnh và check-in khuôn mặt.

### 1. Cài dependencies

```bash
git clone https://github.com/iammintam5/Gym-Management-System.git
cd Gym-Management-System
npm install -g pnpm@10.32.1
pnpm install --frozen-lockfile
pnpm env:setup
```

### 2. Cấu hình môi trường

`pnpm env:setup` tạo `.env` ở thư mục gốc và sinh JWT secret. Điền chuỗi kết nối PostgreSQL của project Supabase vào `DATABASE_URL` trước khi chạy các lệnh database.

Các biến kết nối trong `.env`:

```dotenv
NODE_ENV=development
API_PORT=4100
WEB_ORIGIN=http://localhost:3000
DATABASE_URL="<SUPABASE_POSTGRES_CONNECTION_STRING>"
NEXT_PUBLIC_API_URL=http://127.0.0.1:4100/api
```

Thay `<SUPABASE_POSTGRES_CONNECTION_STRING>` bằng chuỗi kết nối thực tế. Giữ hai JWT secret riêng biệt do script sinh; không đưa chuỗi kết nối hoặc secret lên Git.

Tạo `apps/web/.env.local`:

```dotenv
API_INTERNAL_URL=http://127.0.0.1:4100/api
NEXT_PUBLIC_API_URL=http://127.0.0.1:4100/api
```

`API_INTERNAL_URL` là địa chỉ API mà proxy của Next.js sử dụng. Nếu đổi cổng backend, cập nhật đồng bộ các URL API. Với cấu hình Supabase này, không cần khởi động PostgreSQL local hoặc Docker để chạy ứng dụng.

### 3. Chuẩn bị database

```bash
pnpm db:validate
pnpm db:generate
pnpm db:deploy
```

`db:deploy` áp dụng các migration còn thiếu vào database được cấu hình trong `DATABASE_URL`.

Lệnh `pnpm db:seed` chỉ dành cho database phát triển/demo có thể đặt lại: **script xóa dữ liệu nghiệp vụ hiện có rồi nạp dữ liệu mẫu**. Không chạy seed trên database Supabase đang chứa dữ liệu cần giữ.

## Chạy ứng dụng

### Development

```bash
pnpm dev
```

### Demo production

```bash
pnpm demo
```

Lệnh build và khởi động cả API lẫn web. Để sử dụng lại bản build hiện có:

```bash
pnpm demo:start
```

Nhấn **Ctrl+C** để dừng demo. Chỉ chạy một phiên dev hoặc demo tại cùng thời điểm. Build lại sau khi thay đổi mã nguồn hoặc cấu hình build.

### Địa chỉ truy cập

| Thành phần         | Địa chỉ theo cấu hình trên                               |
| ------------------ | -------------------------------------------------------- |
| Web                | `http://localhost:3000`                                  |
| Đăng nhập          | `http://localhost:3000/login`                            |
| API                | `http://localhost:4100/api`                              |
| Swagger            | `http://localhost:4100/api/docs`                         |
| Health check       | `http://localhost:4100/api/health`                       |
| Camera check-in    | `http://localhost:3000/camera/scan?station=front-desk`   |
| Camera đăng ký ảnh | `http://localhost:3000/camera/enroll?station=front-desk` |

Camera cần được cấp quyền truy cập và chạy trong ngữ cảnh an toàn (`localhost` hoặc HTTPS). Trạm camera và màn lễ tân phải sử dụng cùng mã trạm.

## Cấu hình nhận diện khuôn mặt

Luồng camera mới cần Python **3.12**, hai model ONNX và bucket Supabase Storage **private**. Các màn nghiệp vụ khác vẫn có thể khởi động khi AI chưa được cấu hình; nhận diện mới sẽ báo chưa sẵn sàng.

### Cài runtime và tải model

Chạy từ thư mục gốc trên Windows PowerShell:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r deploy/render/requirements.txt
.\.venv\Scripts\python.exe deploy/render/download-models.py apps/api/src/modules/face-recognition/runtime/buffalo_m/buffalo-m-manifest.json .models/buffalo_m
```

Trên Linux/macOS dùng `python3.12 -m venv .venv` và `.venv/bin/python` cho hai lệnh còn lại. Script tải pack chính thức, xác minh SHA-256 của archive và từng model, chỉ giữ `det_2.5g.onnx` cùng `w600k_r50.onnx`. Không đưa `.venv/`, `.models/` hoặc file `.onnx` lên Git.

Trong `.env` gốc, điền đường dẫn tuyệt đối phù hợp với máy:

```dotenv
FACE_V2_PYTHON_PATH=C:/path/to/project/.venv/Scripts/python.exe
FACE_V2_MODEL_DIR=C:/path/to/project/.models/buffalo_m
FACE_V2_WARMUP_ON_BOOT=true
FACE_V2_STARTUP_TIMEOUT_MS=45000
FACE_V2_INFERENCE_TIMEOUT_MS=5000
FACE_V2_QUEUE_SIZE=4
FACE_V2_INTRA_THREADS=4
FACE_STORAGE_PROVIDER=supabase
FACE_STORAGE_SUPABASE_URL=https://PROJECT_REF.supabase.co
FACE_STORAGE_SERVICE_ROLE_KEY=replace-with-server-only-service-role-key
FACE_STORAGE_BUCKET=face-enrollments-private
```

Tạo bucket private trùng tên cấu hình, giới hạn mỗi file **1 MB**, cho phép MIME `image/jpeg`. Ảnh được nén trên điện thoại trước khi gửi; API tiếp tục kiểm tra dung lượng, kích thước, chất lượng và danh tính. Database và Storage phải thuộc cùng project Supabase. Service-role key chỉ được đặt phía API, không đặt trong `NEXT_PUBLIC_*` hoặc biến môi trường của frontend.

Chạy các migration đã có bằng `pnpm db:deploy` trước khi dùng camera mới. Ảnh/vector 128 chiều cũ không tự chuyển thành enrollment 512 chiều: lễ tân cần xử lý theo quy trình đồng ý thu ảnh và đăng ký lại. Không tự sao chép dữ liệu sinh trắc học giữa các project.

Code thư viện InsightFace dùng giấy phép MIT; trọng số pretrained có điều kiện **non-commercial research** riêng. Xem [thông báo giấy phép runtime](apps/api/src/modules/face-recognition/runtime/buffalo_m/LICENSE.buffalo_m.txt) trước khi tải và sử dụng. Dự án này dùng cho đồ án có lễ tân giám sát; không có chứng nhận chống giả mạo hoặc cam kết độ chính xác trên quần thể.

### Ghép điện thoại với quầy

1. Laptop mở màn lễ tân, điện thoại đăng nhập Staff/Admin trên cùng frontend.
2. Frontend trên điện thoại phải dùng HTTPS được Safari/Chrome tin cậy. Khi chạy qua Wi-Fi nội bộ, cấu hình reverse proxy/chứng chỉ cho địa chỉ hoặc tên miền của laptop; `http://IP-LAN` không đáp ứng điều kiện truy cập camera. Khóa chứng chỉ được giữ ngoài Git.
3. Tại quầy chọn trạm và tạo mã ghép, rồi nhập mã tại `/camera/scan` trên điện thoại. Một phiên kết nối dùng cho cả check-in và chụp hồ sơ. Khi quầy mở phiên chụp đăng ký/thay ảnh, điện thoại tự chuyển sang `/camera/enroll`; gửi ảnh thành công, hủy hoặc đóng phiên chụp sẽ trở lại check-in mà không nhập mã mới. Đích hồ sơ và xác nhận đồng ý lưu khuôn mặt do quầy chọn.
4. Camera tự nhận diện khi có người vào khung. API xác định hội viên, kiểm tra tài khoản, gói đã thanh toán, bảo lưu và quyền Gym trước khi xác nhận; điện thoại không tự chọn danh tính.

Quét lại trong 60 giây có thể xác nhận thành công trên lượt vừa ghi nhận sau khi kiểm tra lại quyền vào tập, không tạo lượt trùng. Check-in Gym không trừ hạn mức lớp nhóm. Khi không nhận diện được, lễ tân sử dụng check-in thủ công theo phân quyền.

Quầy và điện thoại phải dùng cùng backend và mã trạm. Khởi động lại/scale-to-zero API làm mất phiên ghép trong bộ nhớ, cần tạo mã mới. Để xuất số đo khi nghiệm thu, thêm `&measure=1` vào URL camera; số đo không thay thế đánh giá độ chính xác nhiều người.

## Triển khai container

Xem [đóng gói API + ONNX](deploy/render/README.md) và [triển khai Azure](deploy/azure/README.md). Image yêu cầu cấu hình Supabase và JWT secrets ở runtime; không tự chạy migrations hoặc seed. PostgreSQL tiếp tục chạy trên Supabase.

Khi dùng `sslmode=verify-full`, giữ xác minh TLS/hostname. Image đã có public Supabase CA. Nếu Node chạy trực tiếp cần CA này, đặt `NODE_EXTRA_CA_CERTS` **trước khi khởi chạy tiến trình** tới file `deploy/render/supabase-root-2021.crt`; đây là CA public cho database, khác với chứng chỉ HTTPS trên điện thoại.

## Tài khoản demo

Các tài khoản sau có trong dữ liệu seed. Khả năng đăng nhập phụ thuộc vào dữ liệu đã được khởi tạo trong database đang kết nối.

| Vai trò         | Email            | Mật khẩu        |
| --------------- | ---------------- | --------------- |
| Quản trị viên   | `admin@gym.com`  | `Admin@123456`  |
| Lễ tân          | `staff@gym.com`  | `Staff@123456`  |
| Huấn luyện viên | `pt@gym.com`     | `Pt@123456`     |
| Hội viên        | `member@gym.com` | `Member@123456` |

Chỉ sử dụng các tài khoản này trong môi trường phát triển/demo.

## Kiểm thử

Chạy các lệnh tuần tự từ thư mục gốc, sau khi dừng dev/demo:

```bash
pnpm db:generate
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Bộ kiểm thử gồm contracts, web, integration API và runner demo. Integration API sử dụng PostgreSQL tạm riêng biệt, không sử dụng database Supabase của ứng dụng. Trên Linux cần có `pg_config` và các binary PostgreSQL server (`initdb`, `postgres`, `pg_ctl`), chạy bằng người dùng không phải root. Windows/macOS sử dụng binary từ dependency `embedded-postgres`.

## Lệnh thường dùng

| Lệnh                | Chức năng                     |
| ------------------- | ----------------------------- |
| `pnpm dev`          | Phát triển với hot reload     |
| `pnpm demo`         | Build và chạy demo production |
| `pnpm demo:start`   | Chạy bản build hiện có        |
| `pnpm build`        | Build toàn bộ monorepo        |
| `pnpm typecheck`    | Kiểm tra kiểu dữ liệu         |
| `pnpm lint`         | Kiểm tra ESLint               |
| `pnpm test`         | Chạy bộ kiểm thử              |
| `pnpm format:check` | Kiểm tra định dạng mã nguồn   |
| `pnpm db:generate`  | Sinh Prisma Client            |
| `pnpm db:deploy`    | Áp dụng migration             |
| `pnpm db:studio`    | Mở Prisma Studio              |

## Đóng góp

1. Tạo nhánh `feature/<ten-chuc-nang>` hoặc `fix/<ten-loi>` từ `main`.
2. Định nghĩa các kiểu dữ liệu dùng chung trong `packages/contracts` trước khi sửa API/web.
3. Bổ sung kiểm thử phù hợp và hoàn thành các bước kiểm tra trước Pull Request.
4. Chia commit theo chức năng, mô tả rõ thay đổi và cách kiểm chứng trong Pull Request.

Không commit `.env`, thông tin truy cập Supabase, log, cache hoặc thư mục build. Giữ nguyên các migration đã phát hành và giấy phép đi kèm tài nguyên nhận diện. Thư mục `docs/` được giữ local theo quy ước của repo.
