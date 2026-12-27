// ============================================================
//  LỊCH HỌC — điều hướng & thông báo (lichhoc-nav.js)
//
//  File này chỉ KHAI BÁO hàm ở phạm vi global (không phải ES module),
//  KHÔNG chạy gì khi nạp. Nạp sau exam.js trong index.html.
//  Không dùng localStorage/sessionStorage.
// ============================================================

// Thời gian hiện thông báo (ms) và id timer đang chạy (để gọi lại thì reset).
var NAV_NOTICE_DURATION_MS = 4000;
var navNoticeTimerId = null;

// Hiện thông báo ngắn ở góc dưới giữa màn hình (thay cho alert()).
// - Tạo thẻ #nav-notice ở lần gọi đầu tiên, các lần sau tái dùng.
// - Gán nội dung bằng textContent (không parse HTML) nên an toàn với chuỗi bất kỳ.
// - Tự ẩn sau ~4 giây; gọi lại trước đó thì thay nội dung và tính lại 4 giây.
function showNavNotice(message) {
  var el = document.getElementById('nav-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'nav-notice';
    el.className = 'nav-notice';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }

  el.textContent = (message == null) ? '' : String(message);

  if (navNoticeTimerId !== null) {
    clearTimeout(navNoticeTimerId);
    navNoticeTimerId = null;
  }

  el.classList.add('nav-notice-visible');

  navNoticeTimerId = setTimeout(function () {
    var current = document.getElementById('nav-notice');
    if (current) current.classList.remove('nav-notice-visible');
    navNoticeTimerId = null;
  }, NAV_NOTICE_DURATION_MS);
}


// ============================================================
//  Mở đúng mục (Unit, Part) ở tab Vocab — idempotent
//
//  Gọi nhiều lần với cùng (unit, part) cho cùng một kết quả: mục được mở,
//  không bị đóng lại, không dựng lại nếu đã mở sẵn.
//
//  KHÔNG dùng toggleAccordion(): nó là bật/tắt (gọi lần 2 sẽ ĐÓNG mục), và
//  đoạn đóng mục trước của nó tra id bằng escId() trong khi renderUnitContent()
//  đặt id bằng escAttr() nên hai kiểu id không khớp.
//  Thay vào đó: đặt state.activeAccordion[unit] = part rồi selectUnit(unit);
//  renderUnitContent() sẽ dựng mục đó sẵn ở trạng thái mở cùng workspace
//  (và các mục khác trong Unit tự đóng).
//
//  Trả về true nếu mục đã mở và đã cuộn tới; false nếu Part không thuộc Unit
//  hoặc không tìm thấy phần tử (không bao giờ ném lỗi vì Part sai).
//
//  Lưu ý có sẵn, không xử lý ở đây: tên Unit/Part chứa dấu '_' sẽ hỏng ở
//  buildWorkspacePanels() vì nó tách partKey bằng split('_').
//  Hàm này không tự chuyển sang tab Vocab: nơi gọi phải đảm bảo
//  #section-vocab đang hiển thị (switchMainSection('vocab')) nếu cần.
// ============================================================
function openAccordionPart(unit, part) {
  // 1. Part không thuộc Unit -> thoát nhẹ nhàng.
  if (!getPartsForUnit(unit).includes(part)) return false;

  // 2. Cùng cách renderUnitContent() đặt id cho mỗi mục accordion.
  var partKey = unit + '_' + part;
  var elId = 'acc-item-' + escAttr(partKey);
  var el = document.getElementById(elId);

  // 3. Đã đúng Unit và mục đang mở -> giữ nguyên (không dựng lại, không toggle), chỉ cuộn.
  var alreadyOpen = state.activeUnit === unit && el && el.classList.contains('open');

  // 4. Ngược lại: đặt mục cần mở rồi render lại Unit.
  if (!alreadyOpen) {
    state.activeAccordion[unit] = part;
    selectUnit(unit);
    // 5. DOM đã được dựng lại -> lấy lại phần tử mới.
    el = document.getElementById(elId);
  }

  if (!el) return false;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
}


// ============================================================
//  Mở mục Từ vựng được chỉ định trong lịch học: tab Vocab -> Unit -> (Part)
//
//  - Chỉ Unit (part rỗng)  : chuyển sang tab Vocab và chọn Unit đó.
//  - Có cả Unit và Part    : như trên, rồi mở đúng Part (openAccordionPart, idempotent).
//  - Unit/Part không có    : hiện thông báo thân thiện, KHÔNG ném lỗi, trả về false.
//    (Dữ liệu từ vựng trên máy chỉ có cấp độ hiện tại của học viên, nên mục lịch
//     thuộc cấp khác cũng rơi vào trường hợp "không còn tồn tại" này.)
//
//  So khớp tên Unit/Part bằng chuỗi chính xác (phân biệt hoa/thường, giữ nguyên
//  dấu cách bên trong; chỉ cắt khoảng trắng hai đầu).
//  Trả về true nếu mở được đích, false nếu không.
// ============================================================
var NAV_VOCAB_MISSING_MESSAGE = 'Bài này không còn tồn tại, hãy báo giáo viên';

function openVocabTarget(unit, part) {
  // 1. Chuẩn hóa đầu vào (null/undefined/số -> chuỗi, bỏ khoảng trắng hai đầu).
  unit = String(unit || '').trim();
  part = String(part || '').trim();

  // 2. switchMainSection() không tự dừng audio -> dừng trước khi rời màn hiện tại.
  stopAllAudio();
  switchMainSection('vocab');

  // 3. Unit rỗng hoặc không có trong dữ liệu từ vựng hiện tại.
  if (!unit || !getUnits().includes(unit)) {
    showNavNotice(NAV_VOCAB_MISSING_MESSAGE);
    return false;
  }

  // 4. Không chỉ định Part: chỉ cần chọn Unit.
  if (!part) {
    selectUnit(unit);
    return true;
  }

  // 5. Có Part: mở đúng mục. Nếu Part không có, học viên vẫn thấy Unit.
  var ok = openAccordionPart(unit, part);
  if (!ok) {
    selectUnit(unit);
    showNavNotice(NAV_VOCAB_MISSING_MESSAGE);
  }
  return ok;
}


// ============================================================
//  Mở một đề thi từ lịch học: kiểm tra quyền/điều kiện rồi rẽ nhánh
//  vào đúng luồng CÓ SẴN của exam.js (không viết lại luồng làm bài):
//    đang làm dở  -> continueExamAttempt(attemptId)
//    đã làm       -> viewExamAttemptResult(attemptId)   (màn Kết quả)
//    chưa làm     -> hỏi xác nhận -> startExamAttempt(examId)
//
//  Mọi nhánh lỗi: showNavNotice(...) và trả về false, không ném lỗi ra ngoài.
//  Các điều kiện (cấp độ, ngày mở, đã publish) khớp với danh sách Luyện đề:
//    - Ngày mở so với _srToday() (UTC) CHỦ Ý, để khớp bộ lọc của danh sách
//      Luyện đề (loadExamListWithAttempts dùng cùng hàm này). Không đổi _srToday.
//    - RLS gộp "chưa publish" và "đã xóa" thành một kết quả rỗng.
//  Dùng supabaseClient chung của app.js (không tạo client thứ hai).
//
//  Trả về true nếu đã chuyển vào luồng đề (kể cả khi luồng đó tự báo lỗi
//  bằng alert() của chính nó); false nếu bị chặn ở bước kiểm tra hoặc học viên
//  bấm Hủy ở hộp xác nhận.
// ============================================================
async function openExamById(examId) {
  try {
    // 1. Đầu vào và đăng nhập.
    if (!examId) {
      showNavNotice('Đề này không còn nữa, hãy báo giáo viên');
      return false;
    }
    if (!state.currentUser) {
      showNavNotice('Bạn cần đăng nhập để làm bài');
      return false;
    }

    // 2. Đề có tồn tại và học viên có xem được không (RLS lọc theo publish).
    const examRes = await supabaseClient
      .from('exams')
      .select('id, title, is_published, available_from, jlpt_level')
      .eq('id', examId)
      .maybeSingle();
    if (examRes.error) {
      console.error('openExamById: lỗi đọc exams', examRes.error);
      showNavNotice('Không kiểm tra được đề này, thử lại');
      return false;
    }
    const exam = examRes.data;
    // is_published === false chỉ xảy ra với tài khoản được RLS cho xem đề nháp (admin);
    // danh sách Luyện đề không hiện đề nháp nên ở đây cũng coi là chưa dành cho học viên.
    if (!exam || exam.is_published === false) {
      showNavNotice('Đề này hiện chưa dành cho bạn hoặc không còn nữa');
      return false;
    }

    // 3. Cấp độ: không mở đề cao hơn cấp hiện tại (đề cấp thấp hơn thì được, là luyện tự do).
    const examLevelValid = isValidJlptLevel(exam.jlpt_level);
    if (examLevelValid && jlptLevelRank(exam.jlpt_level) > jlptLevelRank(getCurrentLevel())) {
      showNavNotice('Đề này thuộc cấp ' + exam.jlpt_level + ', cao hơn cấp hiện tại của bạn');
      return false;
    }

    // 4. Ngày mở ('YYYY-MM-DD' so sánh chuỗi được).
    if (exam.available_from && exam.available_from > _srToday()) {
      showNavNotice('Đề này chưa mở (mở từ ' + exam.available_from + ')');
      return false;
    }

    // 5. Các lượt làm của học viên với đề này, lượt mới nhất trước.
    const attRes = await supabaseClient
      .from('exam_attempts')
      .select('id, attempt_number, status, submitted_at')
      .eq('user_id', state.currentUser.id)
      .eq('exam_id', examId)
      .order('attempt_number', { ascending: false })
      .limit(20);
    if (attRes.error) {
      console.error('openExamById: lỗi đọc exam_attempts', attRes.error);
      showNavNotice('Không kiểm tra được trạng thái đề, thử lại');
      return false;
    }
    const attempts = attRes.data || [];
    // Đã sắp giảm dần theo attempt_number nên find() trả về lượt dở có số lớn nhất.
    const inProgress = attempts.find(function (a) { return a.status === 'in_progress'; }) || null;
    const latest = attempts.length > 0 ? attempts[0] : null;

    // Đề chưa làm: hỏi xác nhận TRƯỚC khi đổi màn hình, để bấm Hủy thì học viên
    // vẫn ở nguyên màn hiện tại (không bị đẩy sang màn Luyện đề trống).
    if (!inProgress && !latest) {
      if (!confirm('Bắt đầu làm đề "' + exam.title + '"?')) return false;
    }

    // 6. Chuẩn bị màn Luyện đề.
    stopAllAudio();
    switchMainSection('practice');
    // Đặt cấp đang xem = cấp của đề để nút "Quay lại danh sách đề" ở màn Kết quả hiện đúng cấp.
    if (examLevelValid && jlptLevelRank(exam.jlpt_level) <= jlptLevelRank(getCurrentLevel())) {
      setExamViewLevel(exam.jlpt_level);
    }
    state.examState.activeTab = 'current';

    // 7. Rẽ nhánh vào luồng có sẵn.
    if (inProgress) {
      await continueExamAttempt(inProgress.id);
      return true;
    }
    if (latest) {
      await viewExamAttemptResult(latest.id);
      return true;
    }
    await startExamAttempt(examId);
    return true;
  } catch (err) {
    console.error('openExamById: lỗi không mong đợi', err);
    showNavNotice('Không mở được đề này, thử lại');
    return false;
  }
}


// ============================================================
//  Điều hướng từ một mục lịch học (study_plan_items)
//
//  Hai nút riêng ở giao diện, KHÔNG gộp:
//    - "Đi tới bài"  -> openTarget(item)        (chỉ hiện khi hasNavTarget(item))
//    - link phụ      -> openExtraLink(item.extra_link_url)
// ============================================================

// Mục có đích để điều hướng tới không. target_type 'none' (hoặc thiếu) -> false,
// giao diện dùng để ẩn nút "Đi tới bài". So khớp chuỗi chính xác.
function hasNavTarget(item) {
  return !!(item && (item.target_type === 'vocab' || item.target_type === 'exam'));
}

// Mở link phụ ở tab mới. Chỉ chấp nhận http/https (chặn javascript:, data:, ftp:...).
// 'noopener,noreferrer': trang đích không truy cập được window.opener và không nhận Referer.
// Lưu ý: với 'noopener', window.open luôn trả về null nên không phát hiện được
// trình duyệt chặn popup; hàm gọi từ sự kiện click của học viên nên thường không bị chặn.
function openExtraLink(url) {
  var parsed = null;
  try {
    parsed = new URL(url);
  } catch (e) {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    showNavNotice('Liên kết không hợp lệ');
    return false;
  }
  window.open(parsed.href, '_blank', 'noopener,noreferrer');
  return true;
}

// Đi tới bài mà mục lịch học chỉ định.
//  'vocab' -> openVocabTarget(target_unit, target_part)
//  'exam'  -> openExamById(target_exam_id)
//  khác    -> false (không làm gì)
// Không mở link phụ ở đây. Lỗi bất ngờ: console.error + thông báo, trả về false.
async function openTarget(item) {
  if (!item) return false;

  try {
    // Lưu trạng thái màn Lịch học trước khi rời đi (bước 6; chưa có hàm thì bỏ qua).
    // Lỗi khi lưu chỉ ghi log, KHÔNG chặn việc điều hướng.
    if (typeof saveLichHocState === 'function') {
      try {
        saveLichHocState();
      } catch (saveErr) {
        console.error('openTarget: lỗi lưu trạng thái Lịch học', saveErr);
      }
    }

    switch (item.target_type) {
      case 'vocab':
        return openVocabTarget(item.target_unit, item.target_part);
      case 'exam':
        return await openExamById(item.target_exam_id);
      default:
        return false;
    }
  } catch (err) {
    console.error('openTarget: lỗi không mong đợi', err);
    showNavNotice('Không mở được bài này');
    return false;
  }
}


// ============================================================
//  Giữ trạng thái màn Lịch học TRONG PHIÊN
//
//  Khi học viên bấm "Đi tới bài" rồi quay lại, màn Lịch học nên còn đúng ngày
//  đang xem và đúng vị trí cuộn. Trạng thái chỉ nằm trong biến JS này:
//  KHÔNG localStorage/sessionStorage, nên tải lại trang thì về mặc định
//  (selectedDate = null -> giao diện tự chọn hôm nay, scrollTop = 0). Đúng thiết kế.
//
//  openTarget() gọi saveLichHocState() trước khi rời màn.
//  Giao diện Lịch học (bước sau) gọi restoreLichHocState() sau khi đã dựng xong
//  danh sách, và cập nhật ngày đang chọn bằng saveLichHocState({ selectedDate }).
//
//  Chưa có màn Lịch học (không có #section-lichhoc) thì 2 hàm chỉ đọc/ghi đối tượng
//  lichHocState, không đụng DOM. -- dùng ở bước giao diện Lịch học.
// ============================================================
var lichHocState = { selectedDate: null, scrollTop: 0 };

// Id panel của màn Lịch học, theo quy ước 'section-<tên>' của switchMainSection().
// Đổi hằng số này nếu bước giao diện đặt id khác.
var LICHHOC_PANEL_ID = 'section-lichhoc';

// Cuộn của trang nằm ở cấp window (header dính trên cùng, .section-panel không tự cuộn).
function lichHocPanelIfActive() {
  var panel = document.getElementById(LICHHOC_PANEL_ID);
  return (panel && panel.classList.contains('active')) ? panel : null;
}

function lichHocStateCopy() {
  return { selectedDate: lichHocState.selectedDate, scrollTop: lichHocState.scrollTop };
}

// Ghi trạng thái hiện tại vào lichHocState và trả về một BẢN SAO.
//  - partial (tùy chọn): { selectedDate, scrollTop } để cập nhật trực tiếp.
//    selectedDate: chuỗi 'YYYY-MM-DD' hoặc null; scrollTop: số >= 0. Giá trị sai bị bỏ qua.
//  - Nếu màn Lịch học đang hiển thị (và partial không đặt scrollTop), đọc vị trí cuộn hiện tại.
//    Nếu màn đang ẩn thì KHÔNG đọc, để khỏi ghi đè bằng vị trí cuộn của màn khác.
function saveLichHocState(partial) {
  var hasScrollInput = false;

  if (partial && typeof partial === 'object') {
    if (Object.prototype.hasOwnProperty.call(partial, 'selectedDate')) {
      var d = partial.selectedDate;
      if (d === null || (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))) {
        lichHocState.selectedDate = d;
      }
    }
    if (Object.prototype.hasOwnProperty.call(partial, 'scrollTop')) {
      var s = partial.scrollTop;
      if (typeof s === 'number' && isFinite(s) && s >= 0) {
        lichHocState.scrollTop = s;
        hasScrollInput = true;
      }
    }
  }

  if (!hasScrollInput && lichHocPanelIfActive()) {
    var scroller = document.scrollingElement || document.documentElement;
    var top = scroller ? scroller.scrollTop : 0;
    lichHocState.scrollTop = (typeof top === 'number' && isFinite(top) && top >= 0) ? top : 0;
  }

  return lichHocStateCopy();
}

// Trả về BẢN SAO trạng thái đã lưu để giao diện chọn lại ngày.
// Nếu màn Lịch học đang hiển thị thì cuộn lại đúng vị trí đã lưu
// (gọi SAU khi đã dựng xong danh sách, nếu không trình duyệt sẽ kẹp vị trí cuộn).
function restoreLichHocState() {
  if (lichHocPanelIfActive()) {
    window.scrollTo(0, lichHocState.scrollTop);
  }
  return lichHocStateCopy();
}
