# Smart Dark – Tự động nền tối

Extension Chrome (Manifest V3) tự nhận diện nền của tab:

- **Trang nền sáng** → chuyển sang nền tối, chữ được đẩy lên **trắng tuyệt đối** `#fff`, alpha = 1.
- **Trang vốn đã tối** → không chỉnh sửa gì.

## Cài đặt

1. Mở `chrome://extensions`
2. Bật **Developer mode** (góc trên bên phải)
3. Bấm **Load unpacked** → chọn thư mục `smart-dark-extension`
4. (Tuỳ chọn) Muốn dùng cho file `.html`/`.txt` trên máy: vào **Details** → bật **Allow access to file URLs**

Các tab đã mở trước khi cài: tải lại trang, hoặc bấm icon extension → **Kích hoạt trên tab này**.

## Cách nhận diện

Lấy mẫu 25 điểm (lưới 5×5) trong vùng đang nhìn, đo độ chói (WCAG relative luminance) của nền thật sự
nằm dưới mỗi điểm, lấy trung vị:

| Trung vị độ chói nền | Kết luận |
|---|---|
| ≥ 0.40 | Trang sáng → chuyển tối |
| ≤ 0.15 | Trang tối → giữ nguyên |
| ở giữa | Dựa thêm vào màu chữ chính (chữ tối → trang sáng) |

Phép đo luôn "sạch": tạm gỡ thay đổi của extension trước khi đo. Trang được kiểm tra lại khi tải xong,
sau 1,5 s và 4 s, khi đổi URL (SPA), khi class/theme của `<html>`/`<body>` đổi, và khi hệ điều hành đổi
sáng/tối. Nếu trang tự bật dark mode của nó, extension tự rút lui.

## Cách đổi màu

- **Chữ**: xám/đen (kể cả `rgba(0,0,0,.54)`) → `#ffffff` đặc. Chữ có màu (link, đỏ lỗi, xanh OK…) giữ tông
  nhưng được đẩy sáng tới luminance ≥ 0.5. Chữ bị làm mờ bằng `opacity` được đưa về 1.
  Bật "Mọi chữ đều trắng tuyệt đối" để cả chữ màu cũng thành `#fff`.
- **Nền**: chỉ nền sáng mới bị làm tối, có giữ tông màu và thứ bậc (trắng → `#121212`, xám nhạt → nhỉnh hơn
  một chút, vàng cảnh báo → nâu vàng tối…). Nền tối/màu đậm sẵn có (nút xanh, thanh header tối) giữ nguyên.
- Viền, bóng, gradient sáng → tối. Icon SVG màu tối → sáng. Ô nhập, thanh cuộn dùng `color-scheme: dark`.
- Ảnh, video **không** bị đảo màu.
- **Canvas (Google Sheets / Docs)**: các ứng dụng vẽ nội dung bằng `<canvas>` được xử lý bởi `canvas-dark.js`
  (chạy trong MAIN world, móc vào lệnh vẽ 2D). Nền trắng/xám trung tính → tối, chữ → trắng, đường kẻ → sáng mờ.
  **Màu nền ô do người dùng định dạng được giữ nguyên** (vẫn sáng), chữ trong các ô đó giữ màu gốc để đọc được.
  Mặc định chỉ bật cho `docs.google.com`; tuỳ chọn trong popup để bật cho mọi trang.
- Nội dung thêm động, đổi class, hover, Shadow DOM đều được xử lý. Hover kiểu `tr:hover td` (ví dụ bảng file
  của GitLab/GitHub) làm tối cả dòng chứ không chỉ ô đang trỏ chuột.

## Popup

- Công tắc bật/tắt toàn bộ
- Theo từng trang: **Tự động** / **Luôn tối** / **Tắt**
- Tuỳ chọn chữ trắng tuyệt đối, nền đen OLED `#000`

## Hạn chế đã biết

- Ảnh trong suốt có nội dung màu đen (logo đen, công thức toán dạng ảnh) sẽ khó nhìn trên nền tối.
- Chữ đặt trên ảnh nền sáng (`background-image: url(...)`) không được xử lý.
- Lần đầu vào một trang sáng có thể thấy chớp trắng rất ngắn. Từ lần sau, trang đã được ghi nhớ nên
  extension phủ nền tối ngay từ đầu.
- Chrome không cho extension chạy trên `chrome://`, Chrome Web Store, trang tab mới.
