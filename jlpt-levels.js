'use strict';
// ============================================================
//  JLPT LEVELS — quy ước thứ bậc cấp độ JLPT dùng chung
//  Dùng chung giữa trang học viên (index.html) và trang admin
//  (admin/index.html) để chỉ có MỘT nguồn sự thật, không chép 2 bản.
//  File này THUẦN: không fetch Supabase, không đụng DOM, không dùng
//  localStorage, không import/export (nạp bằng thẻ <script> thường).
//
//  Quy ước: thứ tự THẤP -> CAO là N5 < N4 < N3 < N2 < N1
//  (N5 dễ nhất, N1 khó nhất). Giá trị khớp cột jlpt_level trong DB
//  (profiles / vocabulary / question_bank / exams).
//  Đầu vào được chuẩn hóa bằng String(x).trim().toUpperCase()
//  nên " n3 " và "N3" được coi là như nhau.
//
//  Phải nạp file này TRƯỚC app.js (học viên) và TRƯỚC admin.js (admin),
//  vì các file đó sẽ gọi thẳng các hàm dưới đây từ global scope.
// ============================================================

const JLPT_LEVELS = Object.freeze(['N5', 'N4', 'N3', 'N2', 'N1']); // thấp -> cao

// Chuẩn hóa đầu vào về dạng "N3"; null/undefined -> chuỗi rỗng (không hợp lệ).
function normalizeJlptLevel(x) {
  if (x === null || x === undefined) return '';
  return String(x).trim().toUpperCase();
}

// true nếu x là 1 trong N5, N4, N3, N2, N1 (sau khi chuẩn hóa).
function isValidJlptLevel(x) {
  return JLPT_LEVELS.includes(normalizeJlptLevel(x));
}

// Thứ hạng: N5 = 0, N4 = 1, N3 = 2, N2 = 3, N1 = 4. Không hợp lệ -> -1.
function jlptLevelRank(x) {
  return JLPT_LEVELS.indexOf(normalizeJlptLevel(x));
}

// So sánh để sort/so cấp độ: < 0 nếu a thấp hơn b, 0 nếu bằng nhau, > 0 nếu a cao hơn b.
// Giá trị không hợp lệ có rank -1 nên được coi là thấp hơn mọi cấp hợp lệ.
function compareJlptLevel(a, b) {
  return jlptLevelRank(a) - jlptLevelRank(b);
}

// Cấp độ kế tiếp (cao hơn một bậc): N5 -> N4 -> N3 -> N2 -> N1.
// Trả null nếu x đã là N1 hoặc không hợp lệ.
function nextJlptLevel(x) {
  const rank = jlptLevelRank(x);
  if (rank < 0 || rank >= JLPT_LEVELS.length - 1) return null;
  return JLPT_LEVELS[rank + 1];
}
