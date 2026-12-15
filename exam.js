'use strict';
// ============================================================
//  EXAM MODULE (Luyện đề)
//  File này load SAU app.js trong index.html nên dùng chung
//  `state` global và `supabaseClient` đã khởi tạo sẵn ở app.js,
//  không tạo thêm Supabase client thứ 2.
// ============================================================

// Sub-state riêng cho module Luyện đề, gắn vào state chung
// theo đúng convention các module khác (quizState, flashcardState...).
// Debounce timer cho autosave fill_blank khi blur — biến runtime thuần túy,
// không thuộc `state` vì không phải dữ liệu app cần track/log.
const examFillBlankDebounceTimers = {};

// Ánh xạ skill_code (khớp cột skills.code, lowercase theo convention hiện có
// trong DB) -> label hiển thị tiếng Anh cho phần "Điểm theo phần" ở màn kết quả.
// Key không khớp map (vd 'khac' do skill_id null) fallback về chính key gốc.
const SKILL_CODE_LABELS = {
  kanji: 'Kanji',
  vocab: 'Vocabulary',
  grammar: 'Grammar',
  reading: 'Reading',
  listening: 'Listening'
};

state.examState = state.examState || {
  examList: [],       // danh sách đề đã join với attempt gần nhất của user
  isLoading: false,
  availableLevels: null, // các cấp (<= cấp hiện tại) có đề đã publish; null = chưa biết (xem loadPracticeAvailableLevels)
  viewLevel: null,    // cấp độ đang XEM ở màn Luyện đề; null = dùng cấp hiện tại (xem getExamViewLevel() trong app.js)
  activeTab: 'current', // 'current' | 'history' — tab đang chọn ở màn Luyện đề
  filters: {
    skill: 'all',   // 'all' | 'vocab' | 'kanji' | 'grammar' | 'reading' | 'listening' | 'full' — dùng chung 2 tab
    status: 'all'   // 'all' | 'new' | 'in_progress' | 'due_retry' — chỉ áp dụng tab "Hiện tại"
  },
  // Cache examId -> skill code (khớp skills.code) cho đề exam_type='skill'.
  // null = đề full hoặc chưa xác định được. Dùng chung cho cả 2 tab để
  // không phải query lại exam_sections mỗi lần đổi filter/đổi tab.
  examSkillMap: {},
  historyState: {
    rows: [],          // exam_attempts đã nộp (submitted/passed/needs_retry), join tên đề
    isLoading: false,
    dateFrom: '',       // filter theo submitted_at, 'YYYY-MM-DD' hoặc '' = không giới hạn
    dateTo: '',
    expandedExamId: null // examId đang xem chi tiết (list tất cả lần làm) — null = đang ở danh sách gộp theo đề
  },
  currentAttempt: null,          // exam_attempts row đang làm (sau khi bấm Bắt đầu/Tiếp tục)
  currentExamStructure: null,    // cây sections -> subsections -> questions của đề đang làm
  activeSectionIndex: 0,         // section đang active trong cây trên
  flatQuestions: [],             // danh sách câu hỏi đã làm phẳng, theo đúng thứ tự sections->subsections->questions
  passagesMap: {},               // { [passage_id]: passage row } cho các câu có passage
  currentQuestionIndex: 0,       // vị trí đang xem trong flatQuestions
  selectedAnswers: {},           // { [exam_questions.id]: giá trị đáp án học viên chọn/nhập tạm — CHƯA autosave xuống DB ở bước này
  flaggedQuestions: {},          // { [exam_questions.id]: true } — đánh dấu "xem lại", CHƯA lưu DB (is_flagged), chỉ ở state
  saveStatus: {},                // { [exam_questions.id]: { status: 'saving'|'saved'|'error', message } } — trạng thái autosave từng câu
  sectionsById: {},              // { [exam_section_id]: section row (title, time_limit_seconds...) } — build lúc load đề
  lockedSections: {},            // { [exam_section_id]: true } — section đã hết giờ, khóa input
  playingReviewAudioId: null,    // examQuestionId của audio đang phát ở màn Đáp án (renderResultQuestionDetail),
                                  // dùng để đổi icon play/pause đúng nút — null = không có gì đang phát
  timerActiveSectionId: null,    // section_id đang chạy đồng hồ, dùng để phát hiện khi nào cần khởi động lại timer
  currentSectionTimerId: null,   // id trả về từ setInterval, dùng để clearInterval khi đổi section
  // Trạng thái ẩn/hiện đáp án ở màn Kết quả (chỉ trong bộ nhớ, reset mỗi lần render màn kết quả):
  //   questionsReview: danh sách câu đang xem; revealed: { [examQuestionId]: true } (không có = ẩn);
  //   filter: 'all' | 'wrong' ('wrong' chỉ có nghĩa khi mọi câu đang hiện)
  // resultView: { questionsReview: [], revealed: {}, filter: 'all' }
};

// ------------------------------------------------------------
// Entry point — gọi từ nav button, theo đúng pattern openReviewToday()/openDashboard()
// ------------------------------------------------------------
async function openPracticeTest() {
  stopAllAudio();
  switchMainSection('practice'); // chuyển panel + active đúng nút nav nhờ data-section="practice"

  const zone = document.getElementById('practice-zone');
  if (!zone) {
    console.error('Không tìm thấy #practice-zone trong HTML. Cần thêm 1 container rỗng với id này.');
    return;
  }

  // Luôn quay về tab "Hiện tại" mỗi lần vào lại màn Luyện đề (kể cả khi
  // lần trước đang ở tab History) — đồng bộ cả state lẫn UI 2 nút tab,
  // tránh lệch giữa nội dung render (current) và nút đang bôi đen (history).
  state.examState.activeTab = 'current';
  document.querySelectorAll('.practice-tab-btn').forEach(btn => {
    const isActive = btn.dataset.practiceTab === 'current';
    btn.classList.toggle('active', isActive);
    btn.style.background = isActive ? 'var(--ink)' : 'transparent';
    btn.style.color = isActive ? '#fff' : 'var(--ink)';
  });
  const filterBar = document.getElementById('practice-history-filters');
  if (filterBar) filterBar.style.display = 'none';
  const statusFilterLabel = document.getElementById('practice-status-filter-label');
  if (statusFilterLabel) statusFilterLabel.style.display = 'flex';

  // Bộ chuyển cấp độ + banner luyện tập (viewLevel giữ nguyên suốt phiên, không lưu storage).
  renderPracticeLevelSwitch();
  renderPracticeLevelBanner();
  // Tra cấp thấp nào có đề đã publish (không chặn việc tải danh sách), xong thì vẽ lại bộ chuyển.
  loadPracticeAvailableLevels().then(renderPracticeLevelSwitch);

  renderPracticeTestLoading();
  await loadExamListWithAttempts();
  renderPracticeTestList();
}

// ------------------------------------------------------------
// Bộ chuyển cấp độ XEM đề ở màn Luyện đề. Các nút lấy từ getSelectableLevels()
// (cấp <= cấp hiện tại, cao -> thấp); chỉ hiện khi có >= 2 lựa chọn. Nằm trong
// #section-practice nên tự ẩn khi sang màn làm bài / kết quả (panel khác).
// ------------------------------------------------------------
// Các cấp (<= cấp hiện tại) đang có ít nhất 1 đề đã publish và tới ngày mở.
// Lưu ở state.examState.availableLevels; null = chưa biết/lỗi -> hiện mọi cấp được chọn.
async function loadPracticeAvailableLevels() {
  try {
    const todayStr = new Date().toISOString().slice(0, 10);
    const { data, error } = await supabaseClient
      .from('exams')
      .select('jlpt_level')
      .eq('is_published', true)
      .or(`available_from.is.null,available_from.lte.${todayStr}`)
      .in('jlpt_level', getSelectableLevels());
    if (error) throw error;
    state.examState.availableLevels = [...new Set((data || []).map(r => r.jlpt_level))];
  } catch (err) {
    console.warn('Không tải được các cấp có đề, hiện đủ các cấp:', err);
    state.examState.availableLevels = null;
  }
}

// Cấp hiện tại và cấp đang xem luôn có mặt; cấp thấp hơn chỉ hiện khi có đề.
function getPracticeSwitchLevels() {
  const avail = state.examState.availableLevels;
  const keep = new Set([getCurrentLevel(), getExamViewLevel()]);
  return getSelectableLevels().filter(lv => keep.has(lv) || !avail || avail.includes(lv));
}

function renderPracticeLevelSwitch() {
  const box = document.getElementById('practice-level-switch');
  if (!box) return;

  const levels = getPracticeSwitchLevels();
  if (levels.length < 2) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }

  const viewLevel = getExamViewLevel();
  box.innerHTML = `<span class="practice-level-label">Cấp độ:</span>` + levels.map(lv => `
    <button type="button" class="practice-level-btn${lv === viewLevel ? ' active' : ''}"
      onclick="selectPracticeLevel('${lv}')">${lv}</button>
  `).join('');
  box.style.display = 'flex';
}

// Banner nhắc đang ở chế độ luyện tập (xem đề cấp thấp hơn cấp hiện tại).
function renderPracticeLevelBanner() {
  const banner = document.getElementById('practice-level-banner');
  if (!banner) return;

  if (!isFreePracticeExamView()) {
    banner.style.display = 'none';
    banner.innerHTML = '';
    return;
  }

  const current = getCurrentLevel();
  banner.innerHTML = `
    <span>Đang xem đề ${getExamViewLevel()} — chế độ luyện tập: không tính lịch làm lại, không nhắc.</span>
    <button type="button" class="btn btn-outline" onclick="selectPracticeLevel('${current}')">Về ${current}</button>
  `;
  banner.style.display = 'flex';
}

// Bấm 1 cấp: đặt viewLevel (chỉ trong state, KHÔNG lưu localStorage/sessionStorage —
// tải lại trang là về cấp hiện tại), cập nhật nút + banner rồi tải lại danh sách/lịch sử.
async function selectPracticeLevel(level) {
  if (!setExamViewLevel(level)) return;
  renderPracticeLevelSwitch();
  renderPracticeLevelBanner();
  await reloadPracticeForLevel();
}

// Tải lại màn Luyện đề sau khi đổi cấp độ xem (dùng ở Bước 9): xóa dữ liệu
// đã tải rồi tải + render lại theo tab đang mở. examSkillMap giữ nguyên
// (khóa theo exam id, không phụ thuộc cấp độ).
async function reloadPracticeForLevel() {
  // Bỏ qua kết quả cũ nếu học viên bấm đổi cấp liên tiếp.
  const seq = (state.examState._levelReloadSeq = (state.examState._levelReloadSeq || 0) + 1);
  state.examState.examList = [];
  state.examState.historyState.rows = [];
  state.examState.historyState.expandedExamId = null;

  renderPracticeTestLoading();
  if (state.examState.activeTab === 'history') {
    await loadExamHistory();
    if (seq !== state.examState._levelReloadSeq) return;
    renderExamHistoryList();
  } else {
    await loadExamListWithAttempts();
    if (seq !== state.examState._levelReloadSeq) return;
    renderPracticeTestList();
  }
}

// ------------------------------------------------------------
// Bước 6 — dropdown "Dạng bài", dùng chung cho cả tab "Hiện tại" lẫn
// "History". Rule lọc:
// - 'all'  -> không lọc thêm
// - 'full' -> chỉ exam_type='full' (KHÔNG xét skill_id bên trong)
// - 1 skill code cụ thể -> CHỈ exam_type='skill' VÀ skill của section
//   duy nhất bên trong khớp code đó. Đề full có chứa section cùng skill
//   vẫn KHÔNG hiện (theo đúng yêu cầu).
// ------------------------------------------------------------
function matchesSkillFilter(examType, skillCode, filterValue) {
  if (!filterValue || filterValue === 'all') return true;
  if (filterValue === 'full') return examType === 'full';
  return examType === 'skill' && skillCode === filterValue;
}

// Đảm bảo state.examState.examSkillMap có sẵn skill code cho từng examId
// truyền vào (chỉ query các id CHƯA có trong cache — tránh query lại khi
// đổi tab/đổi filter). Đề 'skill' theo đúng ràng buộc nghiệp vụ chỉ có
// đúng 1 section, nên lấy skill của section đầu tiên tìm thấy là đủ.
async function ensureSkillCodeMapForExamIds(examIds) {
  const map = state.examState.examSkillMap;
  const missingIds = [...new Set(examIds)].filter(id => !(id in map));
  if (missingIds.length === 0) return;

  // Set trước null cho toàn bộ id đang cần tra, để id không có section nào
  // (vd đề full nhiều section thuộc nhiều skill, hoặc lỗi query) không bị
  // coi là "chưa cache" và query lại vô ích ở lần sau.
  missingIds.forEach(id => { map[id] = null; });

  try {
    const { data, error } = await supabaseClient
      .from('exam_sections')
      .select('exam_id, skills ( code )')
      .in('exam_id', missingIds);

    if (error) {
      console.error('Lỗi tải skill của đề (dropdown Dạng bài):', error);
      return;
    }

    (data || []).forEach(sec => {
      if (map[sec.exam_id] == null && sec.skills?.code) {
        map[sec.exam_id] = sec.skills.code;
      }
    });
  } catch (err) {
    console.error('Lỗi không xác định khi tải skill của đề:', err);
  }
}

// ------------------------------------------------------------
// Load danh sách đề đã publish + attempt gần nhất của user hiện tại
// ------------------------------------------------------------
async function loadExamListWithAttempts() {
  state.examState.isLoading = true;

  if (!state.currentUser) {
    state.examState.examList = [];
    state.examState.isLoading = false;
    return;
  }

  try {
    // Chỉ lấy đề đã publish VÀ (chưa đặt ngày mở khóa HOẶC ngày mở khóa
    // đã tới) — dùng _srToday() (đã có sẵn trong app.js) cho nhất quán
    // định dạng 'YYYY-MM-DD' với cột date của Postgres.
    const todayStr = _srToday();

    // Lọc theo cấp độ đang xem ngay ở server (exams.jlpt_level; spec ghi 'level'
    // nhưng cột thật là jlpt_level). attempts bên dưới chỉ lấy theo examIds đã lọc.
    let examsQuery = supabaseClient
      .from('exams')
      .select('id, title, exam_type, pass_threshold_pct, retry_disabled, available_from, jlpt_level')
      .eq('is_published', true)
      .or(`available_from.is.null,available_from.lte.${todayStr}`)
      .order('created_at', { ascending: false });
    examsQuery = applyLevelFilter(examsQuery, 'jlpt_level', getExamViewLevel());

    const { data: exams, error: examsError } = await examsQuery;

    if (examsError) {
      console.error('Lỗi tải danh sách đề:', examsError);
      state.examState.examList = [];
      state.examState.isLoading = false;
      return;
    }

    const examIds = (exams || []).map(e => e.id);
    let attemptsByExam = {};

    if (examIds.length > 0) {
      const { data: attempts, error: attemptsError } = await supabaseClient
        .from('exam_attempts')
        .select('id, exam_id, attempt_number, status, total_score, total_possible, submitted_at, started_at, next_retry_date')
        .eq('user_id', state.currentUser.id)
        .in('exam_id', examIds)
        .order('attempt_number', { ascending: false });

      if (attemptsError) {
        console.error('Lỗi tải lịch sử làm bài:', attemptsError);
      } else {
        // Với mỗi exam_id, chọn 1 attempt đại diện để hiển thị trên card, ưu tiên:
        // 1. Attempt đang 'in_progress' (bất kể attempt_number, vì học viên cần
        //    được nhắc tiếp tục làm dở trước khi thấy kết quả cũ)
        // 2. Nếu không có attempt nào đang làm dở, lấy attempt có attempt_number
        //    lớn nhất (gần nhất) — đã order desc theo attempt_number ở query trên
        //    nên phần tử đầu tiên gặp mỗi exam_id chính là attempt mới nhất.
        (attempts || []).forEach(att => {
          const current = attemptsByExam[att.exam_id];
          if (!current) {
            attemptsByExam[att.exam_id] = att;
            return;
          }
          if (current.status !== 'in_progress' && att.status === 'in_progress') {
            attemptsByExam[att.exam_id] = att;
          }
        });
      }
    }

    // Lấy skill code (cho dropdown "Dạng bài") song song với việc build
    // attemptsByExam ở trên — không phụ thuộc nhau nên không cần await nối tiếp,
    // nhưng để code đơn giản/dễ đọc, gọi tuần tự sau khi có examIds.
    await ensureSkillCodeMapForExamIds(examIds);

    state.examState.examList = (exams || []).map(exam => ({
      ...exam,
      skillCode: state.examState.examSkillMap[exam.id] ?? null,
      latestAttempt: attemptsByExam[exam.id] || null
    }));
  } catch (err) {
    console.error('Lỗi không xác định khi tải danh sách đề:', err);
    state.examState.examList = [];
  }

  state.examState.isLoading = false;
}

// ------------------------------------------------------------
// Bước 4 — quyết định trạng thái hiển thị của 1 đề trên tab "Hiện tại",
// dựa vào latestAttempt (đã join sẵn ở loadExamListWithAttempts()).
// Trả về:
//   { visible: false }                                -> ẩn khỏi tab "Hiện tại"
//   { visible: true, key: 'new'|'in_progress'|'due_retry'|'free' }
// key 'free' chỉ khi đang xem cấp thấp hơn cấp hiện tại (isFreePracticeExamView()).
// key 'due_retry' KHÁC với status thô 'needs_retry' trong DB: nó đã tính
// thêm điều kiện next_retry_date <= hôm nay, áp dụng cho cả 3 status đã
// nộp (submitted/passed/needs_retry) — không chỉ riêng needs_retry.
// ------------------------------------------------------------
function getPracticeCardStatus(exam) {
  const attempt = exam.latestAttempt;

  if (!attempt) return { visible: true, key: 'new' };
  if (attempt.status === 'in_progress') return { visible: true, key: 'in_progress' };

  // Đang xem đề của cấp THẤP hơn cấp hiện tại -> luyện tự do: không có
  // 'due_retry'; đề đã nộp luôn hiện với key 'free' ("Luyện tập lại").
  if (isFreePracticeExamView()) return { visible: true, key: 'free' };

  // submitted / passed / needs_retry -> chỉ hiện ở tab "Hiện tại" nếu đã
  // đến hạn làm lại. Không có next_retry_date (null) hoặc còn ở tương lai
  // -> coi như "đã xong việc" với đề này, ẩn khỏi tab "Hiện tại".
  const todayStr = _srToday();
  const nextRetry = attempt.next_retry_date;
  if (nextRetry && nextRetry <= todayStr) return { visible: true, key: 'due_retry' };

  return { visible: false };
}

// ------------------------------------------------------------
// Render — trạng thái loading
// ------------------------------------------------------------
function renderPracticeTestLoading() {
  const zone = document.getElementById('practice-zone');
  if (!zone) return;
  zone.innerHTML = `
    <div class="empty-state" style="text-align:center; padding:40px 20px;">
      <div class="spinner" style="margin:0 auto 12px;"></div>
      <div style="color:var(--ink-mute); font-size:13px;">Đang tải danh sách đề...</div>
    </div>
  `;
}

// ------------------------------------------------------------
// Render — danh sách đề thi dạng card, mỗi card theo 3 trạng thái
// ------------------------------------------------------------
function renderPracticeTestList() {
  const zone = document.getElementById('practice-zone');
  if (!zone) return;

  const { skill: skillFilter, status: statusFilter } = state.examState.filters;

  // Chỉ dùng cho tab "Hiện tại" — tab "History" có renderExamHistoryList()
  // riêng (dữ liệu gốc khác nhau: đây là exams + latestAttempt, History là
  // từng exam_attempts lẻ). Áp dụng rule Bước 4 qua getPracticeCardStatus(),
  // rồi lọc thêm theo 2 dropdown Bước 6 (Dạng bài dùng chung, Trạng thái
  // riêng tab này).
  const list = (state.examState.examList || [])
    .filter(exam => matchesSkillFilter(exam.exam_type, exam.skillCode, skillFilter))
    .map(exam => ({ exam, cardStatus: getPracticeCardStatus(exam) }))
    .filter(({ cardStatus }) => cardStatus.visible)
    // 'free' (Luyện tập lại) được lọc cùng nhóm với 'new' ("Chưa làm").
    .filter(({ cardStatus }) => statusFilter === 'all' || cardStatus.key === statusFilter
      || (cardStatus.key === 'free' && statusFilter === 'new'));

  if (!list || list.length === 0) {
    zone.innerHTML = `
      <div class="empty-state" style="text-align:center; padding:40px 20px;">
        <div style="font-size:40px; margin-bottom:10px;">📝</div>
        <div style="font-weight:600; color:var(--ink);">Chưa có đề thi nào</div>
        <div style="color:var(--ink-mute); margin-top:6px; font-size:13px;">Quay lại sau khi có đề mới được đăng nhé.</div>
      </div>
    `;
    return;
  }

  zone.innerHTML = `<div class="exam-grid">${list.map(({ exam, cardStatus }) => renderExamCard(exam, cardStatus)).join('')}</div>`;
}

// ------------------------------------------------------------
// Bước 5 — Tab "History": TOÀN BỘ exam_attempts đã nộp của user hiện tại
// (không chỉ attempt mới nhất mỗi đề như tab "Hiện tại"), lọc theo
// khoảng ngày submitted_at nếu có chọn filter. Chỉ gồm đề thuộc cấp độ ĐANG XEM
// (getExamViewLevel(), lọc server qua exams!inner.jlpt_level); xem lại một attempt
// cụ thể (theo id) thì không lọc cấp.
// ------------------------------------------------------------
async function loadExamHistory() {
  const hState = state.examState.historyState;
  hState.isLoading = true;

  if (!state.currentUser) {
    hState.rows = [];
    hState.isLoading = false;
    return;
  }

  try {
    let query = supabaseClient
      .from('exam_attempts')
      .select('id, exam_id, attempt_number, status, total_score, total_possible, submitted_at, exams!inner ( title, exam_type, jlpt_level )')
      .eq('user_id', state.currentUser.id)
      .in('status', ['submitted', 'passed', 'needs_retry'])
      .order('submitted_at', { ascending: false });
    // Lịch sử chỉ gồm đề thuộc cấp độ đang xem (inner join + lọc exams.jlpt_level).
    query = applyLevelFilter(query, 'exams.jlpt_level', getExamViewLevel());

    // Input type="date" trả về 'YYYY-MM-DD' -> ghép giờ đầu/cuối ngày để
    // lọc trọn vẹn cả ngày đã chọn trên cột submitted_at (timestamptz).
    if (hState.dateFrom) query = query.gte('submitted_at', `${hState.dateFrom}T00:00:00`);
    if (hState.dateTo) query = query.lte('submitted_at', `${hState.dateTo}T23:59:59`);

    const { data, error } = await query;

    if (error) {
      console.error('Lỗi tải lịch sử làm bài:', error);
      hState.rows = [];
    } else {
      hState.rows = data || [];
      // Đảm bảo có skill code cho dropdown "Dạng bài" (Bước 6) — chỉ query
      // các exam_id CHƯA có trong cache examSkillMap.
      await ensureSkillCodeMapForExamIds(hState.rows.map(r => r.exam_id));
    }
  } catch (err) {
    console.error('Lỗi không xác định khi tải lịch sử làm bài:', err);
    hState.rows = [];
  }

  hState.isLoading = false;
}

// Đọc giá trị 2 input date filter -> lưu vào state -> tải + render lại.
// Gắn qua onchange trên input, xem index.html.
async function applyHistoryDateFilter() {
  const fromEl = document.getElementById('practice-history-date-from');
  const toEl = document.getElementById('practice-history-date-to');
  state.examState.historyState.dateFrom = fromEl?.value || '';
  state.examState.historyState.dateTo = toEl?.value || '';
  state.examState.historyState.expandedExamId = null; // quay về danh sách gộp sau khi đổi filter ngày

  renderPracticeTestLoading();
  await loadExamHistory();
  renderExamHistoryList();
}

// Bước 6 — đọc dropdown "Dạng bài" (dùng chung 2 tab) + "Trạng thái"
// (chỉ có ý nghĩa ở tab "Hiện tại", input vẫn đọc bình thường ở tab
// History nhưng không được dùng tới). KHÔNG cần refetch — dữ liệu 2 tab
// đã có sẵn exam_type/skillCode từ lúc load, chỉ lọc lại phía client.
function applyPracticeFilters() {
  const skillEl = document.getElementById('practice-skill-filter');
  const statusEl = document.getElementById('practice-status-filter');
  state.examState.filters.skill = skillEl?.value || 'all';
  state.examState.filters.status = statusEl?.value || 'all';

  if (state.examState.activeTab === 'history') {
    renderExamHistoryList();
  } else {
    renderPracticeTestList();
  }
}

// ------------------------------------------------------------
// Tab "History" — mặc định hiện DANH SÁCH GỘP THEO ĐỀ (1 card/đề, kể cả
// đề có nhiều lần làm), không liệt kê từng attempt ra ngay. Click vào 1
// card -> xem chi tiết toàn bộ các lần làm của đúng đề đó (renderExamHistoryDetail).
// ------------------------------------------------------------
function renderExamHistoryList() {
  const zone = document.getElementById('practice-zone');
  if (!zone) return;

  const skillFilter = state.examState.filters.skill;

  const filteredRows = (state.examState.historyState.rows || [])
    .filter(att => matchesSkillFilter(
      att.exams?.exam_type,
      state.examState.examSkillMap[att.exam_id] ?? null,
      skillFilter
    ));

  // Đang xem chi tiết 1 đề cụ thể -> render list attempt của riêng đề đó.
  if (state.examState.historyState.expandedExamId) {
    renderExamHistoryDetail(state.examState.historyState.expandedExamId, filteredRows);
    return;
  }

  if (filteredRows.length === 0) {
    zone.innerHTML = `
      <div class="empty-state" style="text-align:center; padding:40px 20px;">
        <div style="font-size:40px; margin-bottom:10px;">🗂️</div>
        <div style="font-weight:600; color:var(--ink);">Chưa có lịch sử làm bài</div>
        <div style="color:var(--ink-mute); margin-top:6px; font-size:13px;">Các đề đã nộp sẽ xuất hiện ở đây.</div>
      </div>
    `;
    return;
  }

  // Gộp theo exam_id — filteredRows đã order theo submitted_at desc từ
  // loadExamHistory() nên phần tử đầu tiên gặp mỗi exam_id chính là lần
  // làm gần nhất, không cần sort lại.
  const groupsByExam = {};
  filteredRows.forEach(att => {
    if (!groupsByExam[att.exam_id]) {
      groupsByExam[att.exam_id] = {
        examId: att.exam_id,
        examTitle: att.exams?.title || 'Đề thi',
        attempts: []
      };
    }
    groupsByExam[att.exam_id].attempts.push(att);
  });
  const groups = Object.values(groupsByExam);

  zone.innerHTML = `<div class="exam-grid">${groups.map(g => renderExamHistoryGroupCard(g)).join('')}</div>`;
}

// Card đại diện 1 đề trong danh sách gộp — hiện thông tin lần làm gần
// nhất + số lần đã làm, KHÔNG có nút Xem lại/Làm lại trực tiếp (vì có
// thể có nhiều attempt, click vào card để chọn đúng lần làm cần thao tác).
function renderExamHistoryGroupCard(group) {
  const latest = group.attempts[0];
  const scoreText = (latest.total_score != null && latest.total_possible != null)
    ? `${latest.total_score}/${latest.total_possible}`
    : '—';
  const submittedText = latest.submitted_at
    ? new Date(latest.submitted_at).toLocaleDateString('vi-VN')
    : '—';
  const isPassed = latest.status === 'passed';
  const badgeCls = isPassed ? 'exam-status-passed' : 'exam-status-retry';
  const badgeLabel = isPassed ? 'Đạt' : 'Chưa đạt';
  const countText = group.attempts.length > 1
    ? `Đã làm ${group.attempts.length} lần`
    : 'Đã làm 1 lần';

  return `
    <div class="exam-card" style="cursor:pointer;" onclick="openExamHistoryDetail('${group.examId}')">
      <div class="exam-card-info">
        <div class="exam-card-title">${group.examTitle}</div>
        <div class="exam-card-meta">
          <span>${countText}</span>
          <span>·</span>
          <span>Gần nhất: ${submittedText}</span>
        </div>
        <div class="exam-card-status-row">
          <span class="exam-status-badge ${badgeCls}">${badgeLabel} (lần gần nhất)</span>
          <span class="exam-score-text">${scoreText} điểm</span>
        </div>
      </div>
    </div>
  `;
}

function openExamHistoryDetail(examId) {
  state.examState.historyState.expandedExamId = examId;
  renderExamHistoryList();
}

function closeExamHistoryDetail() {
  state.examState.historyState.expandedExamId = null;
  renderExamHistoryList();
}

// Chi tiết 1 đề — liệt kê TOÀN BỘ attempt của đề đó (filteredRows đã lọc
// sẵn theo dropdown "Dạng bài"), mỗi attempt vẫn dùng renderExamHistoryCard()
// cũ (đủ nút Xem lại/Làm lại riêng từng lần) — không viết lại logic card.
function renderExamHistoryDetail(examId, filteredRows) {
  const zone = document.getElementById('practice-zone');
  if (!zone) return;

  const attempts = filteredRows.filter(att => att.exam_id === examId);
  const examTitle = attempts[0]?.exams?.title || 'Đề thi';

  if (attempts.length === 0) {
    // Đề vừa xem đã bị lọc mất do đổi dropdown "Dạng bài" -> quay lại danh sách gộp.
    closeExamHistoryDetail();
    return;
  }

  zone.innerHTML = `
    <div style="width:100%;">
      <button type="button" class="btn btn-outline" onclick="closeExamHistoryDetail()" style="margin-bottom:16px;">
        ← Quay lại danh sách
      </button>
      <h3 style="margin-bottom:14px; color:var(--ink); font-size:16px;">${examTitle} — ${attempts.length} lần làm</h3>
      <div class="exam-grid">${attempts.map(att => renderExamHistoryCard(att)).join('')}</div>
    </div>
  `;
}

// Card riêng cho tab History — khác renderExamCard() (Bước 4) vì dữ liệu
// gốc là 1 attempt cụ thể (không phải 1 đề + attempt mới nhất), và badge
// chỉ có 2 trạng thái Đạt/Chưa đạt thay vì 3-4 trạng thái như tab "Hiện tại".
function renderExamHistoryCard(attempt) {
  const examTitle = attempt.exams?.title || 'Đề thi';
  const scoreText = (attempt.total_score != null && attempt.total_possible != null)
    ? `${attempt.total_score}/${attempt.total_possible}`
    : '—';
  const submittedText = attempt.submitted_at
    ? new Date(attempt.submitted_at).toLocaleDateString('vi-VN')
    : '—';

  // status='passed' -> Đạt; submitted/needs_retry -> Chưa đạt (theo đúng
  // yêu cầu Bước 5, không tính lại theo pass_threshold_pct).
  const isPassed = attempt.status === 'passed';
  const badgeCls = isPassed ? 'exam-status-passed' : 'exam-status-retry';
  const badgeLabel = isPassed ? 'Đạt' : 'Chưa đạt';

  return `
    <div class="exam-card">
      <div class="exam-card-info">
        <div class="exam-card-title">${examTitle}</div>
        <div class="exam-card-meta">
          <span>Nộp ngày: ${submittedText}</span>
        </div>
        <div class="exam-card-status-row">
          <span class="exam-status-badge ${badgeCls}">${badgeLabel}</span>
          <span class="exam-score-text">${scoreText} điểm</span>
        </div>
      </div>
      <div class="exam-card-actions">
        <button class="btn btn-outline" onclick="viewExamAttemptResult('${attempt.id}')">
          Xem lại
        </button>
        <button class="btn btn-primary" onclick="startExamAttempt('${attempt.exam_id}')">
          Làm lại
        </button>
      </div>
    </div>
  `;
}

// ------------------------------------------------------------
// Bước 3 — khung sườn 2 tab "Hiện tại" / "History" cho tab Luyện đề.
// Bước 4: tab "Hiện tại" đã có logic lọc thật qua getPracticeCardStatus().
// Bước 5: tab "History" đã có logic thật qua loadExamHistory() — tải lại
// MỖI LẦN chuyển sang tab này (đảm bảo phản ánh đúng filter ngày hiện tại,
// đơn giản hơn cache lại kết quả cũ).
// ------------------------------------------------------------
async function switchPracticeTab(tabKey) {
  state.examState.activeTab = tabKey;

  document.querySelectorAll('.practice-tab-btn').forEach(btn => {
    const isActive = btn.dataset.practiceTab === tabKey;
    btn.classList.toggle('active', isActive);
    btn.style.background = isActive ? 'var(--ink)' : 'transparent';
    btn.style.color = isActive ? '#fff' : 'var(--ink)';
  });

  // 2 input filter ngày chỉ có ý nghĩa ở tab History -> ẩn/hiện theo tab.
  const filterBar = document.getElementById('practice-history-filters');
  if (filterBar) filterBar.style.display = tabKey === 'history' ? 'flex' : 'none';

  // Dropdown "Trạng thái" chỉ áp dụng tab "Hiện tại" (Bước 6) -> ẩn ở History.
  const statusFilterLabel = document.getElementById('practice-status-filter-label');
  if (statusFilterLabel) statusFilterLabel.style.display = tabKey === 'current' ? 'flex' : 'none';

  if (tabKey === 'history') {
    state.examState.historyState.expandedExamId = null; // luôn mở lại từ danh sách gộp, không giữ chi tiết đề lần trước
    renderPracticeTestLoading();
    await loadExamHistory();
    renderExamHistoryList();
  } else {
    renderPracticeTestList();
  }
}

// cardStatus: kết quả từ getPracticeCardStatus(exam), chỉ truyền khi render
// ở tab "Hiện tại" (Bước 4). Khi gọi từ tab "History" (chưa có logic riêng,
// xem renderPracticeTestList()) hoặc từ nơi khác chưa cập nhật, cardStatus
// undefined -> tự tính lại bằng getPracticeCardStatus() để không vỡ code cũ.
function renderExamCard(exam, cardStatus) {
  const attempt = exam.latestAttempt;
  const examTypeLabel = exam.exam_type === 'full' ? 'Đề tổng hợp' : 'Đề theo kỹ năng';
  const status = cardStatus || getPracticeCardStatus(exam);

  let statusHtml = '';
  let actionsHtml = '';

  if (status.key === 'new') {
    // Chưa có attempt nào -> "Chưa làm"
    statusHtml = `<span class="exam-status-badge exam-status-new">Chưa làm</span>`;
    actionsHtml = `
      <button class="btn btn-primary" onclick="startExamAttempt('${exam.id}')">
        Bắt đầu
      </button>
    `;
  } else if (status.key === 'in_progress') {
    statusHtml = `<span class="exam-status-badge exam-status-progress">Đang làm dở</span>`;
    actionsHtml = `
      <button class="btn btn-primary" onclick="continueExamAttempt('${attempt.id}')">
        Tiếp tục làm bài
      </button>
    `;
  } else if (status.key === 'free') {
    // Cấp thấp hơn cấp hiện tại: luyện tập tự do, bắt đầu như đề mới
    // (startExamAttempt tự tăng attempt_number).
    const scoreText = (attempt && attempt.total_score != null && attempt.total_possible != null)
      ? `${attempt.total_score}/${attempt.total_possible}`
      : '—';
    statusHtml = `
      <span class="exam-status-badge exam-status-new">Luyện tập lại</span>
      <span class="exam-score-text">${scoreText} điểm (lần gần nhất)</span>
    `;
    actionsHtml = `
      <button class="btn btn-outline" onclick="viewExamAttemptResult('${attempt.id}')">
        Xem lại
      </button>
      <button class="btn btn-primary" onclick="startExamAttempt('${exam.id}')">
        Bắt đầu
      </button>
    `;
  } else if (status.key === 'due_retry') {
    // Đã nộp (submitted/passed/needs_retry) VÀ next_retry_date <= hôm nay
    // -> "Đến hạn làm lại" (badge xanh dương), bất kể status thô là gì.
    const scoreText = (attempt.total_score != null && attempt.total_possible != null)
      ? `${attempt.total_score}/${attempt.total_possible}`
      : '—';

    statusHtml = `
      <span class="exam-status-badge exam-status-due-retry">Đến hạn làm lại</span>
      <span class="exam-score-text">${scoreText} điểm</span>
    `;
    actionsHtml = `
      <button class="btn btn-outline" onclick="viewExamAttemptResult('${attempt.id}')">
        Xem lại
      </button>
      <button class="btn btn-primary" onclick="startExamAttempt('${exam.id}')">
        Làm lại
      </button>
    `;
  } else {
    // Fallback — dùng khi render ở tab "History" (chưa lọc theo status.key ở
    // trên) cho các attempt đã nộp nhưng chưa/không đến hạn làm lại. Giữ
    // nguyên logic hiển thị cũ (label/màu theo đúng status thô trong DB).
    const scoreText = (attempt.total_score != null && attempt.total_possible != null)
      ? `${attempt.total_score}/${attempt.total_possible}`
      : '—';

    const statusLabelMap = {
      submitted: 'Đã nộp bài',
      passed: 'Đạt',
      needs_retry: 'Cần làm lại'
    };
    const statusClassMap = {
      submitted: 'exam-status-submitted',
      passed: 'exam-status-passed',
      needs_retry: 'exam-status-retry'
    };
    const label = statusLabelMap[attempt.status] || attempt.status;
    const cls = statusClassMap[attempt.status] || 'exam-status-submitted';

    statusHtml = `
      <span class="exam-status-badge ${cls}">${label}</span>
      <span class="exam-score-text">${scoreText} điểm</span>
    `;
    actionsHtml = `
      <button class="btn btn-outline" onclick="viewExamAttemptResult('${attempt.id}')">
        Xem lại
      </button>
      <button class="btn btn-primary" onclick="startExamAttempt('${exam.id}')">
        Làm lại
      </button>
    `;
  }

  return `
    <div class="exam-card">
      <div class="exam-card-info">
        <div class="exam-card-title">${exam.title}</div>
        <div class="exam-card-meta">
          <span>${examTypeLabel}</span>
          <span>·</span>
          <span>Điểm đạt: ${exam.pass_threshold_pct}%</span>
        </div>
        <div class="exam-card-status-row">
          ${statusHtml}
        </div>
      </div>
      <div class="exam-card-actions">
        ${actionsHtml}
      </div>
    </div>
  `;
}

// ------------------------------------------------------------
// Bắt đầu làm bài — insert exam_attempts mới + load cấu trúc đề
// CHƯA render UI câu hỏi, chỉ log state để xác nhận load đúng.
// ------------------------------------------------------------
async function startExamAttempt(examId) {
  if (!state.currentUser) {
    alert('Bạn cần đăng nhập để làm bài.');
    return;
  }

  try {
    // 1. Tính attempt_number kế tiếp = số attempt trước đó của user với đề này + 1
    const { data: prevAttempts, error: prevError } = await supabaseClient
      .from('exam_attempts')
      .select('attempt_number')
      .eq('exam_id', examId)
      .eq('user_id', state.currentUser.id)
      .order('attempt_number', { ascending: false })
      .limit(1);

    if (prevError) {
      console.error('Lỗi kiểm tra lịch sử attempt:', prevError);
      alert('Không thể bắt đầu làm bài, vui lòng thử lại.');
      return;
    }

    const nextAttemptNumber = (prevAttempts && prevAttempts.length > 0)
      ? prevAttempts[0].attempt_number + 1
      : 1;

    // 2. Insert exam_attempts mới
    const { data: newAttempt, error: insertError } = await supabaseClient
      .from('exam_attempts')
      .insert({
        exam_id: examId,
        user_id: state.currentUser.id,
        attempt_number: nextAttemptNumber,
        status: 'in_progress',
        started_at: new Date().toISOString()
      })
      .select()
      .single();

    if (insertError) {
      console.error('Lỗi tạo attempt mới:', insertError);
      alert('Không thể bắt đầu làm bài, vui lòng thử lại.');
      return;
    }

    // 3. Load cấu trúc đề (sections -> subsections -> questions join question_bank)
    const structure = await loadExamStructure(examId);
    if (!structure) {
      alert('Không thể tải nội dung đề thi, vui lòng thử lại.');
      return;
    }

    // 4. Làm phẳng cây thành danh sách câu hỏi tuần tự, kèm passage nếu có
    const flatQuestions = flattenExamStructure(structure);
    const passageIds = [...new Set(
      flatQuestions
        .map(q => q.question_bank && q.question_bank.passage_id)
        .filter(Boolean)
    )];
    const passagesMap = await loadPassagesByIds(passageIds);

    // 5. Lưu vào state, chuyển vào câu đầu tiên (thuộc section/subsection đầu tiên)
    state.examState.currentAttempt = newAttempt;
    state.examState.currentExamStructure = structure;
    state.examState.activeSectionIndex = 0;
    state.examState.flatQuestions = flatQuestions;
    state.examState.passagesMap = passagesMap;
    state.examState.currentQuestionIndex = 0;
    state.examState.selectedAnswers = {};

    // Build map tra cứu nhanh section theo id (title, time_limit_seconds...)
    // dùng cho timer, không phải duyệt lại cây mỗi lần.
    const sectionsById = {};
    (structure || []).forEach(section => { sectionsById[section.id] = section; });
    state.examState.sectionsById = sectionsById;

    // Reset trạng thái timer/khóa section cho attempt mới
    state.examState.lockedSections = {};
    state.examState.timerActiveSectionId = null;
    clearSectionTimer();

    console.log('[exam] Attempt mới đã tạo:', newAttempt);
    console.log('[exam] Cấu trúc đề đã load:', structure);
    console.log('[exam] Danh sách câu hỏi đã làm phẳng:', flatQuestions);
    console.log('[exam] Passages map:', passagesMap);

    // Đề mới bắt đầu -> hạ cánh ở màn "Danh sách các phần" để học viên tự
    // chọn section muốn làm trước, thay vì ép vào thẳng câu hỏi đầu tiên.
    renderSectionOverview();
  } catch (err) {
    console.error('Lỗi không xác định khi bắt đầu làm bài:', err);
    alert('Đã có lỗi xảy ra, vui lòng thử lại.');
  }
}

// ------------------------------------------------------------
// Làm phẳng cây sections -> subsections -> questions thành 1 mảng
// tuần tự, mỗi phần tử giữ kèm thông tin section/subsection cha
// để tiện hiển thị instruction_text/tiêu đề khi render từng câu.
// ------------------------------------------------------------
function flattenExamStructure(structure) {
  const flat = [];
  (structure || []).forEach(section => {
    (section.subsections || []).forEach(subsection => {
      (subsection.questions || []).forEach(q => {
        flat.push({
          ...q,
          sectionId: section.id,
          sectionTitle: section.title,
          subsectionId: subsection.id,
          instruction_text: subsection.instruction_text,
          // Đặt tên khác qb.audio_url (audio riêng từng câu, nằm trong
          // current.question_bank.audio_url) để tránh nhầm lẫn — đây là
          // audio DÙNG CHUNG cho cả dạng bài (vd 1 file nghe cho cả problem 1).
          subsectionAudioUrl: subsection.audio_url
        });
      });
    });
  });
  return flat;
}

// ------------------------------------------------------------
// Load nội dung passages theo danh sách passage_id (dùng chung
// cho nhiều câu hỏi cùng 1 passage_id, tránh query lặp lại).
// ------------------------------------------------------------
async function loadPassagesByIds(passageIds) {
  if (!passageIds || passageIds.length === 0) return {};

  try {
    const { data, error } = await supabaseClient
      .from('passages')
      .select('id, title, content, audio_url')
      .in('id', passageIds);

    if (error) {
      console.error('Lỗi tải passages:', error);
      return {};
    }

    const map = {};
    (data || []).forEach(p => { map[p.id] = p; });
    return map;
  } catch (err) {
    console.error('Lỗi không xác định khi tải passages:', err);
    return {};
  }
}

// ------------------------------------------------------------
// Load cấu trúc đề: exam_sections -> exam_subsections -> exam_questions
// join question_bank, sort theo order_index ở mọi cấp.
// ------------------------------------------------------------
async function loadExamStructure(examId) {
  try {
    const { data: sections, error: sectionsError } = await supabaseClient
      .from('exam_sections')
      .select('id, exam_id, skill_id, title, time_limit_seconds, order_index, skills ( code )')
      .eq('exam_id', examId)
      .order('order_index', { ascending: true });

    if (sectionsError) {
      console.error('Lỗi tải exam_sections:', sectionsError);
      return null;
    }

    const sectionIds = (sections || []).map(s => s.id);
    let subsectionsBySection = {};

    if (sectionIds.length > 0) {
      const { data: subsections, error: subsectionsError } = await supabaseClient
        .from('exam_subsections')
        .select('id, exam_section_id, instruction_text, audio_url, order_index')
        .in('exam_section_id', sectionIds)
        .order('order_index', { ascending: true });

      if (subsectionsError) {
        console.error('Lỗi tải exam_subsections:', subsectionsError);
        return null;
      }

      (subsections || []).forEach(sub => {
        if (!subsectionsBySection[sub.exam_section_id]) {
          subsectionsBySection[sub.exam_section_id] = [];
        }
        subsectionsBySection[sub.exam_section_id].push(sub);
      });
    }

    const allSubsectionIds = Object.values(subsectionsBySection).flat().map(s => s.id);
    let questionsBySubsection = {};

    if (allSubsectionIds.length > 0) {
      const { data: questions, error: questionsError } = await supabaseClient
        .from('exam_questions')
        .select(`
          id, exam_subsection_id, question_id, order_index, points,
          question_bank (
            id, skill_id, passage_id, question_type, question_text,
            audio_url, choices, correct_answer, explanation, difficulty
          )
        `)
        .in('exam_subsection_id', allSubsectionIds)
        .order('order_index', { ascending: true });

      if (questionsError) {
        console.error('Lỗi tải exam_questions:', questionsError);
        return null;
      }

      (questions || []).forEach(q => {
        if (!questionsBySubsection[q.exam_subsection_id]) {
          questionsBySubsection[q.exam_subsection_id] = [];
        }
        questionsBySubsection[q.exam_subsection_id].push(q);
      });
    }

    // Ghép lại thành cây lồng nhau, đã sort sẵn theo order_index ở từng cấp
    const structuredSections = (sections || []).map(section => {
      const subsections = (subsectionsBySection[section.id] || []).map(sub => {
        return {
          ...sub,
          questions: questionsBySubsection[sub.id] || []
        };
      });
      return {
        ...section,
        subsections
      };
    });

    return structuredSections;
  } catch (err) {
    console.error('Lỗi không xác định khi load cấu trúc đề:', err);
    return null;
  }
}

// ------------------------------------------------------------
// Render màn làm bài — chỉ hiện câu hỏi hiện tại (currentQuestionIndex).
// CHƯA làm nộp bài thật (chỉ gọi placeholder submitExamAttempt ở bước 9).
// ------------------------------------------------------------
function renderExamTaking() {
  switchMainSection('exam-taking');

  const zone = document.getElementById('exam-taking-zone');
  if (!zone) {
    console.error('Không tìm thấy #exam-taking-zone trong HTML. Cần thêm container này.');
    return;
  }

  const flatQuestions = state.examState.flatQuestions;
  const idx = state.examState.currentQuestionIndex;
  const current = flatQuestions[idx];

  if (!current) {
    clearSectionTimer();
    zone.innerHTML = `
      <div class="empty-state" style="text-align:center; padding:40px 20px;">
        <div style="color:var(--ink-mute); font-size:13px;">Đề thi này chưa có câu hỏi nào.</div>
      </div>
    `;
    return;
  }

  // Phát hiện khi chuyển sang section khác (kể cả lần render đầu tiên) để
  // khởi động timer đúng section — không restart nếu vẫn cùng section
  // (renderExamTaking() được gọi rất nhiều lần: chọn đáp án, flag...).
  if (state.examState.timerActiveSectionId !== current.sectionId) {
    state.examState.timerActiveSectionId = current.sectionId;
    startSectionTimer(current.sectionId);
  }

  const qb = current.question_bank || {};
  const passage = qb.passage_id ? state.examState.passagesMap[qb.passage_id] : null;
  const isSectionLocked = !!state.examState.lockedSections[current.sectionId];

  let html = '';

  // KHÔNG có nút quay lại "Danh sách các phần" ở đây theo đúng model đã chốt:
  // học viên phải hoàn thành (nút "Hoàn thành phần này" ở dưới) hoặc bị hết
  // giờ mới được quay ra chọn section khác — không cho rời tự do giữa chừng.

  // Đồng hồ đếm ngược của section hiện tại
  html += `
    <div class="exam-timer-bar">
      <span class="exam-timer-section-name">${current.sectionTitle || ''}</span>
      <span class="exam-timer-display" id="exam-timer-display">--:--</span>
    </div>
  `;

  // Lưới số câu hỏi trong phạm vi section hiện tại (current.sectionId),
  // click nhảy tự do tới bất kỳ câu nào trong cùng section.
  html += renderQuestionNavGrid(current.sectionId, idx);

  // Instruction của subsection hiện tại — tự đổi khi qua câu thuộc subsection khác
  // vì luôn đọc trực tiếp từ current.instruction_text mỗi lần render.
  //
  // Audio dùng chung của dạng bài: giống thi JLPT thật, chỉ phát 1 lần —
  // sau khi bấm "Nghe audio" thì disable nút luôn (đổi text + icon), tránh
  // học viên bấm lại giữa chừng làm audio restart từ đầu. Trạng thái
  // "đã bấm nghe" lưu theo subsectionId trong state.examState (Set), để
  // nút vẫn disable đúng khi re-render do chuyển câu trong cùng dạng bài
  // (goToQuestionIndex() đã sửa để audio không bị dừng khi đó).
  state.examState.playedSubsectionAudioIds = state.examState.playedSubsectionAudioIds || new Set();
  const subsectionAudioPlayed = current.subsectionId &&
    state.examState.playedSubsectionAudioIds.has(current.subsectionId);

  html += `
    <div class="exam-instruction-box">
      <div class="exam-instruction-label">${current.sectionTitle || ''}</div>
      <div class="exam-instruction-text">${current.instruction_text || ''}</div>
      ${current.subsectionAudioUrl ? `
        <button class="btn btn-outline exam-audio-btn" ${subsectionAudioPlayed ? 'disabled' : ''}
          onclick="playSubsectionAudioOnce('${current.subsectionId}', '${current.subsectionAudioUrl}')" style="margin-top:10px;">
          <i class="ti ti-player-play"></i> ${subsectionAudioPlayed ? 'Đã nghe audio' : 'Nghe audio'}
        </button>
      ` : ''}
    </div>
  `;

  if (isSectionLocked) {
    html += `
      <div class="exam-locked-banner">
        <i class="ti ti-lock"></i> Đã hết giờ phần này — câu trả lời không thể chỉnh sửa thêm.
      </div>
    `;
  }

  // Passage dùng chung cho các câu cùng passage_id — hiện phía trên câu hỏi
  if (passage) {
    // Ẩn tiêu đề passage riêng ở skill Đọc hiểu (reading) trong màn LÀM BÀI —
    // theo yêu cầu, không đụng tới màn Đáp án (renderResultPassageBox vẫn
    // hiện title bình thường, không thuộc phạm vi thay đổi này).
    const currentSection = state.examState.sectionsById[current.sectionId];
    // isReadingSection: tên biến giữ nguyên từ lúc chỉ áp dụng cho Đọc hiểu,
    // nay đã mở rộng ẩn title cho cả Ngữ pháp (grammar) — cả 2 skill này
    // dùng chung 1 đoạn văn/mondai nên tiêu đề riêng của passage là dư thừa.
    const isReadingSection = currentSection?.skills?.code === 'reading' || currentSection?.skills?.code === 'grammar';
    const showPassageTitle = passage.title && !isReadingSection;

    html += `
      <div class="exam-passage-box">
        ${showPassageTitle ? `<div class="exam-passage-title">${passage.title}</div>` : ''}
        ${passage.audio_url ? `
          <button class="btn btn-outline exam-audio-btn" onclick="playExamAudio('${passage.audio_url}')">
            <i class="ti ti-player-play"></i> Nghe đoạn hội thoại
          </button>
        ` : ''}
        ${passage.content ? `<div class="exam-passage-content">${passage.content}</div>` : ''}
      </div>
    `;
  }

  // Nội dung câu hỏi theo đúng loại
  // Tính số thứ tự cục bộ trong section (Y HỆT logic đánh số trong
  // renderQuestionNavGrid) để hiện "Câu N" khớp đúng số trên lưới nav.
  const sectionQuestionsForNumbering = flatQuestions.filter(q => q.sectionId === current.sectionId);
  const localQuestionNumber = sectionQuestionsForNumbering.findIndex(q => q.id === current.id) + 1;

  html += `<div class="exam-question-block">`;
  html += `<div class="exam-question-number">Câu ${localQuestionNumber}</div>`;
  html += `<div class="exam-question-content">${qb.question_text || ''}</div>`;

  if (qb.audio_url) {
    // Cùng nguyên tắc "chỉ nghe 1 lần" như audio dùng chung của dạng bài
    // (playSubsectionAudioOnce) — theo dõi theo current.id (từng câu) thay
    // vì subsectionId, vì đây là audio riêng của câu này, không dùng chung.
    state.examState.playedQuestionAudioIds = state.examState.playedQuestionAudioIds || new Set();
    const questionAudioPlayed = state.examState.playedQuestionAudioIds.has(current.id);
    html += `
      <button class="btn btn-outline exam-audio-btn" ${questionAudioPlayed ? 'disabled' : ''}
        onclick="playQuestionAudioOnce('${current.id}', '${qb.audio_url}')">
        <i class="ti ti-player-play"></i> ${questionAudioPlayed ? 'Đã nghe audio' : 'Nghe audio'}
      </button>
    `;
  }

  // Chuẩn hóa question_type (trim/lowercase) để tránh lệch do khoảng trắng/
  // hoa-thường lỡ nhập từ admin, và LUÔN có fallback hiển thị rõ nếu vẫn
  // không khớp, thay vì để trống âm thầm.
  const normalizedType = (qb.question_type || '').trim().toLowerCase();

  if (normalizedType === 'multiple_choice') {
    if (Array.isArray(qb.choices) && qb.choices.length > 0) {
      html += renderMultipleChoiceAnswers(current, qb.choices, qb.correct_answer, isSectionLocked);
    } else {
      console.warn('[exam] Câu multiple_choice nhưng thiếu/rỗng choices:', current.id, qb);
      html += `<div class="exam-question-warning">⚠️ Câu hỏi này chưa có đáp án (choices rỗng trong question_bank).</div>`;
    }
  } else if (normalizedType === 'fill_blank') {
    html += renderFillBlankAnswer(current, isSectionLocked);
  } else {
    console.warn('[exam] question_type không nhận diện được:', JSON.stringify(qb.question_type), '- câu:', current.id, qb);
    html += `<div class="exam-question-warning">⚠️ Không nhận diện được loại câu hỏi ("${qb.question_type}"). Kiểm tra lại question_bank.question_type trong DB.</div>`;
  }

  html += renderSaveStatusIndicator(current.id);

  const isFlagged = !!state.examState.flaggedQuestions[current.id];
  html += `
    <label class="exam-flag-checkbox">
      <input type="checkbox" ${isFlagged ? 'checked' : ''} ${isSectionLocked ? 'disabled' : ''} onchange="toggleFlagCurrentQuestion()" />
      Đánh dấu để xem lại
    </label>
  `;

  html += `</div>`;

  // Nút điều hướng Câu trước / Câu sau — CHỈ trong phạm vi section hiện tại.
  // Chuyển sang section khác giờ chỉ qua "Hoàn thành phần này" (đưa về màn
  // tổng quan để chọn phần tiếp theo) hoặc khi hết giờ — không cho rời tự do.
  const prevQuestion = flatQuestions[idx - 1];
  const nextQuestion = flatQuestions[idx + 1];
  const isFirstInSection = !prevQuestion || prevQuestion.sectionId !== current.sectionId;
  const isLastInSection = !nextQuestion || nextQuestion.sectionId !== current.sectionId;

  html += `
    <div class="exam-nav-buttons">
      <button class="btn btn-outline" onclick="goToPrevQuestion()" ${isFirstInSection || isSectionLocked ? 'disabled' : ''}>
        <i class="ti ti-arrow-left"></i> Câu trước
      </button>
      <button class="btn btn-primary" onclick="completeCurrentSection()" ${isSectionLocked ? 'disabled' : ''}>
        Hoàn thành phần này
      </button>
      <button class="btn btn-outline" onclick="goToNextQuestion()" ${isLastInSection || isSectionLocked ? 'disabled' : ''}>
        Câu sau <i class="ti ti-arrow-right"></i>
      </button>
    </div>
  `;

  // Link phụ "Nộp toàn bộ bài" — vẫn luôn truy cập được kể cả đang làm dở 1
  // phần (đúng yêu cầu "Nộp bài" luôn hiển thị, cho nộp sớm từ trước).
  html += `
    <div class="exam-submit-whole-link-wrap">
      <button class="exam-submit-whole-link exam-submit-trigger-btn" onclick="submitExamAttempt()">
        Hoặc nộp toàn bộ bài thi ngay bây giờ
      </button>
    </div>
  `;

  zone.innerHTML = html;
}

// ------------------------------------------------------------
// Lưới số câu hỏi trong phạm vi section hiện tại — đánh số 1..n
// theo thứ tự trong section (không phải index toàn đề), click
// nhảy tự do tới bất kỳ câu nào cùng section.
// 4 trạng thái: chưa làm / đã làm / đã đánh dấu / đang xem
// ------------------------------------------------------------
function renderQuestionNavGrid(sectionId, activeGlobalIndex) {
  const flatQuestions = state.examState.flatQuestions;

  const sectionQuestions = flatQuestions
    .map((q, globalIndex) => ({ q, globalIndex }))
    .filter(item => item.q.sectionId === sectionId);

  const cellsHtml = sectionQuestions.map((item, localIndex) => {
    const { q, globalIndex } = item;
    const isActive = globalIndex === activeGlobalIndex;
    const isFlagged = !!state.examState.flaggedQuestions[q.id];
    const isAnswered = state.examState.selectedAnswers[q.id] !== undefined
      && state.examState.selectedAnswers[q.id] !== '';

    // Ưu tiên hiển thị: đang xem > đã đánh dấu > đã làm > chưa làm
    let stateClass = 'exam-navnum-empty';
    if (isFlagged) stateClass = 'exam-navnum-flagged';
    if (isAnswered) stateClass = 'exam-navnum-done';
    if (isActive) stateClass = 'exam-navnum-active';

    return `
      <button
        type="button"
        class="exam-navnum ${stateClass}"
        onclick="goToQuestionIndex(${globalIndex})"
      >${localIndex + 1}</button>
    `;
  }).join('');

  return `<div class="exam-navnum-grid">${cellsHtml}</div>`;
}

// ------------------------------------------------------------
// Điều hướng câu hỏi — nhảy tự do (từ lưới), câu trước/sau (từ nút)
// ------------------------------------------------------------
function goToQuestionIndex(globalIndex) {
  const flatQuestions = state.examState.flatQuestions;
  if (globalIndex < 0 || globalIndex >= flatQuestions.length) return;

  // Dừng audio của câu đang xem trước khi nhảy sang câu khác — hàm này
  // dùng chung cho cả lưới số câu lẫn nút Câu trước/sau (goToPrevQuestion/
  // goToNextQuestion đều gọi qua đây), nên chỉ cần chèn 1 chỗ.
  //
  // NGOẠI LỆ: audio DÙNG CHUNG cho cả dạng bài (subsectionAudioUrl) phải
  // phát LIÊN TỤC xuyên suốt các câu trong CÙNG 1 dạng bài, không bị dừng/
  // phát lại mỗi lần đổi câu — khác với audio riêng từng câu (qb.audio_url,
  // vẫn dừng bình thường như cũ vì sang câu khác là nội dung audio khác).
  const currentQ = flatQuestions[state.examState.currentQuestionIndex];
  const nextQ = flatQuestions[globalIndex];
  const isSameSharedSubsectionAudio =
    currentQ && nextQ &&
    currentQ.subsectionId === nextQ.subsectionId &&
    currentQ.subsectionAudioUrl &&
    state.currentAudio && state.currentAudio.src &&
    state.currentAudio.src.indexOf(currentQ.subsectionAudioUrl) !== -1;

  if (!isSameSharedSubsectionAudio) {
    stopCurrentAudio();
  }

  state.examState.currentQuestionIndex = globalIndex;
  renderExamTaking();
}

function goToPrevQuestion() {
  const flatQuestions = state.examState.flatQuestions;
  const idx = state.examState.currentQuestionIndex;
  const prevQuestion = flatQuestions[idx - 1];

  // Chỉ đi trong phạm vi section hiện tại — chuyển sang section khác giờ
  // phải qua "Hoàn thành phần này" (đưa về màn tổng quan để chọn tiếp),
  // không cho rời tự do giữa chừng.
  if (!prevQuestion || prevQuestion.sectionId !== flatQuestions[idx].sectionId) return;

  goToQuestionIndex(idx - 1);
}

function goToNextQuestion() {
  const flatQuestions = state.examState.flatQuestions;
  const idx = state.examState.currentQuestionIndex;
  const current = flatQuestions[idx];
  const nextQuestion = flatQuestions[idx + 1];

  if (!nextQuestion || nextQuestion.sectionId !== current.sectionId) return;

  goToQuestionIndex(idx + 1);
}

// Toggle checkbox "Đánh dấu để xem lại" cho câu đang xem — update state
// và upsert is_flagged ngay xuống attempt_answers.
function toggleFlagCurrentQuestion() {
  const current = state.examState.flatQuestions[state.examState.currentQuestionIndex];
  if (!current) return;

  const isFlagged = !!state.examState.flaggedQuestions[current.id];
  if (isFlagged) {
    delete state.examState.flaggedQuestions[current.id];
  } else {
    state.examState.flaggedQuestions[current.id] = true;
  }
  renderExamTaking();

  upsertAttemptAnswer(current, { is_flagged: !isFlagged });
}

// ------------------------------------------------------------
// Render đáp án multiple_choice — choices hiện đang là mảng string
// (có thể là text thuần hoặc HTML <img>), render bằng innerHTML.
// Nhận `current` (item trong flatQuestions) thay vì chỉ id, để có
// sẵn current.question_id (FK question_bank) dùng cho autosave.
// ------------------------------------------------------------
function renderMultipleChoiceAnswers(current, choices, correctAnswer, isLocked) {
  if (!Array.isArray(choices)) return '';

  const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
  const selected = state.examState.selectedAnswers[current.id];

  const optionsHtml = choices.map((choiceValue, i) => {
    const label = labels[i] || (i + 1);
    const isSelected = selected === choiceValue;
    // Truyền INDEX thay vì giá trị đáp án thô vào onclick — đáp án có thể
    // chứa dấu ngoặc kép (HTML <img src="..." alt="...">), nếu escape rồi
    // nhét thẳng vào thuộc tính onclick="..." (cũng dùng ngoặc kép) sẽ làm
    // vỡ HTML attribute giữa chừng khiến click không chạy được hàm gì cả.
    // Dùng index -> selectMultipleChoiceAnswer tự tra lại đúng giá trị gốc
    // từ choices[i], tuyệt đối an toàn, không cần escape.
    return `
      <button
        type="button"
        class="exam-choice-btn ${isSelected ? 'selected' : ''}"
        ${isLocked ? 'disabled' : `onclick="selectMultipleChoiceAnswer('${current.id}', ${i})"`}
      >
        <span class="exam-choice-label">${label}</span>
        <span class="exam-choice-content">${choiceValue}</span>
      </button>
    `;
  }).join('');

  return `<div class="exam-choices-grid">${optionsHtml}</div>`;
}

// ------------------------------------------------------------
// Render input fill_blank — autosave khi blur, debounce nhẹ.
// ------------------------------------------------------------
function renderFillBlankAnswer(current, isLocked) {
  const currentValue = state.examState.selectedAnswers[current.id] || '';
  return `
    <div class="exam-fill-blank-wrap">
      <input
        type="text"
        class="exam-fill-blank-input"
        placeholder="Nhập câu trả lời..."
        value="${escapeHtml(currentValue)}"
        ${isLocked ? 'disabled' : `
          oninput="handleFillBlankInput('${current.id}', this.value)"
          onblur="handleFillBlankBlur('${current.id}')"
        `}
      />
    </div>
  `;
}

// ------------------------------------------------------------
// multiple_choice: chọn xong autosave NGAY (không debounce, vì click
// là hành động rời rạc, không cần đợi).
// Nhận choiceIndex thay vì giá trị đáp án thô (xem lý do ở renderMultipleChoiceAnswers).
// ------------------------------------------------------------
function selectMultipleChoiceAnswer(examQuestionId, choiceIndex) {
  const current = state.examState.flatQuestions.find(q => q.id === examQuestionId);
  if (!current) return;

  const choices = current.question_bank && current.question_bank.choices;
  if (!Array.isArray(choices) || !choices[choiceIndex]) return;

  const value = choices[choiceIndex];

  state.examState.selectedAnswers[examQuestionId] = value;
  renderExamTaking();

  upsertAttemptAnswer(current, { selected_answer: value });
}

// ------------------------------------------------------------
// fill_blank: gõ chỉ cập nhật local state (KHÔNG re-render toàn bộ,
// tránh làm input mất focus/con trỏ giữa chừng khi đang gõ).
// ------------------------------------------------------------
function handleFillBlankInput(examQuestionId, value) {
  state.examState.selectedAnswers[examQuestionId] = value;
  // Không gọi renderExamTaking() ở đây — chỉ lưu tạm, tránh phá input đang gõ.
}

// fill_blank: khi rời khỏi ô input (blur) mới autosave, có debounce nhẹ
// để tránh spam upsert nếu blur/focus liên tục trong thời gian ngắn.
function handleFillBlankBlur(examQuestionId) {
  const current = state.examState.flatQuestions.find(q => q.id === examQuestionId);
  if (!current) return;

  const value = state.examState.selectedAnswers[examQuestionId] || '';

  // Hiện "Đang lưu..." ngay, rồi debounce việc gọi upsert thật sự.
  setSaveStatus(examQuestionId, 'saving');
  renderSaveStatusIndicatorInPlace(examQuestionId);

  clearTimeout(examFillBlankDebounceTimers[examQuestionId]);
  examFillBlankDebounceTimers[examQuestionId] = setTimeout(() => {
    upsertAttemptAnswer(current, { selected_answer: value });
  }, 900); // debounce nhẹ ~0.9s, trong khoảng ≤1-2s yêu cầu
}

// ------------------------------------------------------------
// Upsert 1 hoặc nhiều field vào attempt_answers theo (attempt_id, question_id).
// Lưu ý: attempt_answers.question_id trỏ tới question_bank.id, TỨC LÀ
// current.question_id (cột FK có sẵn trên exam_questions) — không phải
// current.id (là id của bảng exam_questions, chỉ dùng làm key state cục bộ).
// ------------------------------------------------------------
async function upsertAttemptAnswer(current, fields) {
  const attemptId = state.examState.currentAttempt && state.examState.currentAttempt.id;
  if (!attemptId) {
    console.error('Không có attempt_id hiện tại, không thể lưu đáp án.');
    return;
  }

  setSaveStatus(current.id, 'saving');
  renderSaveStatusIndicatorInPlace(current.id);

  try {
    const { error } = await supabaseClient
      .from('attempt_answers')
      .upsert(
        {
          attempt_id: attemptId,
          question_id: current.question_id,
          answered_at: new Date().toISOString(),
          ...fields
        },
        { onConflict: 'attempt_id,question_id' }
      );

    if (error) throw error;

    setSaveStatus(current.id, 'saved');
  } catch (err) {
    // KHÔNG nuốt lỗi — log rõ + báo lỗi lên UI cho học viên biết đáp án chưa lưu được.
    console.error('Lỗi lưu đáp án (attempt_answers upsert):', err);
    setSaveStatus(current.id, 'error', err.message || 'Không thể lưu đáp án, vui lòng thử lại.');
  }

  renderSaveStatusIndicatorInPlace(current.id);
}

function setSaveStatus(examQuestionId, status, message) {
  state.examState.saveStatus[examQuestionId] = { status, message: message || '' };
}

// ------------------------------------------------------------
// Chỉ render lại khối chỉ báo "Đang lưu.../Đã lưu tự động/Lỗi" —
// KHÔNG re-render toàn bộ màn hình, để không phá focus của input
// đang gõ hoặc gây giật khi autosave chạy nền.
// ------------------------------------------------------------
function renderSaveStatusIndicatorInPlace(examQuestionId) {
  const el = document.getElementById(`exam-save-status-${examQuestionId}`);
  if (!el) return; // câu hỏi đang hiện không phải câu này nữa thì bỏ qua, không lỗi gì
  el.outerHTML = renderSaveStatusIndicator(examQuestionId);
}

function renderSaveStatusIndicator(examQuestionId) {
  const info = state.examState.saveStatus[examQuestionId];
  if (!info) {
    return `<div class="exam-save-status" id="exam-save-status-${examQuestionId}"></div>`;
  }

  if (info.status === 'saving') {
    return `<div class="exam-save-status exam-save-status-saving" id="exam-save-status-${examQuestionId}">Đang lưu...</div>`;
  }
  if (info.status === 'saved') {
    return `<div class="exam-save-status exam-save-status-saved" id="exam-save-status-${examQuestionId}"><i class="ti ti-check"></i> Đã lưu tự động</div>`;
  }
  if (info.status === 'error') {
    return `<div class="exam-save-status exam-save-status-error" id="exam-save-status-${examQuestionId}"><i class="ti ti-alert-triangle"></i> Lỗi lưu: ${escapeHtml(info.message)}</div>`;
  }
  return `<div class="exam-save-status" id="exam-save-status-${examQuestionId}"></div>`;
}

// Escape giá trị để nhét an toàn vào onclick='...' dạng string literal JS
function escapeForAttr(value) {
  return JSON.stringify(String(value));
}

// Escape để hiển thị trong attribute value="" của input (fill_blank)
function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// ------------------------------------------------------------
// Phát audio cho câu hỏi/đoạn văn — tái dùng state.currentAudio
// và stopCurrentAudio() đã có sẵn ở app.js, không tạo cơ chế audio mới.
// ------------------------------------------------------------
function playExamAudio(url) {
  stopCurrentAudio();
  state.currentAudio = new Audio(url);
  state.currentAudio.play().catch(e => console.log(e));
}

// Audio dùng chung cho cả dạng bài — chỉ cho phát 1 lần (giống điều kiện
// thi JLPT thật). Đánh dấu đã nghe theo subsectionId rồi render lại để
// nút tự disable ngay, cả khi chuyển câu trong cùng dạng bài sau đó.
function playSubsectionAudioOnce(subsectionId, url) {
  state.examState.playedSubsectionAudioIds = state.examState.playedSubsectionAudioIds || new Set();
  if (state.examState.playedSubsectionAudioIds.has(subsectionId)) return; // phòng double-click trước khi kịp re-render
  state.examState.playedSubsectionAudioIds.add(subsectionId);
  playExamAudio(url);
  renderExamTaking();
}

// Audio riêng của 1 câu hỏi — cùng nguyên tắc chỉ phát 1 lần, nhưng đánh
// dấu theo examQuestionId (current.id) thay vì subsectionId, vì mỗi câu có
// nội dung audio khác nhau, không liên quan gì đến câu khác trong cùng
// dạng bài.
function playQuestionAudioOnce(examQuestionId, url) {
  state.examState.playedQuestionAudioIds = state.examState.playedQuestionAudioIds || new Set();
  if (state.examState.playedQuestionAudioIds.has(examQuestionId)) return; // phòng double-click trước khi kịp re-render
  state.examState.playedQuestionAudioIds.add(examQuestionId);
  playExamAudio(url);
  renderExamTaking();
}

// ------------------------------------------------------------
// Nghe lại audio ở màn Đáp án (renderResultQuestionDetail) — CHỈ màn này
// có yêu cầu icon play/pause đổi theo trạng thái, màn làm bài (playExamAudio
// ở trên) không cần nên giữ nguyên, không đụng vào.
// Vẫn tái dùng state.currentAudio/stopCurrentAudio() có sẵn — không tạo
// audio element hay cơ chế phát mới, chỉ thêm phần track id câu đang phát
// để biết đường đổi icon đúng nút.
// ------------------------------------------------------------
function toggleReviewQuestionAudio(examQuestionId, url) {
  // Bấm đúng nút đang gắn với state.currentAudio hiện tại (dù đang phát hay
  // đang tạm dừng) -> pause()/play() TẠI CHỖ, không tạo lại Audio mới, không
  // gọi stopCurrentAudio() -> giữ nguyên currentTime, tiếp tục đúng vị trí
  // đã dừng thay vì phát lại từ đầu.
  if (state.examState.playingReviewAudioId === examQuestionId && state.currentAudio) {
    if (state.currentAudio.paused) {
      state.currentAudio.play().catch(e => console.log(e));
      setReviewAudioIcon(examQuestionId, true);
    } else {
      state.currentAudio.pause();
      setReviewAudioIcon(examQuestionId, false);
    }
    return;
  }

  // Bấm sang 1 audio khác (câu/passage khác) -> đây mới là lúc cần dừng hẳn
  // + unload audio cũ (đổi bài thật sự, không thể "tiếp tục" audio cũ được
  // nữa), rồi tải audio mới và phát từ đầu.
  resetReviewAudioUI(state.examState.playingReviewAudioId);
  stopCurrentAudio();

  state.currentAudio = new Audio(url);
  state.examState.playingReviewAudioId = examQuestionId;
  setReviewAudioIcon(examQuestionId, true);

  const resetOnFinish = () => {
    resetReviewAudioUI(examQuestionId);
    if (state.examState.playingReviewAudioId === examQuestionId) {
      state.examState.playingReviewAudioId = null;
    }
  };
  state.currentAudio.onended = resetOnFinish;
  state.currentAudio.onerror = resetOnFinish;

  // Cập nhật thanh tiến độ theo tiến trình phát thật (currentTime/duration)
  // — chạy liên tục trong lúc phát, KHÔNG chạy khi đang bị người dùng kéo
  // (kéo dùng seekReviewAudio() riêng, xử lý trực tiếp trên state.currentAudio).
  state.currentAudio.ontimeupdate = () => updateReviewAudioProgress(examQuestionId);

  state.currentAudio.play().catch(e => {
    console.log(e);
    resetOnFinish();
  });
}

function setReviewAudioIcon(examQuestionId, isPlaying) {
  if (!examQuestionId) return;
  const icon = document.getElementById(`review-audio-icon-${examQuestionId}`);
  if (icon) icon.className = isPlaying ? 'ti ti-player-pause' : 'ti ti-player-play';
}

// Đồng bộ thanh <input type="range"> theo vị trí phát thật. Bỏ qua nếu chưa
// có duration hợp lệ (đang tải metadata) để tránh chia cho 0/NaN.
function updateReviewAudioProgress(examQuestionId) {
  const bar = document.getElementById(`review-audio-progress-${examQuestionId}`);
  if (!bar || !state.currentAudio) return;
  const duration = state.currentAudio.duration;
  if (!isFinite(duration) || duration <= 0) return;
  bar.value = (state.currentAudio.currentTime / duration) * 100;
}

// Học viên kéo thanh tiến độ để tua tới vị trí khác — CHỈ tua được audio
// đang thật sự phát (khớp id đang track), bấm/kéo thanh của nút không phải
// đang phát thì bỏ qua (không có audio nào gắn với nó để tua).
function seekReviewAudio(examQuestionId, percent) {
  if (state.examState.playingReviewAudioId !== examQuestionId || !state.currentAudio) return;
  const duration = state.currentAudio.duration;
  if (!isFinite(duration) || duration <= 0) return;
  state.currentAudio.currentTime = (parseFloat(percent) / 100) * duration;
}

// Đổi tốc độ phát — PER-AUDIO: chỉ áp dụng cho đúng audio đang gắn
// (playingReviewAudioId khớp), không "dính" sang audio khác. Không cần tự
// reset về 1x khi chuyển bài vì mỗi lần chuyển sang audio khác đều tạo
// `new Audio()` mới (xem toggleReviewQuestionAudio), mà Audio mới luôn mặc
// định playbackRate = 1 sẵn.
function setReviewAudioSpeed(examQuestionId, rate, btnEl) {
  if (state.examState.playingReviewAudioId !== examQuestionId || !state.currentAudio) return;
  state.currentAudio.playbackRate = rate;

  const group = btnEl.closest('.exam-audio-speed-group');
  if (group) {
    group.querySelectorAll('.exam-audio-speed-btn').forEach(b => b.classList.remove('active'));
    btnEl.classList.add('active');
  }
}

// ------------------------------------------------------------
// Phím Space = play/pause cho audio đang gắn ở màn Đáp án (không phát mới,
// không áp dụng cho màn Câu hỏi/Vocab vì 2 nơi đó không set
// playingReviewAudioId — biến này CHỈ được set trong
// toggleReviewQuestionAudio(), tức chỉ khi đang ở màn Đáp án).
// Đăng ký 1 lần, global, nhưng tự guard bên trong để không nuốt Space của
// input/button khác trên trang (gõ chữ, nút "Quay lại danh sách", tab lọc
// Đúng/Sai...).
// ------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space') return;

  const active = document.activeElement;
  const tag = active?.tagName;

  // Đang gõ trong ô nhập liệu -> không phải lúc nào Space cũng nên bị chặn.
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  // Đang focus đúng nút audio của mình (nút play hoặc nút tốc độ) -> để
  // trình duyệt tự xử lý Space=click như bình thường (onclick có sẵn đã
  // làm đúng việc cần làm), tránh xử lý trùng 2 lần.
  if (tag === 'BUTTON' && (active.classList.contains('exam-audio-btn') || active.classList.contains('exam-audio-speed-btn'))) {
    return;
  }

  // Đang focus 1 button/link KHÁC (nút "Quay lại danh sách", tab lọc...) ->
  // không nuốt Space của chúng, để hành vi mặc định (click) chạy bình thường.
  if (tag === 'BUTTON' || tag === 'A') return;

  // Còn lại -> coi Space là phím tắt toggle play/pause cho audio đang gắn
  // ở màn Đáp án, nếu có audio nào đang thực sự gắn.
  if (!state.examState.playingReviewAudioId || !state.currentAudio) return;

  e.preventDefault(); // chặn hành vi cuộn trang mặc định của phím Space
  const id = state.examState.playingReviewAudioId;
  if (state.currentAudio.paused) {
    state.currentAudio.play().catch(err => console.log(err));
    setReviewAudioIcon(id, true);
  } else {
    state.currentAudio.pause();
    setReviewAudioIcon(id, false);
  }
});

// Reset icon về play + thanh tiến độ về 0 + bỏ highlight nút tốc độ cho 1
// nút cụ thể (dùng khi dừng, phát xong, lỗi, hoặc chuyển sang phát nút khác).
function resetReviewAudioUI(examQuestionId) {
  if (!examQuestionId) return;
  setReviewAudioIcon(examQuestionId, false);
  const bar = document.getElementById(`review-audio-progress-${examQuestionId}`);
  if (bar) bar.value = 0;
  const speedGroup = document.getElementById(`review-audio-speed-${examQuestionId}`);
  if (speedGroup) speedGroup.querySelectorAll('.exam-audio-speed-btn').forEach(b => b.classList.remove('active'));
}

// ============================================================
// TIMER THEO SECTION — MODEL "PHẢI HOÀN THÀNH MỚI ĐƯỢC CHUYỂN"
// Học viên tự chọn THỨ TỰ làm các section qua màn tổng quan, nhưng một khi
// đã vào 1 section thì phải hoàn thành (bấm "Hoàn thành phần này") hoặc bị
// hết giờ mới được quay ra chọn section khác — không có khái niệm tạm dừng
// giữa chừng, nên timer vẫn là wall-clock liên tục đơn giản như bản gốc.
//
// section_timing lưu dạng:
// { "<section_id>": { "started_at": "<ISO>", "completed_at": "<ISO>|null" } }
// - started_at: mốc bắt đầu, KHÔNG đổi trong suốt vòng đời section.
// - completed_at: null khi đang làm; có giá trị khi đã hoàn thành thủ công
//   (hết giờ thì KHÔNG set completed_at, dùng remaining<=0 để suy ra trạng
//   thái "expired" thay vì set completed_at, để phân biệt lý do kết thúc).
// remaining = time_limit_seconds - (Date.now() - started_at) — tính lại từ
// mốc thời gian thật mỗi lần tick, không đếm lùi biến số trong bộ nhớ.
// ============================================================

// Đọc/khởi tạo entry cho 1 section (không ghi DB ở đây).
function getOrCreateTimingEntry(sectionId) {
  const attempt = state.examState.currentAttempt;
  if (!attempt) return null;

  if (!attempt.section_timing) attempt.section_timing = {};
  if (!attempt.section_timing[sectionId]) {
    attempt.section_timing[sectionId] = { started_at: null, completed_at: null };
  }
  return attempt.section_timing[sectionId];
}

// Ghi toàn bộ section_timing xuống DB.
async function persistSectionTiming() {
  const attempt = state.examState.currentAttempt;
  if (!attempt) return;

  try {
    const { error } = await supabaseClient
      .from('exam_attempts')
      .update({ section_timing: attempt.section_timing || {} })
      .eq('id', attempt.id);

    if (error) {
      console.error('Lỗi lưu section_timing:', error);
    }
  } catch (err) {
    console.error('Lỗi không xác định khi lưu section_timing:', err);
  }
}

// Tính remaining hiện tại — luôn tính lại từ started_at thật, wall-clock liên tục.
function computeSectionRemaining(section) {
  const entry = getOrCreateTimingEntry(section.id);
  if (!entry || !entry.started_at) return section.time_limit_seconds;

  const elapsedSeconds = Math.floor((Date.now() - new Date(entry.started_at).getTime()) / 1000);
  return Math.max(0, section.time_limit_seconds - elapsedSeconds);
}

// Trạng thái hiển thị của 1 section trên màn tổng quan:
// not_started | in_progress | expired (hết giờ) | completed (đã hoàn thành thủ công)
function getSectionDisplayStatus(section) {
  const attempt = state.examState.currentAttempt;
  const entry = attempt && attempt.section_timing ? attempt.section_timing[section.id] : null;

  if (!entry || !entry.started_at) return 'not_started';
  if (entry.completed_at) return 'completed';

  const remaining = computeSectionRemaining(section);
  return remaining > 0 ? 'in_progress' : 'expired';
}

// Đã "xong" (không thể vào lại nữa) nếu completed hoặc expired.
function isSectionDone(section) {
  const status = getSectionDisplayStatus(section);
  return status === 'completed' || status === 'expired';
}

// Bắt đầu đồng hồ cho 1 section — gọi khi học viên VÀO section (lần đầu
// hoặc F5 quay lại section đang làm dở). Set started_at nếu chưa có, rồi tick.
async function startSectionTimer(sectionId) {
  clearSectionTimer();

  const section = state.examState.sectionsById[sectionId];
  if (!section || !section.time_limit_seconds) {
    console.error('Không tìm thấy section hoặc thiếu time_limit_seconds:', sectionId);
    return;
  }

  const entry = getOrCreateTimingEntry(sectionId);
  if (!entry) return;

  if (!entry.started_at) {
    entry.started_at = new Date().toISOString();
    await persistSectionTiming();
  }

  // Nếu trong lúc chờ persist học viên đã rời đi thì thôi, không tick nữa.
  if (state.examState.timerActiveSectionId !== sectionId) return;

  const remainingNow = computeSectionRemaining(section);
  if (remainingNow <= 0) {
    updateTimerDisplay(0);
    handleSectionTimeout(sectionId);
    return;
  }

  tickSectionTimer(section);
  state.examState.currentSectionTimerId = setInterval(() => {
    tickSectionTimer(section);
  }, 1000);
}

function clearSectionTimer() {
  if (state.examState.currentSectionTimerId) {
    clearInterval(state.examState.currentSectionTimerId);
    state.examState.currentSectionTimerId = null;
  }
}

function tickSectionTimer(section) {
  const remaining = computeSectionRemaining(section);
  updateTimerDisplay(remaining);

  if (remaining <= 0) {
    clearSectionTimer();
    handleSectionTimeout(section.id);
  }
}

// Chỉ update text đồng hồ trực tiếp qua DOM — KHÔNG gọi renderExamTaking()
// mỗi giây, tránh phá input đang gõ / giật màn hình liên tục.
function updateTimerDisplay(remainingSeconds) {
  const el = document.getElementById('exam-timer-display');
  if (!el) return;

  const clamped = Math.max(0, remainingSeconds);
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  el.textContent = `${m}:${String(s).padStart(2, '0')}`;

  el.classList.toggle('exam-timer-warning', clamped > 0 && clamped <= 300);
  el.classList.toggle('exam-timer-danger', clamped > 0 && clamped <= 60);
}

// Học viên bấm "Hoàn thành phần này" — hoàn thành thủ công trước khi hết
// giờ, khóa input, quay về màn tổng quan để chọn section tiếp theo.
async function completeCurrentSection() {
  const current = state.examState.flatQuestions[state.examState.currentQuestionIndex];
  if (!current) return;

  // Đếm số câu chưa trả lời TRONG PHẠM VI section này (không tính toàn đề).
  const sectionQuestions = state.examState.flatQuestions.filter(q => q.sectionId === current.sectionId);
  const unansweredCount = sectionQuestions.filter(q => {
    const val = state.examState.selectedAnswers[q.id];
    return val === undefined || val === null || val === '';
  }).length;

  const confirmMsg = unansweredCount > 0
    ? `Bạn còn ${unansweredCount} câu chưa làm trong phần này. Hoàn thành phần này? Bạn sẽ không thể quay lại chỉnh sửa sau khi xác nhận.`
    : 'Hoàn thành phần này? Bạn sẽ không thể quay lại chỉnh sửa sau khi xác nhận.';

  if (!confirm(confirmMsg)) return;

  // Dừng audio đang phát của section vừa hoàn thành trước khi rời đi
  // (về màn tổng quan hoặc sang section khác).
  stopCurrentAudio();

  clearSectionTimer();

  const entry = getOrCreateTimingEntry(current.sectionId);
  if (entry) {
    entry.completed_at = new Date().toISOString();
    await persistSectionTiming();
  }

  state.examState.lockedSections[current.sectionId] = true; // khóa input nếu còn render lại
  state.examState.timerActiveSectionId = null;

  goToNextIncompleteSectionOrSubmit();
}

// Xử lý khi 1 section hết giờ trong lúc đang active: khóa input, thông báo,
// rồi quay về màn tổng quan để chọn section khác — hoặc tự nộp bài nếu
// không còn section nào khác để làm.
function handleSectionTimeout(sectionId) {
  // Hết giờ cũng là 1 điểm chuyển section (tự động) — dừng audio đang
  // phát của section vừa hết giờ trước khi khóa/chuyển màn.
  stopCurrentAudio();

  state.examState.lockedSections[sectionId] = true;
  state.examState.timerActiveSectionId = null;

  const section = state.examState.sectionsById[sectionId];
  alert(`Đã hết giờ phần "${section ? section.title : ''}".`);

  goToNextIncompleteSectionOrSubmit();
}

// Sau khi 1 section kết thúc (hoàn thành thủ công hoặc hết giờ): nếu còn
// section khác chưa xong -> về màn tổng quan để chọn; nếu tất cả đã xong
// -> để học viên tự bấm Nộp bài ở màn tổng quan (không tự động nộp), TRỪ
// khi tất cả đều do HẾT GIỜ (không còn gì để làm chủ động) thì tự nộp luôn.
function goToNextIncompleteSectionOrSubmit() {
  const allSections = Object.values(state.examState.sectionsById);
  const hasIncomplete = allSections.some(s => !isSectionDone(s));

  if (hasIncomplete) {
    renderSectionOverview();
    return;
  }

  const allExpired = allSections.every(s => getSectionDisplayStatus(s) === 'expired');
  if (allExpired) {
    submitExamAttempt({ skipConfirm: true });
  } else {
    renderSectionOverview();
  }
}

// ------------------------------------------------------------
// Học viên chọn 1 section từ màn tổng quan để vào làm — nhảy tới câu đầu
// tiên của section đó (hoặc câu đầu tiên CHƯA trả lời nếu đang làm dở).
// ------------------------------------------------------------
function enterSection(sectionId) {
  // Dừng audio còn sót lại (nếu có) trước khi vào section mới.
  stopCurrentAudio();

  const section = state.examState.sectionsById[sectionId];
  if (!section) return;

  if (isSectionDone(section)) {
    alert('Phần này đã hoàn thành hoặc đã hết giờ, không thể vào lại.');
    return;
  }

  const flatQuestions = state.examState.flatQuestions;
  const sectionQuestions = flatQuestions.filter(q => q.sectionId === sectionId);
  if (sectionQuestions.length === 0) {
    alert('Phần này chưa có câu hỏi nào.');
    return;
  }

  // Vào lại section đang làm dở thì nhảy tới câu đầu tiên CHƯA trả lời (nếu
  // có), tiện hơn là luôn bắt đầu lại từ câu 1.
  const firstUnanswered = sectionQuestions.find(q => {
    const val = state.examState.selectedAnswers[q.id];
    return val === undefined || val === null || val === '';
  });
  const target = firstUnanswered || sectionQuestions[0];

  state.examState.currentQuestionIndex = flatQuestions.findIndex(q => q.id === target.id);
  renderExamTaking();
}

// ------------------------------------------------------------
// Màn "Danh sách các phần" — hiển thị toàn bộ section của đề, học viên tự
// chọn THỨ TỰ muốn làm. Section đang làm dở phải hoàn thành/hết giờ mới
// được vào section khác (nút "Vào làm" bị khóa với section đã "done").
// ------------------------------------------------------------
function renderSectionOverview() {
  switchMainSection('exam-taking');

  const zone = document.getElementById('exam-taking-zone');
  if (!zone) {
    console.error('Không tìm thấy #exam-taking-zone trong HTML.');
    return;
  }

  const structure = state.examState.currentExamStructure || [];
  const flatQuestions = state.examState.flatQuestions;

  const statusLabelMap = {
    not_started: 'Chưa làm',
    in_progress: 'Đang làm dở',
    expired: 'Đã hết giờ',
    completed: 'Đã hoàn thành'
  };
  const statusClassMap = {
    not_started: 'exam-status-new',
    in_progress: 'exam-status-progress',
    expired: 'exam-status-retry',
    completed: 'exam-status-passed'
  };

  const cardsHtml = structure.map(section => {
    const sectionQuestions = flatQuestions.filter(q => q.sectionId === section.id);
    const answeredCount = sectionQuestions.filter(q => {
      const val = state.examState.selectedAnswers[q.id];
      return val !== undefined && val !== null && val !== '';
    }).length;

    const status = getSectionDisplayStatus(section);
    const done = status === 'expired' || status === 'completed';

    let timeLabel;
    if (status === 'not_started') {
      timeLabel = `Thời gian: ${Math.floor(section.time_limit_seconds / 60)} phút`;
    } else if (done) {
      timeLabel = status === 'expired' ? 'Đã hết thời gian' : 'Đã nộp phần này';
    } else {
      const remaining = computeSectionRemaining(section);
      const m = Math.floor(remaining / 60);
      const s = remaining % 60;
      timeLabel = `Còn lại: ${m}:${String(s).padStart(2, '0')}`;
    }

    const buttonLabel = status === 'not_started' ? 'Vào làm' : (done ? statusLabelMap[status] : 'Tiếp tục làm');

    return `
      <div class="exam-section-overview-card">
        <div class="exam-section-overview-info">
          <div class="exam-section-overview-title">${section.title || ''}</div>
          <div class="exam-section-overview-meta">
            <span>${sectionQuestions.length} câu</span>
            <span>·</span>
            <span>${answeredCount}/${sectionQuestions.length} đã làm</span>
            <span>·</span>
            <span>${timeLabel}</span>
          </div>
          <span class="exam-status-badge ${statusClassMap[status]}">${statusLabelMap[status]}</span>
        </div>
        <div class="exam-section-overview-actions">
          <button class="btn ${done ? 'btn-outline' : 'btn-primary'}" ${done ? 'disabled' : ''} onclick="enterSection('${section.id}')">
            ${buttonLabel}
          </button>
        </div>
      </div>
    `;
  }).join('');

  const allDone = structure.every(s => isSectionDone(s));

  const html = `
    <div class="review-page-header">
      <h2>📝 Danh sách các phần</h2>
      <p>Chọn phần bạn muốn làm trước — lưu ý sau khi vào 1 phần cần hoàn thành hoặc hết giờ mới chọn được phần khác.</p>
    </div>

    <div class="exam-section-overview-list">
      ${cardsHtml}
    </div>

    <button class="btn btn-primary exam-submit-trigger-btn" style="margin-top:20px;" onclick="submitExamAttempt()">
      Nộp bài
    </button>
    ${allDone ? '<div class="exam-all-done-note">✓ Bạn đã hoàn thành tất cả các phần. Hãy bấm "Nộp bài" để kết thúc.</div>' : ''}
  `;

  zone.innerHTML = html;
}

// ============================================================
// NỘP BÀI — chấm điểm, tính total_score/section_scores, cập nhật status.
// ============================================================
async function submitExamAttempt(opts) {
  opts = opts || {};
  const skipConfirm = !!opts.skipConfirm;

  // Chặn gọi lại khi đang xử lý dở — vừa để tránh spam-click nút "Nộp
  // bài" tạo nhiều lần chấm điểm/upsert chồng lấn, vừa đề phòng trường
  // hợp hiếm auto-submit (hết giờ) trùng thời điểm học viên tự bấm tay.
  if (state.examState.isSubmitting) return;

  const attempt = state.examState.currentAttempt;
  if (!attempt) {
    console.error('Không có attempt hiện tại, không thể nộp bài.');
    return;
  }

  // Nộp thủ công (nút "Nộp bài") -> hỏi xác nhận, kèm số câu chưa trả lời.
  // Nộp tự động (hết giờ section cuối) -> bỏ qua confirm, nộp ngay.
  if (!skipConfirm) {
    const flatQuestions = state.examState.flatQuestions;
    const answeredCount = flatQuestions.filter(q => {
      const val = state.examState.selectedAnswers[q.id];
      return val !== undefined && val !== null && val !== '';
    }).length;
    const unansweredCount = flatQuestions.length - answeredCount;

    const confirmMsg = unansweredCount > 0
      ? `Bạn còn ${unansweredCount} câu chưa trả lời, chắc chắn muốn nộp bài?`
      : 'Nộp bài — không thể chỉnh sửa sau khi nộp. Xác nhận?';

    if (!confirm(confirmMsg)) return;
  }

  // Dừng audio đang phát trước khi nộp bài — áp dụng cho cả nộp thủ công
  // (nút "Nộp bài") lẫn tự động (hết giờ section cuối, skipConfirm=true),
  // vì cả 2 nhánh đều đi qua điểm này sau khi confirm (hoặc bỏ qua confirm).
  stopCurrentAudio();

  state.examState.isSubmitting = true;
  setExamSubmitButtonsLoading(true);
  clearSectionTimer();

  try {
    // 1. Lấy toàn bộ attempt_answers đã lưu của attempt này. Lấy thêm
    // answered_at để giữ nguyên giá trị cũ khi upsert ở bước 2 (nếu bỏ
    // sót cột NOT NULL này, Postgres sẽ báo lỗi ngay cả ở nhánh UPDATE
    // của ON CONFLICT, vì candidate row vẫn phải hợp lệ trước khi so
    // conflict).
    const { data: savedAnswers, error: answersError } = await supabaseClient
      .from('attempt_answers')
      .select('id, question_id, selected_answer, answered_at')
      .eq('attempt_id', attempt.id);

    if (answersError) throw answersError;

    // Map question_bank.id -> { correctAnswer, points, skillId } lấy từ
    // flatQuestions đã có sẵn (question_bank đã join lúc load cấu trúc đề).
    const questionInfoByBankId = {};
    state.examState.flatQuestions.forEach(q => {
      questionInfoByBankId[q.question_id] = {
        correctAnswer: q.question_bank ? q.question_bank.correct_answer : null,
        points: q.points || 1,
        skillId: q.question_bank ? q.question_bank.skill_id : null
      };
    });

    // 2. Chấm từng attempt_answers: so chuỗi trực tiếp — multiple_choice và
    // fill_blank dùng chung 1 rule (exact match), đúng như đã chốt trước đó.
    // Trước đây update từng row 1 (loop + await tuần tự) -> N round-trip
    // network, đề ~20-30 câu mất ~5s. Giờ gộp thành 1 lệnh upsert() duy
    // nhất với mảng payload đầy đủ cột (khớp đúng unique constraint
    // attempt_id+question_id mà upsertAttemptAnswer() lúc làm bài đã dùng)
    // -> chỉ còn 1 round-trip network cho toàn bộ bước chấm điểm.
    const gradedByBankId = {}; // { question_bank_id: true/false } — dùng để tính điểm ở bước 3
    const answerUpdatePayload = [];

    (savedAnswers || []).forEach(ans => {
      const info = questionInfoByBankId[ans.question_id];
      if (!info) return; // câu không còn thuộc đề (phòng hờ)

      const isCorrect = ans.selected_answer != null && ans.selected_answer === info.correctAnswer;
      gradedByBankId[ans.question_id] = isCorrect;

      answerUpdatePayload.push({
        attempt_id: attempt.id,
        question_id: ans.question_id,
        selected_answer: ans.selected_answer,
        answered_at: ans.answered_at,
        is_correct: isCorrect
      });
    });

    if (answerUpdatePayload.length > 0) {
      const { error: bulkUpdateError } = await supabaseClient
        .from('attempt_answers')
        .upsert(answerUpdatePayload, { onConflict: 'attempt_id,question_id' });

      if (bulkUpdateError) {
        console.error('Lỗi cập nhật is_correct hàng loạt:', bulkUpdateError);
      }
    }

    // 3. Tính total_score / total_possible / section_scores (group theo skill_code)
    // Gom skill_id từ cả question_bank lẫn section (phòng trường hợp fallback
    // phải dùng section.skill_id) để query 1 lần, tránh query thiếu.
    const sectionSkillIds = Object.values(state.examState.sectionsById)
      .map(s => s.skill_id)
      .filter(id => id != null);
    const skillIds = [...new Set([
      ...Object.values(questionInfoByBankId).map(i => i.skillId).filter(id => id != null),
      ...sectionSkillIds
    ])];

    let skillCodeById = {};
    if (skillIds.length > 0) {
      const { data: skillsData, error: skillsError } = await supabaseClient
        .from('skills')
        .select('id, code')
        .in('id', skillIds);

      if (skillsError) {
        console.error('Lỗi tải skills:', skillsError);
      } else {
        (skillsData || []).forEach(s => { skillCodeById[s.id] = s.code; });
      }
    }

    let totalScore = 0;
    let totalPossible = 0;
    const sectionScores = {}; // { "<skill_code>": { score, total } }

    state.examState.flatQuestions.forEach(q => {
      const points = q.points || 1;

      // Ưu tiên skill_id của chính câu hỏi (question_bank.skill_id). Nếu vì lý
      // do nào đó không lấy được (join lỗi/thiếu dữ liệu), fallback về
      // skill_id của SECTION chứa câu này — cột này NOT NULL theo schema
      // exam_sections nên luôn có giá trị, tránh group_key bị rơi về "null".
      const section = state.examState.sectionsById[q.sectionId];
      const skillId = (q.question_bank && q.question_bank.skill_id != null)
        ? q.question_bank.skill_id
        : (section ? section.skill_id : null);

      const skillCode = skillCodeById[skillId] || (skillId != null ? String(skillId) : 'khac');

      if (!sectionScores[skillCode]) {
        sectionScores[skillCode] = { score: 0, total: 0 };
      }
      sectionScores[skillCode].total += points;
      totalPossible += points;

      const isCorrect = gradedByBankId[q.question_id];
      if (isCorrect) {
        sectionScores[skillCode].score += points;
        totalScore += points;
      }
    });

    // Thông tin đề (từ examList, đã có jlpt_level nhờ loadExamListWithAttempts).
    // Đề thuộc cấp THẤP hơn cấp hiện tại của học viên = luyện tập tự do: vẫn chấm
    // điểm, lưu attempt/attempt_answers để xem lại, nhưng KHÔNG ghi
    // question_mistake_tracker và KHÔNG đặt ngày làm lại (next_retry_date = null),
    // để không tạo nhắc/hạn cho nội dung ngoài cấp đang học. Không tìm thấy
    // examInfo -> coi như KHÔNG phải luyện tập (hành vi cũ).
    // (Cột trong DB là jlpt_level; spec ghi 'level'.)
    const examInfo = (state.examState.examList || []).find(e => e.id === attempt.exam_id) || null;
    const isFreePracticeSubmit = !!(examInfo && isBelowCurrentLevel(examInfo.jlpt_level));

    // Tier 7: cập nhật question_mistake_tracker cho từng câu sai trong attempt này.
    // Dùng lại gradedByBankId đã chấm ở bước 2, không chấm lại/không đổi logic điểm.
    // upsert theo (user_id, question_id) — đúng UNIQUE constraint của bảng:
    //   - Chưa có row: insert wrong_count=1, due_date=hôm nay.
    //   - Đã có row: wrong_count++, due_date=hôm nay.
    // Supabase upsert() không hỗ trợ "increment tại chỗ" nên phải đọc wrong_count
    // hiện có trước khi upsert — chấp nhận được vì số câu sai trong 1 lần nộp
    // thường chỉ vài chục, cùng quy mô với vòng lặp update is_correct ở bước 2.
    const wrongBankIds = Object.keys(gradedByBankId).filter(bankId => gradedByBankId[bankId] === false);

    if (!isFreePracticeSubmit && wrongBankIds.length > 0 && state.currentUser) {
      const today = new Date().toISOString().slice(0, 10); // yyyy-mm-dd, khớp kiểu cột `date`

      const { data: existingTrackers, error: trackerFetchError } = await supabaseClient
        .from('question_mistake_tracker')
        .select('question_id, wrong_count')
        .eq('user_id', state.currentUser.id)
        .in('question_id', wrongBankIds);

      if (trackerFetchError) {
        console.error('Lỗi tải question_mistake_tracker hiện có:', trackerFetchError);
      }

      const existingWrongCountByQuestionId = {};
      (existingTrackers || []).forEach(t => {
        existingWrongCountByQuestionId[t.question_id] = t.wrong_count;
      });

      const trackerUpsertPayload = wrongBankIds.map(questionId => ({
        user_id: state.currentUser.id,
        question_id: questionId,
        wrong_count: (existingWrongCountByQuestionId[questionId] || 0) + 1,
        due_date: today
      }));

      const { error: trackerUpsertError } = await supabaseClient
        .from('question_mistake_tracker')
        .upsert(trackerUpsertPayload, { onConflict: 'user_id,question_id' });

      if (trackerUpsertError) {
        console.error('Lỗi upsert question_mistake_tracker:', trackerUpsertError);
      }
    }

    // 4. Xác định status ('passed'/'needs_retry') theo pass_threshold_pct của đề.
    const passThresholdPct = examInfo ? examInfo.pass_threshold_pct : null;
    const scorePct = totalPossible > 0 ? Math.round((totalScore / totalPossible) * 100) : 0;

    const attemptStatus = (passThresholdPct != null && scorePct >= passThresholdPct)
      ? 'passed'
      : 'needs_retry';

    // 5. Tính next_retry_date bằng rule ở exam_retry_rules (hàm dùng chung
    // computeRetryAfterDays() trong exam-retry-rules.js — ưu tiên rule riêng
    // của đề, fallback rule mặc định exam_id IS NULL, trả về null nếu
    // không có rule nào khớp). Tính CHO MỌI LẦN NỘP BÀI, không chỉ khi
    // needs_retry — kể cả đã 'passed' vẫn có gợi ý ngày để làm lại nếu
    // muốn cải thiện điểm (vd đạt 89% vẫn muốn thử lấy 100%). Việc có hiện
    // đề đó trong mục "Đề cần làm lại" hay không là do query ở app.js lọc
    // status='needs_retry' riêng, không liên quan tới việc field này có
    // giá trị hay không.
    //
    // NGOẠI LỆ: nếu đề được đánh dấu retry_disabled=true (Tier 2, cột mới
    // trong bảng exams) -> bỏ qua hoàn toàn, không gọi computeRetryAfterDays,
    // next_retry_date luôn null bất kể exam_retry_rules nào khớp.
    // Luyện tập tự do (đề cấp thấp hơn): bỏ qua, next_retry_date = null.
    let nextRetryDate = null;
    if (!isFreePracticeSubmit && (!examInfo || examInfo.retry_disabled !== true)) {
      const retryAfterDays = await computeRetryAfterDays({
        totalScore,
        totalPossible,
        examId: attempt.exam_id
      });
      if (retryAfterDays != null) {
        const retryDate = new Date();
        retryDate.setDate(retryDate.getDate() + retryAfterDays);
        nextRetryDate = retryDate.toISOString().slice(0, 10); // date only (yyyy-mm-dd), đúng kiểu cột `date`
      }
    }

    // 6. Cập nhật exam_attempts — status theo pass_threshold_pct, kèm next_retry_date
    // (retry_note để trống, admin override bằng ghi chú riêng ở Tier 4 nếu cần).
    const { data: updatedAttempt, error: submitError } = await supabaseClient
      .from('exam_attempts')
      .update({
        status: attemptStatus,
        submitted_at: new Date().toISOString(),
        total_score: totalScore,
        total_possible: totalPossible,
        section_scores: sectionScores,
        next_retry_date: nextRetryDate,
        retry_note: null
      })
      .eq('id', attempt.id)
      .select(`
        id, exam_id, attempt_number, status,
        total_score, total_possible, section_scores,
        started_at, submitted_at, next_retry_date, retry_note,
        exams ( title, exam_type, pass_threshold_pct )
      `)
      .single();

    if (submitError) throw submitError;

    console.log('[exam] Đã nộp bài, kết quả:', updatedAttempt);

    // 6. Build danh sách review từng câu (đúng/sai/đáp án đúng/feedback) từ
    // dữ liệu đã có sẵn trong bộ nhớ (savedAnswers + gradedByBankId), không
    // cần query lại vì vừa mới chấm xong ngay phía trên.
    const answersByBankId = {};
    (savedAnswers || []).forEach(a => {
      answersByBankId[a.question_id] = {
        selected_answer: a.selected_answer,
        is_correct: gradedByBankId[a.question_id] || false
      };
    });
    const questionsReview = buildQuestionsReview(state.examState.flatQuestions, answersByBankId);

    // 6b. Tra sẵn skill code (nếu đề dạng 'skill') để hiển thị "Dạng bài" ở
    // màn kết quả — tái dùng đúng cache/hàm đã có cho dropdown "Dạng bài"
    // ở danh sách đề (ensureSkillCodeMapForExamIds), không query riêng.
    await ensureSkillCodeMapForExamIds([updatedAttempt.exam_id]);

    // 7. Hiển thị màn kết quả đầy đủ (điểm tổng + chi tiết từng câu)
    renderExamResultScreen(updatedAttempt, questionsReview);
  } catch (err) {
    console.error('Lỗi khi nộp bài:', err);
    alert('Đã có lỗi xảy ra khi nộp bài, vui lòng thử lại. Chi tiết: ' + (err.message || err));
  } finally {
    // Luôn chạy dù thành công hay lỗi. Nếu thành công, renderExamResultScreen()
    // đã thay toàn bộ nội dung #exam-taking-zone nên querySelectorAll dưới
    // đây không tìm thấy nút nào nữa (không lỗi, chỉ đơn giản no-op) — chỉ
    // thực sự có tác dụng khôi phục nút khi nộp bài thất bại, để học viên
    // bấm "Nộp bài" lại được.
    state.examState.isSubmitting = false;
    setExamSubmitButtonsLoading(false);
  }
}

// Bật/tắt trạng thái "Đang nộp bài..." trên mọi nút kích hoạt nộp bài
// (nút chính + link phụ "nộp toàn bộ bài thi ngay") — vừa disable để
// chặn spam click, vừa đổi label để học viên biết hệ thống đang xử lý,
// không tưởng bị đứng máy.
function setExamSubmitButtonsLoading(isLoading) {
  document.querySelectorAll('.exam-submit-trigger-btn').forEach(btn => {
    if (isLoading) {
      btn.dataset.originalLabel = btn.dataset.originalLabel || btn.textContent.trim();
      btn.disabled = true;
      btn.textContent = 'Đang nộp bài...';
    } else {
      btn.disabled = false;
      if (btn.dataset.originalLabel) btn.textContent = btn.dataset.originalLabel;
    }
  });
}


// ------------------------------------------------------------
// Tiếp tục làm bài dở (status='in_progress'):
// 1. Load lại attempt + cấu trúc đề + attempt_answers đã lưu, điền sẵn
//    selected_answer/is_flagged vào đúng câu.
// 2. Đọc section_timing để xác định nên resume ở section nào theo
//    thời gian thực đã trôi qua (section nào còn giờ đầu tiên theo
//    thứ tự order_index; section nào chưa từng bắt đầu cũng tính là
//    "còn giờ" vì chưa hề chạy đồng hồ).
// 3. Nếu TẤT CẢ section đã hết giờ khi quay lại → gọi nộp bài luôn
//    (bước 9, hiện là placeholder submitExamAttempt()).
// ------------------------------------------------------------
async function continueExamAttempt(attemptId) {
  try {
    const { data: attempt, error: attemptError } = await supabaseClient
      .from('exam_attempts')
      .select('*')
      .eq('id', attemptId)
      .single();

    if (attemptError || !attempt) {
      console.error('Lỗi tải attempt:', attemptError);
      alert('Không thể tải lại bài làm dở, vui lòng thử lại.');
      return;
    }

    if (attempt.status !== 'in_progress') {
      console.warn('[exam] Attempt không còn ở trạng thái in_progress:', attempt.status);
    }

    // 1. Load lại cấu trúc đề (giống bước 3)
    const structure = await loadExamStructure(attempt.exam_id);
    if (!structure) {
      alert('Không thể tải nội dung đề thi, vui lòng thử lại.');
      return;
    }

    const flatQuestions = flattenExamStructure(structure);
    const passageIds = [...new Set(
      flatQuestions
        .map(q => q.question_bank && q.question_bank.passage_id)
        .filter(Boolean)
    )];
    const passagesMap = await loadPassagesByIds(passageIds);

    const sectionsById = {};
    (structure || []).forEach(section => { sectionsById[section.id] = section; });

    // 2. Load toàn bộ attempt_answers đã lưu của attempt này
    const { data: savedAnswers, error: answersError } = await supabaseClient
      .from('attempt_answers')
      .select('question_id, selected_answer, is_flagged')
      .eq('attempt_id', attemptId);

    if (answersError) {
      console.error('Lỗi tải attempt_answers:', answersError);
      alert('Không thể tải lại đáp án đã lưu, vui lòng thử lại.');
      return;
    }

    // attempt_answers.question_id trỏ tới question_bank.id, còn state cục bộ
    // dùng exam_questions.id làm key -> cần map ngược lại qua current.question_id.
    const questionBankIdToExamQuestionId = {};
    flatQuestions.forEach(q => { questionBankIdToExamQuestionId[q.question_id] = q.id; });

    const selectedAnswers = {};
    const flaggedQuestions = {};
    (savedAnswers || []).forEach(a => {
      const examQuestionId = questionBankIdToExamQuestionId[a.question_id];
      if (!examQuestionId) return; // câu hỏi không còn thuộc đề (hiếm, phòng hờ)

      if (a.selected_answer !== null && a.selected_answer !== undefined && a.selected_answer !== '') {
        selectedAnswers[examQuestionId] = a.selected_answer;
      }
      if (a.is_flagged) {
        flaggedQuestions[examQuestionId] = true;
      }
    });

    // Lưu vào state trước khi tính resume section (submitExamAttempt cần currentAttempt)
    state.examState.currentAttempt = attempt;
    state.examState.currentExamStructure = structure;
    state.examState.flatQuestions = flatQuestions;
    state.examState.passagesMap = passagesMap;
    state.examState.sectionsById = sectionsById;
    state.examState.selectedAnswers = selectedAnswers;
    state.examState.flaggedQuestions = flaggedQuestions;
    state.examState.saveStatus = {};
    state.examState.lockedSections = {};
    state.examState.timerActiveSectionId = null;
    clearSectionTimer();

    console.log('[exam] Resume attempt:', attempt);
    console.log('[exam] Cấu trúc đề đã load lại:', structure);
    console.log('[exam] selectedAnswers khôi phục từ attempt_answers:', selectedAnswers);
    console.log('[exam] flaggedQuestions khôi phục từ attempt_answers:', flaggedQuestions);

    // 3. Xác định nên resume ở đâu, dựa trên section_timing (format mới:
    // { started_at, completed_at }) — tái dùng đúng getSectionDisplayStatus/
    // isSectionDone để nhất quán với logic đang dùng lúc làm bài trực tiếp.
    let resumeSectionId = null;

    for (const section of structure) {
      const entry = attempt.section_timing ? attempt.section_timing[section.id] : null;

      if (!entry || !entry.started_at) {
        continue; // chưa từng vào, không phải section đang làm dở
      }
      if (entry.completed_at) {
        continue; // đã hoàn thành thủ công trước đó, không resume vào đây
      }

      const elapsedSeconds = Math.floor((Date.now() - new Date(entry.started_at).getTime()) / 1000);
      const remaining = section.time_limit_seconds - elapsedSeconds;

      if (remaining > 0) {
        // Đây chính là section đang làm dở (đã bắt đầu, chưa hoàn thành, còn giờ).
        resumeSectionId = section.id;
      } else {
        // Hết giờ trong lúc vắng mặt -> khóa lại.
        state.examState.lockedSections[section.id] = true;
      }
    }

    console.log('[exam] Resume attempt:', attempt);
    console.log('[exam] Cấu trúc đề đã load lại:', structure);
    console.log('[exam] selectedAnswers khôi phục từ attempt_answers:', selectedAnswers);
    console.log('[exam] flaggedQuestions khôi phục từ attempt_answers:', flaggedQuestions);

    if (resumeSectionId) {
      // Có đúng 1 section đang làm dở (còn giờ, chưa hoàn thành) -> vào thẳng
      // section đó, đúng model "phải hoàn thành mới được chuyển".
      const resumeIndex = flatQuestions.findIndex(q => q.sectionId === resumeSectionId);
      state.examState.currentQuestionIndex = resumeIndex >= 0 ? resumeIndex : 0;
      console.log('[exam] Resume tại section đang làm dở:', resumeSectionId);
      renderExamTaking();
      return;
    }

    // Không có section nào đang làm dở (chưa bắt đầu section nào, hoặc vừa
    // hoàn thành/hết giờ 1 section và chưa kịp chọn section tiếp theo trước
    // khi thoát) -> hạ cánh ở màn tổng quan để tự chọn.
    const allSections = Object.values(state.examState.sectionsById);
    const allDoneOrExpired = allSections.length > 0 && allSections.every(s => isSectionDone(s));
    const allExpired = allSections.length > 0 && allSections.every(s => getSectionDisplayStatus(s) === 'expired');

    if (allDoneOrExpired && allExpired) {
      console.log('[exam] Tất cả section đã hết giờ khi quay lại, tự động nộp bài.');
      submitExamAttempt({ skipConfirm: true });
      return;
    }

    renderSectionOverview();
  } catch (err) {
    console.error('Lỗi không xác định khi tiếp tục làm bài:', err);
    alert('Đã có lỗi xảy ra, vui lòng thử lại.');
  }
}

// ------------------------------------------------------------
// "Xem lại" — hiển thị màn điểm số đơn giản, CHỈ load total_score/
// total_possible/section_scores của attempt đã chọn, KHÔNG load lại
// toàn bộ câu hỏi/cấu trúc đề (khác hẳn continueExamAttempt).
//
// Lưu ý: Đây là lần đầu màn kết quả được code trong dự án này — trước
// đó "Bước 9" (nộp bài) mới chỉ có placeholder alert() ở submitExamAttempt(),
// chưa có UI kết quả thật để tái dùng. Hàm renderExamResultScreen() ở dưới
// được thiết kế để dùng chung cho cả 2 chỗ: "Xem lại" (ở đây) và sau này
// khi submitExamAttempt() thực sự tính điểm xong sẽ gọi lại đúng hàm này.
// ------------------------------------------------------------
async function viewExamAttemptResult(attemptId) {
  try {
    const { data: attempt, error } = await supabaseClient
      .from('exam_attempts')
      .select(`
        id, exam_id, attempt_number, status,
        total_score, total_possible, section_scores,
        started_at, submitted_at, next_retry_date, retry_note,
        exams ( title, exam_type, pass_threshold_pct )
      `)
      .eq('id', attemptId)
      .single();

    if (error || !attempt) {
      console.error('Lỗi tải kết quả attempt:', error);
      alert('Không thể tải kết quả bài làm, vui lòng thử lại.');
      return;
    }

    // Cần load lại đầy đủ cấu trúc đề (câu hỏi/đáp án/giải thích) để hiện
    // chi tiết từng câu — khác với thiết kế ban đầu (chỉ load điểm tổng),
    // đánh đổi này là cần thiết để đáp ứng yêu cầu hiện lại toàn bộ bài làm.
    const structure = await loadExamStructure(attempt.exam_id);
    if (!structure) {
      alert('Không thể tải nội dung đề thi để xem chi tiết.');
      renderExamResultScreen(attempt, []);
      return;
    }
    const flatQuestions = flattenExamStructure(structure);

    // startExamAttempt() có set sectionsById/passagesMap khi làm bài, nhưng
    // luồng "Xem lại" (viewExamAttemptResult) này gọi loadExamStructure()
    // độc lập nên cần tự load lại — thiếu sẽ khiến renderResultPassageBox()
    // không tra được passage (passagesMap rỗng/cũ) lẫn không tra được
    // skills.code (sectionsById rỗng/cũ) để quyết định ẩn tiêu đề passage.
    const passageIds = [...new Set(
      flatQuestions
        .map(q => q.question_bank && q.question_bank.passage_id)
        .filter(Boolean)
    )];
    state.examState.passagesMap = await loadPassagesByIds(passageIds);

    const sectionsById = {};
    (structure || []).forEach(section => { sectionsById[section.id] = section; });
    state.examState.sectionsById = sectionsById;

    const { data: savedAnswers, error: answersError } = await supabaseClient
      .from('attempt_answers')
      .select('question_id, selected_answer, is_correct')
      .eq('attempt_id', attemptId);

    if (answersError) {
      console.error('Lỗi tải attempt_answers:', answersError);
      renderExamResultScreen(attempt, []);
      return;
    }

    const answersByBankId = {};
    (savedAnswers || []).forEach(a => {
      answersByBankId[a.question_id] = {
        selected_answer: a.selected_answer,
        is_correct: !!a.is_correct
      };
    });

    const questionsReview = buildQuestionsReview(flatQuestions, answersByBankId);

    // Tra sẵn skill code (nếu đề dạng 'skill') để hiển thị "Dạng bài" ở
    // màn kết quả — tái dùng đúng cache/hàm đã có cho dropdown "Dạng bài".
    await ensureSkillCodeMapForExamIds([attempt.exam_id]);

    renderExamResultScreen(attempt, questionsReview);
  } catch (err) {
    console.error('Lỗi không xác định khi tải kết quả:', err);
    alert('Đã có lỗi xảy ra, vui lòng thử lại.');
  }
}

// ------------------------------------------------------------
// Build danh sách review từng câu từ flatQuestions + map đáp án đã chấm
// (answersByBankId keyed theo question_bank.id, khớp attempt_answers.question_id).
// Dùng chung cho cả 2 nơi: vừa nộp xong (submitExamAttempt) và "Xem lại"
// (viewExamAttemptResult) — đảm bảo hiển thị nhất quán.
// ------------------------------------------------------------
function buildQuestionsReview(flatQuestions, answersByBankId) {
  return flatQuestions.map((q, i) => {
    const qb = q.question_bank || {};
    const answer = answersByBankId[q.question_id] || { selected_answer: null, is_correct: false };

    return {
      examQuestionId: q.id,
      sectionId: q.sectionId,
      sectionTitle: q.sectionTitle,
      subsectionId: q.subsectionId,
      instruction_text: q.instruction_text,
      subsectionAudioUrl: q.subsectionAudioUrl,
      // Đánh số TUẦN TỰ TOÀN ĐỀ (không reset theo từng section) — khớp
      // đúng với số hiện trên lưới tổng quan (renderResultQuestionsGrid
      // cũng dùng chính index toàn mảng này, i + 1).
      globalNumber: i + 1,
      question_type: qb.question_type,
      question_text: qb.question_text,
      choices: qb.choices,
      correct_answer: qb.correct_answer,
      explanation: qb.explanation,
      audio_url: qb.audio_url,
      passage_id: qb.passage_id || null,
      selected_answer: answer.selected_answer,
      is_correct: !!answer.is_correct
    };
  });
}

// [TẮT - Part B ẩn/hiện đáp án màn Kết quả học viên] Đã comment out; khôi phục = bỏ "// " ở đầu dòng.
// ------------------------------------------------------------
// Trạng thái ẩn/hiện đáp án ở màn Kết quả (state.examState.resultView).
// Các hàm dưới đây CHỈ cập nhật state, không render — phần giao diện nối ở bước sau.
// ------------------------------------------------------------
//
// Reset về "ẩn hết, lọc Tất cả" — gọi ở đầu renderExamResultScreen() nên mỗi lần
// mở/render màn kết quả (kể cả "Xem lại") đều bắt đầu từ trạng thái ẩn.
// function initResultRevealState(questionsReview) {
//   state.examState.resultView = {
//     questionsReview: questionsReview || [],
//     revealed: {},
//     filter: 'all'
//   };
// }
//
// function isQuestionRevealed(examQuestionId) {
//   return !!state.examState.resultView.revealed[examQuestionId];
// }
//
// true khi có ít nhất 1 câu và MỌI câu đều đang hiện.
// function areAllQuestionsRevealed() {
//   const { questionsReview } = state.examState.resultView;
//   return questionsReview.length > 0 && questionsReview.every(q => isQuestionRevealed(q.examQuestionId));
// }
//
// flag=true: hiện mọi câu; flag=false: ẩn mọi câu và đặt bộ lọc về 'all'.
// function setAllRevealed(flag) {
//   const view = state.examState.resultView;
//   view.revealed = {};
//   if (flag) {
//     view.questionsReview.forEach(q => { view.revealed[q.examQuestionId] = true; });
//   } else {
//     view.filter = 'all';
//   }
// }
//
// Đảo ẩn/hiện 1 câu. Không đụng filter (nếu đang 'wrong' mà có câu bị ẩn thì
// phần giao diện sẽ xử lý ở bước sau).
// function toggleQuestionReveal(examQuestionId) {
//   const view = state.examState.resultView;
//   if (view.revealed[examQuestionId]) {
//     delete view.revealed[examQuestionId];
//   } else {
//     view.revealed[examQuestionId] = true;
//   }
// }
//
// function setResultFilter(filter) {
//   state.examState.resultView.filter = (filter === 'wrong') ? 'wrong' : 'all';
// }
//
// id các câu đang được liệt kê theo bộ lọc: 'all' -> mọi câu; 'wrong' -> chỉ câu
// !is_correct (không xét revealed, vì lọc "Câu sai" chỉ có nghĩa khi mọi câu đang hiện).
// function getVisibleQuestionIds() {
//   const { questionsReview, filter } = state.examState.resultView;
//   return questionsReview
//     .filter(q => filter !== 'wrong' || !q.is_correct)
//     .map(q => q.examQuestionId);
// }
//
// ------------------------------------------------------------
// Render lưới tổng quan tất cả câu hỏi, tô xanh (đúng) / đỏ (sai hoặc chưa
// trả lời) — click nhảy xuống đúng câu đó trong danh sách chi tiết bên dưới.
// ------------------------------------------------------------
// [TẮT Part B] Bản gốc của lưới số câu — đang dùng (tô xanh/đỏ theo đúng/sai).
function renderResultQuestionsGrid(questionsReview) {
  const cells = questionsReview.map(q => {
    const cls = q.is_correct ? 'exam-review-navnum-correct' : 'exam-review-navnum-wrong';
    return `
      <button type="button" class="exam-review-navnum ${cls}" onclick="scrollToReviewQuestion('${q.examQuestionId}')">
        ${q.globalNumber}
      </button>
    `;
  }).join('');
  return `<div class="exam-review-navnum-grid">${cells}</div>`;
}

// Câu đang ẨN -> ô trung tính (không lộ đúng/sai); câu đang HIỆN -> xanh/đỏ như cũ.
// Ô không có title/aria nói đúng/sai.
// function buildResultGridCells(questionsReview) {
//   return questionsReview.map(q => {
//     const cls = !isQuestionRevealed(q.examQuestionId)
//       ? 'exam-review-navnum-neutral'
//       : (q.is_correct ? 'exam-review-navnum-correct' : 'exam-review-navnum-wrong');
//     return `
//       <button type="button" class="exam-review-navnum ${cls}" onclick="scrollToReviewQuestion('${q.examQuestionId}')">
//         ${q.globalNumber}
//       </button>
//     `;
//   }).join('');
// }
//
// function renderResultQuestionsGrid(questionsReview) {
//   return `<div class="exam-review-navnum-grid">${buildResultGridCells(questionsReview)}</div>`;
// }
//
// Vẽ lại riêng lưới số câu ở sidebar theo state hiện tại (không render lại cả màn).
// function refreshResultGrid() {
//   const grid = document.querySelector('#exam-result-zone .exam-review-navnum-grid');
//   if (!grid) return;
//   grid.innerHTML = buildResultGridCells(state.examState.resultView.questionsReview);
// }
//
function scrollToReviewQuestion(examQuestionId) {
  const el = document.getElementById(`review-q-${examQuestionId}`);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ------------------------------------------------------------
// Render chi tiết từng câu: câu hỏi, đáp án đã chọn, đáp án đúng (nếu sai),
// và feedback/explanation nếu có trong question_bank.
// ------------------------------------------------------------
// [TẮT Part B] Bản gốc (trước Part B) của renderResultQuestionDetail — đang dùng. Bản Part B ở ngay dưới (đã comment).
function renderResultQuestionDetail(q) {
  let answerHtml = '';

  const audioBtnHtml = q.audio_url ? `
    <div class="exam-audio-controls">
      <button type="button" class="btn btn-outline exam-audio-btn" onclick="toggleReviewQuestionAudio('${q.examQuestionId}', '${q.audio_url}')">
        <i class="ti ti-player-play" id="review-audio-icon-${q.examQuestionId}"></i> Nghe lại audio
      </button>
      <input type="range" class="exam-audio-progress" id="review-audio-progress-${q.examQuestionId}"
        min="0" max="100" step="0.1" value="0"
        oninput="seekReviewAudio('${q.examQuestionId}', this.value)" />
      <div class="exam-audio-speed-group" id="review-audio-speed-${q.examQuestionId}">
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 0.5, this)">0.5x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 0.75, this)">0.75x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 1, this)">1x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 1.5, this)">1.5x</button>
      </div>
    </div>
  ` : '';

  const normalizedType = (q.question_type || '').trim().toLowerCase();

  if (normalizedType === 'multiple_choice' && Array.isArray(q.choices)) {
    const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
    const optionsHtml = q.choices.map((choiceValue, i) => {
      const label = labels[i] || (i + 1);
      const isSelected = q.selected_answer === choiceValue;
      const isCorrectChoice = q.correct_answer === choiceValue;

      let cls = '';
      let badge = '';
      if (isSelected && isCorrectChoice) {
        cls = 'exam-review-choice-correct';
        badge = '<span class="exam-review-choice-badge">✓ Bạn đã chọn — Đúng</span>';
      } else if (isSelected && !isCorrectChoice) {
        cls = 'exam-review-choice-wrong';
        badge = '<span class="exam-review-choice-badge">✗ Bạn đã chọn</span>';
      } else if (!isSelected && isCorrectChoice) {
        cls = 'exam-review-choice-correct-unselected';
        badge = '<span class="exam-review-choice-badge">✓ Đáp án đúng</span>';
      }

      return `
        <div class="exam-choice-btn exam-review-choice ${cls}">
          <span class="exam-choice-label">${label}</span>
          <span class="exam-choice-content">${choiceValue}</span>
          ${badge}
        </div>
      `;
    }).join('');

    answerHtml = `<div class="exam-choices-grid">${optionsHtml}</div>`;
  } else if (normalizedType === 'fill_blank') {
    const yourAnswerText = (q.selected_answer != null && q.selected_answer !== '')
      ? q.selected_answer
      : '(Chưa trả lời)';

    answerHtml = `
      <div class="exam-review-fillblank">
        <div class="${q.is_correct ? 'exam-review-answer-correct' : 'exam-review-answer-wrong'}">
          Bạn đã trả lời: <strong>${yourAnswerText}</strong>
        </div>
        ${!q.is_correct ? `<div class="exam-review-answer-correct">Đáp án đúng: <strong>${q.correct_answer || ''}</strong></div>` : ''}
      </div>
    `;
  }

  const feedbackHtml = q.explanation ? `
    <div class="exam-review-feedback">💡 Feedback: ${renderFeedbackMarkdown(q.explanation)}</div>
  ` : '';

  return `
    <div class="exam-question-block exam-review-question-block" id="review-q-${q.examQuestionId}">
      <div class="exam-question-number">
        Câu ${q.globalNumber} <span class="exam-review-section-tag">${q.sectionTitle || ''}</span>
        <span class="exam-status-badge ${q.is_correct ? 'exam-status-passed' : 'exam-status-retry'}">
          ${q.is_correct ? 'Đúng' : 'Sai'}
        </span>
      </div>
      <div class="exam-question-content">${q.question_text || ''}</div>
      ${audioBtnHtml}
      ${answerHtml}
      ${feedbackHtml}
    </div>
  `;
}

// function renderResultQuestionDetail(q) {
//   let answerHtml = '';
//
//   // Nút nghe lại audio câu hỏi ở màn Đáp án — CHỈ ở màn này mới có icon
//   // play/pause đổi theo trạng thái đang phát (màn làm bài không cần, giữ
//   // nguyên icon play tĩnh như cũ). Tái dùng state.currentAudio/
//   // stopCurrentAudio() có sẵn, không tạo audio element riêng.
//   const audioBtnHtml = q.audio_url ? `
//     <div class="exam-audio-controls">
//       <button type="button" class="btn btn-outline exam-audio-btn" onclick="toggleReviewQuestionAudio('${q.examQuestionId}', '${q.audio_url}')">
//         <i class="ti ti-player-play" id="review-audio-icon-${q.examQuestionId}"></i> Nghe lại audio
//       </button>
//       <input type="range" class="exam-audio-progress" id="review-audio-progress-${q.examQuestionId}"
//         min="0" max="100" step="0.1" value="0"
//         oninput="seekReviewAudio('${q.examQuestionId}', this.value)" />
//       <div class="exam-audio-speed-group" id="review-audio-speed-${q.examQuestionId}">
//         <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 0.5, this)">0.5x</button>
//         <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 0.75, this)">0.75x</button>
//         <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 1, this)">1x</button>
//         <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${q.examQuestionId}', 1.5, this)">1.5x</button>
//       </div>
//     </div>
//   ` : '';
//
//   const normalizedType = (q.question_type || '').trim().toLowerCase();
//
//   // Câu ẨN: không lộ đúng/sai (không badge, không màu xanh/đỏ, không đáp án đúng,
//   // không feedback) — thẻ câu đúng và câu sai cho ra HTML giống hệt nhau.
//   // Câu HIỆN: giữ nguyên toàn bộ HTML cũ, chỉ thêm nút "Ẩn đáp án".
//   const revealed = isQuestionRevealed(q.examQuestionId);
//   const hasAnswer = q.selected_answer != null && q.selected_answer !== '';
//
//   if (!revealed) {
//     if (normalizedType === 'multiple_choice' && Array.isArray(q.choices)) {
//       const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
//       const pickedIdx = hasAnswer ? q.choices.indexOf(q.selected_answer) : -1;
//       const pickText = !hasAnswer
//         ? '(Chưa trả lời)'
//         : (pickedIdx >= 0
//           ? `${labels[pickedIdx] || (pickedIdx + 1)}. ${q.choices[pickedIdx]}`
//           : q.selected_answer);
//
//       const optionsHtml = q.choices.map((choiceValue, i) => {
//         const label = labels[i] || (i + 1);
//         const pickedCls = (i === pickedIdx) ? ' exam-review-choice-picked' : '';
//         return `
//           <div class="exam-choice-btn exam-review-choice${pickedCls}">
//             <span class="exam-choice-label">${label}</span>
//             <span class="exam-choice-content">${choiceValue}</span>
//           </div>
//         `;
//       }).join('');
//
//       answerHtml = `
//         <div class="exam-review-yourpick">Bạn chọn: ${pickText}</div>
//         <div class="exam-choices-grid">${optionsHtml}</div>
//       `;
//     } else {
//       // fill_blank và mọi loại khác: chỉ hiện câu trả lời của học viên, trung tính.
//       answerHtml = `
//         <div class="exam-review-yourpick">Bạn chọn: ${hasAnswer ? q.selected_answer : '(Chưa trả lời)'}</div>
//       `;
//     }
//   } else if (normalizedType === 'multiple_choice' && Array.isArray(q.choices)) {
//     const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
//     const optionsHtml = q.choices.map((choiceValue, i) => {
//       const label = labels[i] || (i + 1);
//       const isSelected = q.selected_answer === choiceValue;
//       const isCorrectChoice = q.correct_answer === choiceValue;
//
//       let cls = '';
//       let badge = '';
//       if (isSelected && isCorrectChoice) {
//         cls = 'exam-review-choice-correct';
//         badge = '<span class="exam-review-choice-badge">✓ Bạn đã chọn — Đúng</span>';
//       } else if (isSelected && !isCorrectChoice) {
//         cls = 'exam-review-choice-wrong';
//         badge = '<span class="exam-review-choice-badge">✗ Bạn đã chọn</span>';
//       } else if (!isSelected && isCorrectChoice) {
//         cls = 'exam-review-choice-correct-unselected';
//         badge = '<span class="exam-review-choice-badge">✓ Đáp án đúng</span>';
//       }
//
//       return `
//         <div class="exam-choice-btn exam-review-choice ${cls}">
//           <span class="exam-choice-label">${label}</span>
//           <span class="exam-choice-content">${choiceValue}</span>
//           ${badge}
//         </div>
//       `;
//     }).join('');
//
//     answerHtml = `<div class="exam-choices-grid">${optionsHtml}</div>`;
//   } else if (revealed && normalizedType === 'fill_blank') {
//     const yourAnswerText = (q.selected_answer != null && q.selected_answer !== '')
//       ? q.selected_answer
//       : '(Chưa trả lời)';
//
//     answerHtml = `
//       <div class="exam-review-fillblank">
//         <div class="${q.is_correct ? 'exam-review-answer-correct' : 'exam-review-answer-wrong'}">
//           Bạn đã trả lời: <strong>${yourAnswerText}</strong>
//         </div>
//         ${!q.is_correct ? `<div class="exam-review-answer-correct">Đáp án đúng: <strong>${q.correct_answer || ''}</strong></div>` : ''}
//       </div>
//     `;
//   }
//
//   const feedbackHtml = (revealed && q.explanation) ? `
//     <div class="exam-review-feedback">💡 Feedback: ${renderFeedbackMarkdown(q.explanation)}</div>
//   ` : '';
//
//   // Badge Đúng/Sai chỉ khi câu đang HIỆN.
//   const statusBadgeHtml = revealed ? `
//         <span class="exam-status-badge ${q.is_correct ? 'exam-status-passed' : 'exam-status-retry'}">
//           ${q.is_correct ? 'Đúng' : 'Sai'}
//         </span>` : '';
//
//   // Nút Hiện/Ẩn đáp án của riêng câu này (onToggleQuestionReveal ở dưới).
//   const revealLabel = revealed ? 'Ẩn đáp án' : 'Hiện đáp án';
//   const revealBtnHtml = `
//         <button type="button" class="exam-review-reveal-btn" onclick="onToggleQuestionReveal('${q.examQuestionId}')"
//           aria-label="${revealLabel}" title="${revealLabel}">
//           <i class="ti ${revealed ? 'ti-eye-off' : 'ti-eye'}"></i> ${revealLabel}
//         </button>`;
//
//   return `
//     <div class="exam-question-block exam-review-question-block" id="review-q-${q.examQuestionId}">
//       <div class="exam-question-number">
//         Câu ${q.globalNumber} <span class="exam-review-section-tag">${q.sectionTitle || ''}</span>${statusBadgeHtml}${revealBtnHtml}
//       </div>
//       <div class="exam-question-content">${q.question_text || ''}</div>
//       ${audioBtnHtml}
//       ${answerHtml}
//       ${feedbackHtml}
//     </div>
//   `;
// }

// [TẮT - Part B ẩn/hiện đáp án màn Kết quả học viên] Đã comment out; khôi phục = bỏ "// " ở đầu dòng.
// Khôi phục UI audio (icon play/pause, thanh tiến độ, nút tốc độ) cho audio đang gắn
// `id` sau khi DOM của nó bị thay. Audio vẫn phát tiếp (không bị dừng khi render lại);
// nếu phần tử không còn trong DOM (vd đang lọc bỏ câu đó) thì bỏ qua, không lỗi.
// function restoreReviewAudioUI(id) {
//   if (!id || !state.currentAudio || state.examState.playingReviewAudioId !== id) return;
//   if (!document.getElementById(`review-audio-icon-${id}`)) return;
//
//   setReviewAudioIcon(id, !state.currentAudio.paused);
//   updateReviewAudioProgress(id);
//
//   const rate = state.currentAudio.playbackRate;
//   const speedGroup = document.getElementById(`review-audio-speed-${id}`);
//   if (speedGroup && rate && rate !== 1) {
//     speedGroup.querySelectorAll('.exam-audio-speed-btn').forEach(b => {
//       b.classList.toggle('active', b.textContent.trim() === `${rate}x`);
//     });
//   }
// }
//
// Đảo ẩn/hiện 1 câu — CẬP NHẬT CỤC BỘ: chỉ thay khối #review-q-<id>, không render lại cả
// danh sách nên audio của câu/passage khác không bị ảnh hưởng. Không gọi Supabase.
// function onToggleQuestionReveal(examQuestionId) {
//   const view = state.examState.resultView;
//   const q = view.questionsReview.find(x => x.examQuestionId === examQuestionId);
//   if (!q) return;
//
//   toggleQuestionReveal(examQuestionId);
//
//   // Đang lọc "Câu sai" (mọi câu đều hiện) mà câu này vừa về ẩn -> bỏ lọc, vẽ lại cả danh sách.
//   if (view.filter === 'wrong' && !isQuestionRevealed(examQuestionId)) {
//     setResultFilter('all');
//     rerenderResultList();
//   } else {
//     const el = document.getElementById(`review-q-${examQuestionId}`);
//     if (el) {
//       el.outerHTML = renderResultQuestionDetail(q);
//       restoreReviewAudioUI(examQuestionId);
//     }
//     refreshResultGrid();
//   }
//
//   // Đồng bộ radio tổng + bộ lọc (viết ở Bước 6) — chỉ gọi khi đã có.
//   if (typeof syncRevealControls === 'function') syncRevealControls();
// }
//
// Vẽ lại TOÀN BỘ danh sách câu theo getVisibleQuestionIds() (dùng khi đổi radio tổng/bộ lọc).
// Giữ vị trí cuộn; audio đang phát vẫn phát tiếp và UI của nó được khôi phục nếu còn trong DOM.
// function rerenderResultList() {
//   const container = document.getElementById('exam-review-questions-list');
//   if (!container) return;
//
//   const scrollY = window.scrollY;
//   const view = state.examState.resultView;
//   const visibleIds = new Set(getVisibleQuestionIds());
//   const visible = view.questionsReview.filter(q => visibleIds.has(q.examQuestionId));
//
//   container.innerHTML = visible.length > 0
//     ? renderResultQuestionsListInner(visible)
//     : `<div class="empty-state">${view.filter === 'wrong' ? 'Không có câu sai.' : 'Không có câu nào khớp bộ lọc.'}</div>`;
//
//   restoreReviewAudioUI(state.examState.playingReviewAudioId);
//   refreshResultGrid();
//   window.scrollTo(0, scrollY);
// }
//
// ------------------------------------------------------------
// Thanh điều khiển màn Kết quả: "Đáp án: Ẩn | Hiện" (cả bài) + bộ lọc "Tất cả | Câu sai".
// Đặt trong .exam-result-main, ngay trên tiêu đề "Chi tiết bài làm". Bộ lọc chỉ mở khi
// mọi câu đang hiện. Trạng thái các nút do syncRevealControls() cập nhật từ state.
// (Không dùng class .practice-tab-btn vì exam.js toggle class đó ở chỗ khác.)
// ------------------------------------------------------------
// function renderResultControls(questionsReview) {
//   if (!questionsReview || questionsReview.length === 0) return '';
//
//   return `
//     <div class="exam-result-controls" id="exam-result-controls">
//       <div class="exam-result-controls-group">
//         <span class="exam-result-controls-label" id="exam-reveal-all-label">Đáp án:</span>
//         <div class="exam-result-seg" role="radiogroup" aria-labelledby="exam-reveal-all-label">
//           <button type="button" role="radio" class="exam-result-seg-btn active" id="exam-reveal-all-hide" aria-checked="true"
//             onclick="onRevealAllChange(false)">Ẩn</button>
//           <button type="button" role="radio" class="exam-result-seg-btn" id="exam-reveal-all-show" aria-checked="false"
//             onclick="onRevealAllChange(true)">Hiện</button>
//         </div>
//       </div>
//       <div class="exam-result-controls-group">
//         <span class="exam-result-controls-label" id="exam-result-filter-label">Lọc:</span>
//         <div class="exam-result-seg is-locked" id="exam-result-filter" role="radiogroup" aria-labelledby="exam-result-filter-label">
//           <button type="button" role="radio" class="exam-result-seg-btn active" id="exam-filter-all" aria-checked="true"
//             onclick="onResultFilterChange('all')">Tất cả</button>
//           <button type="button" role="radio" class="exam-result-seg-btn" id="exam-filter-wrong" aria-checked="false"
//             onclick="onResultFilterChange('wrong')">Câu sai</button>
//         </div>
//       </div>
//       <div class="exam-result-filter-note" id="exam-result-filter-note">Bộ lọc câu sai mở khi đáp án đang hiện</div>
//     </div>
//   `;
// }
//
// Cập nhật radio/bộ lọc/disabled/chú thích từ state. Gọi sau mọi thay đổi.
// function syncRevealControls() {
//   const box = document.getElementById('exam-result-controls');
//   if (!box) return;
//
//   const view = state.examState.resultView;
//   const allRevealed = areAllQuestionsRevealed();
//
//   // Đang lọc "Câu sai" mà không còn mọi câu hiện (ẩn tổng hoặc ẩn 1 câu) -> về "Tất cả".
//   if (view.filter === 'wrong' && !allRevealed) {
//     setResultFilter('all');
//     rerenderResultList();
//   }
//
//   const hasWrong = view.questionsReview.some(q => !q.is_correct);
//   const setSeg = (id, checked, disabled, title) => {
//     const el = document.getElementById(id);
//     if (!el) return;
//     el.classList.toggle('active', checked);
//     el.setAttribute('aria-checked', checked ? 'true' : 'false');
//     el.disabled = !!disabled;
//     if (title) el.title = title; else el.removeAttribute('title');
//   };
//
//   setSeg('exam-reveal-all-hide', !allRevealed, false);
//   setSeg('exam-reveal-all-show', allRevealed, false);
//
//   const filterLocked = !allRevealed;
//   setSeg('exam-filter-all', view.filter === 'all', filterLocked);
//   setSeg('exam-filter-wrong', view.filter === 'wrong', filterLocked || !hasWrong,
//     (allRevealed && !hasWrong) ? 'Không có câu sai' : '');
//
//   const filterGroup = document.getElementById('exam-result-filter');
//   if (filterGroup) filterGroup.classList.toggle('is-locked', filterLocked);
//   const note = document.getElementById('exam-result-filter-note');
//   if (note) note.style.display = filterLocked ? 'block' : 'none';
// }
//
// Chọn "Ẩn"/"Hiện" cho cả bài: đổi state, vẽ lại danh sách + lưới, đồng bộ điều khiển.
// function onRevealAllChange(flag) {
//   setAllRevealed(flag); // flag=false cũng đặt filter về 'all'
//   rerenderResultList();
//   syncRevealControls();
// }
//
// Chọn bộ lọc "Tất cả" / "Câu sai" (chỉ có tác dụng khi mọi câu đang hiện).
// function onResultFilterChange(filter) {
//   if (!areAllQuestionsRevealed()) return;
//   setResultFilter(filter);
//   rerenderResultList();
//   syncRevealControls();
// }
//
// Nội dung bên trong #exam-review-questions-list: gộp instruction/passage liền kề như cũ.
function renderResultQuestionsListInner(questionsReview) {
  // Gộp theo subsectionId liền kề — chỉ render 1 khối "Dạng bài" (tiêu đề
  // section + instruction_text, vd 問題1：...) ngay trước nhóm câu đầu tiên
  // của subsection đó, TRƯỚC passage box (đúng thứ tự màn làm bài). Gộp theo
  // passage_id liền kề — 1 passage box (kèm 1 nút audio chung) trước nhóm câu đầu
  // tiên của passage đó. Dùng "liền kề" vì flatQuestions đã xếp theo thứ tự đề.
  let lastSubsectionId = null;
  let lastPassageId = null;
  return questionsReview.map(q => {
    let block = '';
    if (q.subsectionId && q.subsectionId !== lastSubsectionId) {
      block += renderResultInstructionBox(q);
    }
    lastSubsectionId = q.subsectionId || null;

    if (q.passage_id && q.passage_id !== lastPassageId) {
      block += renderResultPassageBox(q.passage_id, q.sectionId);
    }
    lastPassageId = q.passage_id || null;

    block += renderResultQuestionDetail(q);
    return block;
  }).join('');
}

function renderResultQuestionsReview(questionsReview) {
  if (!questionsReview || questionsReview.length === 0) return '';

  return `
    <div class="exam-review-section-title">Chi tiết bài làm</div>
    <div class="exam-review-questions-list" id="exam-review-questions-list">
      ${renderResultQuestionsListInner(questionsReview)}
    </div>
  `;
}

// ------------------------------------------------------------
// Khối "Dạng bài" ở màn Đáp án — tiêu đề section + instruction_text của
// subsection (vd "問題1：（　　）の中に正しいものを選びながら読みなさい。"),
// tái dùng đúng class exam-instruction-box/-label/-text đã dùng ở màn làm
// bài (renderExamTaking) để đồng bộ giao diện, không tạo style mới.
// ------------------------------------------------------------
function renderResultInstructionBox(q) {
  if (!q.instruction_text && !q.sectionTitle) return '';

  // Audio dùng chung cho cả dạng bài (q.subsectionAudioUrl) — dùng
  // toggleReviewQuestionAudio()/seekReviewAudio()/setReviewAudioSpeed() y
  // hệt audio từng câu/passage ở màn này (có play-pause + progress bar +
  // tốc độ), không dùng playExamAudio() 1 chiều như màn làm bài, vì màn
  // Đáp án vốn đã dùng bộ điều khiển "nghe lại" này cho mọi audio khác.
  // id riêng `subsection-${q.subsectionId}` để không trùng id toggle của
  // audio từng câu (examQuestionId) hay của passage (`passage-${id}`).
  const toggleId = `subsection-${q.subsectionId}`;
  const audioHtml = q.subsectionAudioUrl ? `
    <div class="exam-audio-controls">
      <button type="button" class="btn btn-outline exam-audio-btn" onclick="toggleReviewQuestionAudio('${toggleId}', '${q.subsectionAudioUrl}')">
        <i class="ti ti-player-play" id="review-audio-icon-${toggleId}"></i> Nghe audio
      </button>
      <input type="range" class="exam-audio-progress" id="review-audio-progress-${toggleId}"
        min="0" max="100" step="0.1" value="0"
        oninput="seekReviewAudio('${toggleId}', this.value)" />
      <div class="exam-audio-speed-group" id="review-audio-speed-${toggleId}">
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 0.5, this)">0.5x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 0.75, this)">0.75x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 1, this)">1x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 1.5, this)">1.5x</button>
      </div>
    </div>
  ` : '';

  return `
    <div class="exam-instruction-box exam-review-instruction-box">
      <div class="exam-instruction-label">${q.sectionTitle || ''}</div>
      <div class="exam-instruction-text">${q.instruction_text || ''}</div>
      ${audioHtml}
    </div>
  `;
}

// ------------------------------------------------------------
// Passage box dùng chung cho 1 nhóm câu ở màn Đáp án — lấy dữ liệu từ
// state.examState.passagesMap (đã được load sẵn ở cả 2 luồng gọi tới
// renderResultQuestionsReview: submitExamAttempt và viewExamAttemptResult).
// Nút audio dùng chung toggleReviewQuestionAudio()/setReviewAudioIcon(),
// prefix id bằng "passage-" để không đụng examQuestionId của câu hỏi.
// ------------------------------------------------------------
function renderResultPassageBox(passageId, sectionId) {
  const passage = state.examState.passagesMap[passageId];
  if (!passage) return '';

  const toggleId = `passage-${passageId}`;

  // Ẩn tiêu đề passage ở skill Đọc hiểu (reading) — đồng bộ đúng quy tắc
  // đã áp dụng ở màn làm bài (renderExamTaking), tra skill qua sectionsById
  // (đã có sẵn skills.code nhờ join thêm ở loadExamStructure()).
  const section = state.examState.sectionsById[sectionId];
  // isReadingSection: tên biến giữ nguyên từ lúc chỉ áp dụng cho Đọc hiểu,
  // nay đã mở rộng ẩn title cho cả Ngữ pháp (grammar).
  const isReadingSection = section?.skills?.code === 'reading' || section?.skills?.code === 'grammar';
  const showPassageTitle = passage.title && !isReadingSection;

  return `
    <div class="exam-passage-box exam-review-passage-box">
      ${showPassageTitle ? `<div class="exam-passage-title">${passage.title}</div>` : ''}
      ${passage.audio_url ? `
        <div class="exam-audio-controls">
          <button type="button" class="btn btn-outline exam-audio-btn" onclick="toggleReviewQuestionAudio('${toggleId}', '${passage.audio_url}')">
            <i class="ti ti-player-play" id="review-audio-icon-${toggleId}"></i> Nghe lại đoạn hội thoại
          </button>
          <input type="range" class="exam-audio-progress" id="review-audio-progress-${toggleId}"
            min="0" max="100" step="0.1" value="0"
            oninput="seekReviewAudio('${toggleId}', this.value)" />
          <div class="exam-audio-speed-group" id="review-audio-speed-${toggleId}">
            <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 0.5, this)">0.5x</button>
            <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 0.75, this)">0.75x</button>
            <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 1, this)">1x</button>
            <button type="button" class="exam-audio-speed-btn" onclick="setReviewAudioSpeed('${toggleId}', 1.5, this)">1.5x</button>
          </div>
        </div>
      ` : ''}
      ${passage.content ? `<div class="exam-passage-content">${passage.content}</div>` : ''}
    </div>
  `;
}

// ------------------------------------------------------------
// Render màn kết quả — điểm tổng + (nếu có questionsReview) chi tiết từng
// câu kèm lưới đúng/sai. Dùng chung cho "Xem lại" (viewExamAttemptResult)
// và ngay sau khi nộp bài (submitExamAttempt).
// `attempt` cần có: total_score, total_possible, section_scores, status,
// và nested `exams` { title, pass_threshold_pct } (từ join hoặc tự gán tay).
//
// needs_retry hiển thị/xử lý giống hệt submitted ở tier này — dùng chung
// 1 khối hiển thị, chỉ khác nhãn trạng thái (statusLabelMap y hệt renderExamCard).
// ------------------------------------------------------------
function renderExamResultScreen(attempt, questionsReview) {
  // [TẮT Part B] // Mỗi lần render màn kết quả (nộp xong hoặc "Xem lại") đều reset: ẩn hết đáp án.
  // initResultRevealState(questionsReview);

  switchMainSection('exam-result');

  const zone = document.getElementById('exam-result-zone');
  if (!zone) {
    console.error('Không tìm thấy #exam-result-zone trong HTML.');
    return;
  }

  const exam = attempt.exams || {};

  // Nếu đã có total_possible (tức là bài đã chấm xong) nhưng total_score vì
  // lý do gì đó là null (dữ liệu cũ/lỗi), coi như 0 điểm — KHÔNG để lộ chữ
  // "null" ra UI. Chỉ hiện dấu "—" khi bài thực sự chưa được chấm (cả 2 đều null).
  const hasScoreData = attempt.total_possible != null;
  const safeTotalScore = attempt.total_score ?? 0;
  const scoreText = hasScoreData
    ? `${safeTotalScore}/${attempt.total_possible}`
    : '—';

  const scorePct = hasScoreData && attempt.total_possible > 0
    ? Math.round((safeTotalScore / attempt.total_possible) * 100)
    : null;

  // Đạt/Chưa đạt — CHỈ so sánh scorePct với exam.pass_threshold_pct để hiển thị,
  // không đụng đến cột `status` trong DB (việc set status='passed'/'needs_retry'
  // thật sự thuộc logic retry, chưa làm ở tier này — xem comment ở submitExamAttempt()).
  const hasPassThreshold = scorePct != null && exam.pass_threshold_pct != null;
  const isPassed = hasPassThreshold && scorePct >= exam.pass_threshold_pct;

  const statusLabelMap = {
    submitted: 'Đã nộp bài',
    passed: 'Đạt',
    needs_retry: 'Cần làm lại',
    in_progress: 'Đang làm dở'
  };
  const statusClassMap = {
    submitted: 'exam-status-submitted',
    passed: 'exam-status-passed',
    needs_retry: 'exam-status-retry',
    in_progress: 'exam-status-progress'
  };
  const statusLabel = statusLabelMap[attempt.status] || attempt.status;
  const statusClass = statusClassMap[attempt.status] || 'exam-status-submitted';

  // "Dạng bài" — tái dùng đúng logic label ở renderExamCard() (danh sách
  // đề): 'full' -> Đề tổng hợp, còn lại -> Đề theo kỹ năng + tên skill (lấy
  // từ examSkillMap đã tra ở nơi gọi hàm này, map qua SKILL_CODE_LABELS).
  let examTypeLabel = null;
  if (exam.exam_type) {
    const skillCode = state.examState.examSkillMap[attempt.exam_id];
    const skillLabel = skillCode ? (SKILL_CODE_LABELS[skillCode] || SKILL_CODE_LABELS[skillCode.toLowerCase()] || skillCode) : null;
    examTypeLabel = exam.exam_type === 'full'
      ? 'Đề tổng hợp'
      : `Đề theo kỹ năng${skillLabel ? ' — ' + skillLabel : ''}`;
  }

  let sidebarHtml = `
    <div class="exam-result-box">
      <div class="exam-result-status-row">
        <span class="exam-status-badge ${statusClass}">${statusLabel}</span>
        <span class="exam-result-attempt-number">Lần thi thứ ${attempt.attempt_number || 1}</span>
      </div>
      ${examTypeLabel ? `<div class="exam-result-type">${examTypeLabel}</div>` : ''}

      <div class="exam-result-score-big">
        ${scoreText}
        ${scorePct != null ? `<span class="exam-result-score-pct">(${scorePct}%)</span>` : ''}
      </div>

      ${hasPassThreshold ? `
        <div class="exam-result-status-row">
          <span class="exam-status-badge ${isPassed ? 'exam-status-passed' : 'exam-status-retry'}">
            ${isPassed ? 'Đạt' : 'Chưa đạt'}
          </span>
        </div>
        <div class="exam-result-threshold">Điểm đạt yêu cầu: ${exam.pass_threshold_pct}%</div>
      ` : exam.pass_threshold_pct != null ? `
        <div class="exam-result-threshold">Điểm đạt yêu cầu: ${exam.pass_threshold_pct}%</div>
      ` : ''}
  `;

  // section_scores format: { "<skill_code>": { score, total } } — hiện dạng
  // "score/total" dễ đọc thay vì dump JSON thô.
  if (attempt.section_scores && typeof attempt.section_scores === 'object') {
    const entries = Object.entries(attempt.section_scores);
    if (entries.length > 0) {
      sidebarHtml += `<div class="exam-result-sections"><div class="exam-result-sections-title">Điểm theo phần</div>`;
      entries.forEach(([key, value]) => {
        const displayKey = (key === 'null' || key === 'undefined' || !key)
          ? 'Khác'
          : (SKILL_CODE_LABELS[key] || SKILL_CODE_LABELS[key.toLowerCase()] || key);
        let displayValue = '—';
        if (value && typeof value === 'object') {
          const score = value.score ?? 0;
          const total = value.total ?? 0;
          displayValue = `${score}/${total}`;
        } else if (value != null) {
          displayValue = String(value);
        }
        sidebarHtml += `
          <div class="exam-result-section-row">
            <span>${displayKey}</span>
            <span>${displayValue}</span>
          </div>
        `;
      });
      sidebarHtml += `</div>`;
    }
  }

  // Không hiện next_retry_date/retry_note ngay ở màn kết quả nữa — dữ liệu
  // vẫn được tính và lưu bình thường trong exam_attempts, chỉ là chưa lộ
  // ra cho học viên tại đây. Học viên sẽ biết ngày làm lại qua tab "Đề cần
  // làm lại" trong Review (đã lọc theo next_retry_date <= hôm nay, tức
  // chỉ hiện khi TỚI HẠN, không lộ ngày trước hạn). Tier sau sẽ có thêm cơ
  // chế admin tự chỉ định/khoá thời điểm công bố cụ thể, lúc đó có thể cần
  // sửa lại đoạn này/tab Review cho khớp cơ chế mới.

  sidebarHtml += `
      <div class="exam-result-meta">
        ${attempt.submitted_at ? `Nộp lúc: ${new Date(attempt.submitted_at).toLocaleString('vi-VN')}` : ''}
      </div>

      <button class="btn btn-outline" style="margin-top:16px;" onclick="openPracticeTest()">
        <i class="ti ti-arrow-left"></i> Quay lại danh sách đề
      </button>
    </div>
  `;

  // Lưới đúng/sai cũng nằm trong sidebar sticky bên trái, ngay dưới score box.
  if (questionsReview && questionsReview.length > 0) {
    sidebarHtml += `
      <div class="exam-review-navnum-title">Câu hỏi</div>
      ${renderResultQuestionsGrid(questionsReview)}
    `;
  }

  const mainHtml = renderResultQuestionsReview(questionsReview);
  // [TẮT Part B] const mainHtml = renderResultControls(questionsReview) + renderResultQuestionsReview(questionsReview);

  const html = `
    <div class="review-page-header">
      <h2>📊 Kết quả bài làm</h2>
      <p>${exam.title || ''}</p>
    </div>

    <div class="exam-result-layout">
      <div class="exam-result-sidebar">${sidebarHtml}</div>
      <div class="exam-result-main">${mainHtml}</div>
    </div>
  `;

  zone.innerHTML = html;
  // syncRevealControls();
}


// ============================================================
//  PHÓNG TO ẢNH ĐỀ THI (đoạn văn Đọc hiểu + ảnh trong câu hỏi)
//  Tự gắn nút "🔍 Phóng to" cho mọi ảnh khớp selector bên dưới, kể cả ảnh
//  được render động (renderExamTaking / renderResultPassageBox gán lại
//  innerHTML nhiều lần) — dùng MutationObserver nên không cần sửa các hàm
//  render. Không dùng localStorage/sessionStorage.
// ============================================================
const EXAM_ZOOM_SELECTOR = '.exam-passage-content img, .exam-question-content img';

function closeImageLightbox() {
  const el = document.getElementById('img-lightbox');
  if (el) el.remove();
  document.body.style.overflow = '';
}

function openImageLightbox(src, alt) {
  closeImageLightbox();

  const overlay = document.createElement('div');
  overlay.id = 'img-lightbox';
  overlay.className = 'img-lightbox';
  overlay.innerHTML = `
    <button type="button" class="img-lightbox-close" aria-label="Đóng">✕</button>
    <div class="img-lightbox-scroll"><img alt=""></div>
  `;

  const img = overlay.querySelector('img');
  img.src = src;               // gán qua thuộc tính, không nội suy vào HTML
  img.alt = alt || '';
  img.addEventListener('click', (e) => {
    e.stopPropagation();
    img.classList.toggle('zoomed'); // vừa màn hình <-> kích thước gốc
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay || e.target.closest('.img-lightbox-close')) closeImageLightbox();
  });

  document.body.appendChild(overlay);
  document.body.style.overflow = 'hidden';
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeImageLightbox();
});

function enhanceZoomableImages() {
  document.querySelectorAll(EXAM_ZOOM_SELECTOR).forEach(img => {
    if (img.dataset.zoomReady) return;
    img.dataset.zoomReady = '1';

    const wrap = document.createElement('div');
    wrap.className = 'zoomable-img-wrap';
    img.parentNode.insertBefore(wrap, img);
    wrap.appendChild(img);

    const open = () => openImageLightbox(img.currentSrc || img.src, img.alt);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'zoom-img-btn';
    btn.textContent = '🔍 Phóng to';
    btn.addEventListener('click', (e) => { e.stopPropagation(); open(); });
    wrap.appendChild(btn);

    img.addEventListener('click', open); // bấm thẳng vào ảnh cũng mở
  });
}

(function initExamImageZoom() {
  const start = () => {
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        enhanceZoomableImages();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    enhanceZoomableImages();
  };
  // exam.js có thể được nạp trước hoặc sau khi DOM sẵn sàng
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
