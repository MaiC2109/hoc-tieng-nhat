'use strict';

// ============================================================
//  ADMIN — KẾT QUẢ THI (bảng exam_attempts)
//  Nạp sau admin.js, questions.js, exams.js (dùng chung supabaseClient,
//  ADMIN_CONFIG, sbAuthedHeaders, escHtml, formatDateVN, currentAdmin —
//  KHÔNG tạo Supabase client mới).
//
//  Gồm: danh sách attempts (tên học viên, tên đề + badge cấp độ,
//  attempt_number, status, điểm, ngày nộp) với filter cấp độ của đề /
//  đề thi / học viên / kỹ năng / trạng thái / ngày, và màn chi tiết từng
//  câu trả lời của 1 attempt (attempt_answers -> question_bank).
//  Lọc cấp độ làm ở client theo exams.jlpt_level (embed trong exam_attempts).
// ============================================================

let resultsFragmentLoaded = false;
const resultAdminState = {
  rows: [],           // toàn bộ attempts đã load cho bộ filter server-side hiện tại (exam/student/status/ngày)
  examOptions: [],     // [{id, title, exam_type, jlpt_level}]
  studentOptions: [],  // [{id, full_name}]
  examTypeByExamId: {}, // { exam_id: 'full' | 'skill' }
  skillIdByExam: {},    // { exam_id: skill_id } — chỉ có với đề loại 'skill'
  filters: {
    level: '',          // '' | N5..N1 — cấp độ của đề thi (lọc client-side)
    skill: '',          // '' | 'full' | skill_id (string)
    sortField: 'submitted_at', // 'submitted_at' | 'score'
    sortDirection: 'desc'
  }
};

// admin/results.html chỉ là fragment — fetch và inject 1 lần duy nhất vào
// #results-fragment-mount (đặt sẵn trong index.html, bên trong
// <section data-section="results">). Cùng pattern với admin/exams.html.
async function ensureResultsFragmentLoaded() {
  if (resultsFragmentLoaded) return;
  const mount = document.getElementById('results-fragment-mount');
  if (!mount) {
    console.error('Không tìm thấy #results-fragment-mount trong index.html');
    return;
  }

  try {
    const res = await fetch('/admin/results.html');
    if (!res.ok) throw new Error(`Không tải được admin/results.html (HTTP ${res.status})`);
    mount.innerHTML = await res.text();
    resultsFragmentLoaded = true;
    initResultFilterControls();
  } catch (err) {
    console.error('Lỗi nạp giao diện kết quả thi:', err);
    mount.innerHTML = '<div class="empty-state">Không tải được giao diện kết quả thi. Thử tải lại trang.</div>';
  }
}

// Gọi từ switchAdminSection() trong admin.js khi vào section 'results'.
async function loadResultsSection() {
  await ensureResultsFragmentLoaded();
  if (!resultsFragmentLoaded) return;
  showResultListView();
  await populateResultFilterDropdowns();
  await loadResultAdminList();
}

// ── Đổ dữ liệu 2 dropdown filter: Đề thi + Học viên ─────────────────────
// Dựng lại options #filter-result-exam: chỉ gồm đề thuộc cấp độ đang chọn
// (không chọn cấp độ -> tất cả đề). Luôn đặt đề về "Tất cả đề thi".
function renderResultExamOptions() {
  const examSelect = document.getElementById('filter-result-exam');
  if (!examSelect) return;
  const level = document.getElementById('filter-result-level')?.value || '';
  const exams = level
    ? resultAdminState.examOptions.filter(e => e.jlpt_level === level)
    : resultAdminState.examOptions;
  examSelect.innerHTML = '<option value="">Tất cả đề thi</option>' +
    exams.map(e => `<option value="${e.id}">${escHtml(e.title)}</option>`).join('');
  examSelect.value = '';
}

async function populateResultFilterDropdowns() {
  const examSelect = document.getElementById('filter-result-exam');
  const studentSelect = document.getElementById('filter-result-student');
  const skillSelect = document.getElementById('filter-result-skill');
  if (!examSelect || !studentSelect) return;

  try {
    const [examsRes, profilesRes, sectionsRes, skills] = await Promise.all([
      supabaseClient.from('exams').select('id, title, exam_type, jlpt_level').order('title', { ascending: true }),
      supabaseClient.from(ADMIN_CONFIG.profilesTable).select('id, full_name').order('full_name', { ascending: true }),
      supabaseClient.from('exam_sections').select('exam_id, skill_id'),
      fetchSkillsList()
    ]);

    if (examsRes.error) throw examsRes.error;
    if (profilesRes.error) throw profilesRes.error;
    if (sectionsRes.error) throw sectionsRes.error;

    resultAdminState.examOptions = examsRes.data || [];
    resultAdminState.studentOptions = profilesRes.data || [];

    const examTypeByExamId = {};
    (resultAdminState.examOptions).forEach(e => { examTypeByExamId[e.id] = e.exam_type; });
    resultAdminState.examTypeByExamId = examTypeByExamId;

    // Đề loại "skill" chỉ có đúng 1 section -> skill_id của section đó
    // chính là "skill của cả đề" (cùng cơ chế đã làm ở "Danh sách đề thi").
    const skillIdByExam = {};
    (sectionsRes.data || []).forEach(s => {
      if (s.skill_id != null) skillIdByExam[s.exam_id] = s.skill_id;
    });
    resultAdminState.skillIdByExam = skillIdByExam;

    fillLevelSelect(document.getElementById('filter-result-level'), { includeAll: true });
    renderResultExamOptions();

    studentSelect.innerHTML = '<option value="">Tất cả học viên</option>' +
      resultAdminState.studentOptions.map(s => `<option value="${s.id}">${escHtml(s.full_name || '(chưa có tên)')}</option>`).join('');

    if (skillSelect) {
      skillSelect.innerHTML = '<option value="">Tất cả kỹ năng</option>' +
        skills.map(sk => `<option value="${sk.id}">${escHtml(sk.name)}</option>`).join('') +
        '<option value="full">Full — tổng hợp</option>';
    }
  } catch (err) {
    console.error('Lỗi tải danh sách đề thi/học viên cho filter:', err);
  }
}

// ── Danh sách exam_attempts (áp filter hiện tại nếu có) ─────────────────
async function loadResultAdminList() {
  const tbody = document.getElementById('result-table-body');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">Đang tải dữ liệu...</div></td></tr>';

  const examId = document.getElementById('filter-result-exam')?.value || '';
  const studentId = document.getElementById('filter-result-student')?.value || '';
  const status = document.getElementById('filter-result-status')?.value || '';
  const dateFrom = document.getElementById('filter-result-date-from')?.value || '';
  const dateTo = document.getElementById('filter-result-date-to')?.value || '';
  resultAdminState.filters.skill = document.getElementById('filter-result-skill')?.value || '';
  resultAdminState.filters.level = document.getElementById('filter-result-level')?.value || '';

  try {
    const headers = await sbAuthedHeaders();

    // exam_attempts.exam_id -> exams(id) có FK nên dùng embed PostgREST lấy
    // luôn tên đề trong 1 lần gọi. exam_attempts.user_id lại trỏ tới
    // auth.users(id) (không phải profiles(id)) nên KHÔNG embed được — phải
    // map tên học viên riêng ở phía client từ resultAdminState.studentOptions
    // (đã tải sẵn ở populateResultFilterDropdowns, không gọi lại profiles).
    // Không order ở query nữa — sort giờ làm hoàn toàn phía client (xem
    // applyResultSort()) để hỗ trợ sort theo Điểm lẫn đảo chiều linh hoạt.
    let url = `${ADMIN_CONFIG.supabaseUrl}/rest/v1/exam_attempts` +
      `?select=id,exam_id,user_id,attempt_number,status,total_score,total_possible,submitted_at,next_retry_date,exams(title,jlpt_level)`;

    if (examId) url += `&exam_id=eq.${examId}`;
    if (studentId) url += `&user_id=eq.${studentId}`;
    if (status) url += `&status=eq.${status}`;
    // Input type="date" trả về 'YYYY-MM-DD' -> ghép giờ đầu/cuối ngày để
    // lọc trọn vẹn cả ngày đã chọn trên cột submitted_at (timestamptz).
    if (dateFrom) url += `&submitted_at=gte.${dateFrom}T00:00:00`;
    if (dateTo) url += `&submitted_at=lte.${dateTo}T23:59:59`;

    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`Lỗi tải danh sách kết quả thi (HTTP ${res.status})`);

    let rows = await res.json();

    // Filter theo cấp độ của đề — client-side (embed exams(jlpt_level)).
    // Attempt của đề đã bị xóa không có cấp độ nên bị loại khi đang lọc.
    const levelFilter = resultAdminState.filters.level;
    if (levelFilter) {
      rows = rows.filter(r => r.exams?.jlpt_level === levelFilter);
    }

    // Filter theo Kỹ năng — làm phía client vì cần join qua exam_sections
    // (skillIdByExam đã tính sẵn ở populateResultFilterDropdowns()).
    const skillFilter = resultAdminState.filters.skill;
    if (skillFilter === 'full') {
      rows = rows.filter(r => resultAdminState.examTypeByExamId[r.exam_id] === 'full');
    } else if (skillFilter) {
      rows = rows.filter(r =>
        resultAdminState.examTypeByExamId[r.exam_id] === 'skill' &&
        String(resultAdminState.skillIdByExam[r.exam_id]) === skillFilter
      );
    }

    applyResultSort(rows);

    resultAdminState.rows = rows;
    renderResultAdminTable(rows);
  } catch (err) {
    console.error('Lỗi tải danh sách kết quả thi:', err);
    tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">Có lỗi khi tải dữ liệu. Thử tải lại trang.</div></td></tr>';
  }
}

// Sort tại chỗ (mutate rows) theo resultAdminState.filters.sortField/sortDirection.
// 'score' so theo % (total_score/total_possible) để công bằng giữa các đề có
// thang điểm khác nhau — không so trực tiếp total_score thô.
function applyResultSort(rows) {
  const { sortField, sortDirection } = resultAdminState.filters;
  const dir = sortDirection === 'asc' ? 1 : -1;

  rows.sort((a, b) => {
    let valA, valB;
    if (sortField === 'score') {
      valA = (a.total_score != null && a.total_possible) ? a.total_score / a.total_possible : -1;
      valB = (b.total_score != null && b.total_possible) ? b.total_score / b.total_possible : -1;
    } else {
      // submitted_at — attempt chưa nộp (null) luôn coi là giá trị nhỏ nhất.
      valA = a.submitted_at || '';
      valB = b.submitted_at || '';
    }
    if (valA === valB) return 0;
    return (valA > valB ? 1 : -1) * dir;
  });
}

function toggleResultSortDirection() {
  resultAdminState.filters.sortDirection = resultAdminState.filters.sortDirection === 'asc' ? 'desc' : 'asc';

  const icon = document.getElementById('result-sort-direction-icon');
  if (icon) {
    icon.className = resultAdminState.filters.sortDirection === 'asc'
      ? 'ti ti-sort-ascending'
      : 'ti ti-sort-descending';
  }

  applyResultSort(resultAdminState.rows);
  renderResultAdminTable(resultAdminState.rows);
}

// Badge trạng thái — dùng đúng class exam-status-* đã có sẵn trong style.css
// (được tạo ra cho màn học viên, style.css đã được /admin/index.html include
// nên tái dùng thẳng, không tạo class CSS mới). Giữ y hệt nhãn/màu đã dùng ở
// renderExamResultScreen()/renderExamCard() trong exam.js để nhất quán.
const RESULT_STATUS_LABEL_MAP = {
  in_progress: 'Đang làm dở',
  submitted: 'Đã nộp bài',
  passed: 'Đạt',
  needs_retry: 'Cần làm lại'
};
const RESULT_STATUS_CLASS_MAP = {
  in_progress: 'exam-status-progress',
  submitted: 'exam-status-submitted',
  passed: 'exam-status-passed',
  needs_retry: 'exam-status-retry'
};

function renderResultAdminTable(rows) {
  const tbody = document.getElementById('result-table-body');
  if (!tbody) return;

  if (!rows || rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">Chưa có bài làm nào khớp bộ lọc.</div></td></tr>';
    return;
  }

  // Map user_id -> full_name từ dropdown Học viên đã tải sẵn — không query
  // lại profiles cho từng dòng.
  const studentNameById = {};
  resultAdminState.studentOptions.forEach(s => {
    studentNameById[s.id] = s.full_name || '(chưa có tên)';
  });

  tbody.innerHTML = rows.map(r => {
    const studentName = studentNameById[r.user_id] || '(không rõ)';
    const examTitle = r.exams?.title || '(đề đã bị xóa)';
    const label = RESULT_STATUS_LABEL_MAP[r.status] || r.status;
    const cls = RESULT_STATUS_CLASS_MAP[r.status] || 'exam-status-submitted';
    const scoreText = (r.total_score != null && r.total_possible != null)
      ? `${r.total_score}/${r.total_possible}`
      : '—';
    const submittedText = r.submitted_at ? formatDateVN(r.submitted_at) : '—';
    const retryText = r.next_retry_date ? formatDateVN(r.next_retry_date) : '—';

    return `
      <tr class="student-row" onclick="openResultDetail('${r.id}')">
        <td>${escHtml(studentName)}</td>
        <td>${escHtml(examTitle)} ${levelBadgeHtml(r.exams?.jlpt_level)}</td>
        <td style="text-align:center;">${escHtml(r.attempt_number)}</td>
        <td><span class="exam-status-badge ${cls}">${escHtml(label)}</span></td>
        <td style="text-align:center;">${escHtml(scoreText)}</td>
        <td>${escHtml(submittedText)}</td>
        <td>${escHtml(retryText)}</td>
      </tr>
    `;
  }).join('');
}

function initResultFilterControls() {
  const levelSelect = document.getElementById('filter-result-level');
  const examSelect = document.getElementById('filter-result-exam');
  const studentSelect = document.getElementById('filter-result-student');
  const skillSelect = document.getElementById('filter-result-skill');
  const statusSelect = document.getElementById('filter-result-status');
  const dateFromInput = document.getElementById('filter-result-date-from');
  const dateToInput = document.getElementById('filter-result-date-to');
  const sortFieldSelect = document.getElementById('result-sort-field');
  const sortDirectionBtn = document.getElementById('result-sort-direction-btn');

  // Đổi cấp độ -> dựng lại danh sách đề (đề về "Tất cả") rồi tải lại.
  if (levelSelect) {
    levelSelect.addEventListener('change', () => {
      renderResultExamOptions();
      loadResultAdminList();
    });
  }
  if (examSelect) examSelect.addEventListener('change', loadResultAdminList);
  if (studentSelect) studentSelect.addEventListener('change', loadResultAdminList);
  if (skillSelect) skillSelect.addEventListener('change', loadResultAdminList);
  if (statusSelect) statusSelect.addEventListener('change', loadResultAdminList);
  if (dateFromInput) dateFromInput.addEventListener('change', loadResultAdminList);
  if (dateToInput) dateToInput.addEventListener('change', loadResultAdminList);

  // Đổi trường sort -> vẫn cần loadResultAdminList() (không chỉ applyResultSort())
  // vì filter khác có thể chưa được áp dụng lần load gần nhất; đơn giản và
  // nhất quán hơn là load lại toàn bộ theo đúng bộ filter hiện tại.
  if (sortFieldSelect) {
    sortFieldSelect.addEventListener('change', () => {
      resultAdminState.filters.sortField = sortFieldSelect.value;
      loadResultAdminList();
    });
  }
  if (sortDirectionBtn) sortDirectionBtn.addEventListener('click', toggleResultSortDirection);
}

// ============================================================
//  MÀN CHI TIẾT 1 ATTEMPT (click vào dòng trong bảng)
//
//  Tái dùng LOGIC/CẤU TRÚC HTML đã làm ở Bước 2+3 cho học viên
//  (renderExamResultScreen/buildQuestionsReview/renderResultQuestion*
//  trong exam.js) — vì admin/index.html KHÔNG load exam.js (file đó gọi
//  switchMainSection()/openPracticeTest() và target #exam-result-zone,
//  đều là global/DOM chỉ tồn tại bên site học viên), nên các hàm liên
//  quan được PORT SANG ĐÂY nguyên cấu trúc/class CSS, chỉ đổi:
//   - Bỏ switchMainSection(), đổi target sang #result-detail-zone (admin)
//   - Nút "Quay lại" gọi closeResultDetail() thay vì openPracticeTest()
//   - Thêm dòng tên học viên (ngữ cảnh admin cần biết đang xem của ai)
//   - Thêm toggle filter Đúng/Sai (yêu cầu mới, không có ở bản học viên)
//  Đạt/Chưa đạt so pass_threshold_pct: giữ NGUYÊN logic đã chốt ở Bước 2.
// ============================================================

// skills.code -> label hiển thị — giữ đúng bản đã dùng ở Bước 2 (exam.js).
const RESULT_SKILL_CODE_LABELS = {
  kanji: 'Kanji',
  vocab: 'Vocabulary',
  grammar: 'Grammar',
  reading: 'Reading',
  listening: 'Listening'
};

const resultDetailState = {
  attempt: null,
  questionsReview: [],
  passagesMap: {},        // { [passage_id]: passage row } cho câu Đọc hiểu/Ngữ pháp dùng chung đoạn văn
  answerFilter: 'all', // [Cũ] 'all' | 'correct' | 'wrong' — không còn dùng sau Part B (xem revealed/filter)
  // Ẩn/hiện đáp án (Part B, port từ exam.js): revealed = { [examQuestionId]: true } (không có = ẩn);
  // filter = 'all' | 'wrong' ('wrong' chỉ có nghĩa khi mọi câu đang hiện). Chỉ trong bộ nhớ, reset mỗi lần mở 1 attempt.
  revealed: {},
  filter: 'all',
  playingAudioId: null     // id (examQuestionId hoặc "passage-<id>") của audio đang gắn ở màn chi tiết
};

// Admin không dùng chung state.currentAudio với bên học viên (2 site JS
// riêng biệt) — 1 slot audio riêng cho toàn bộ màn chi tiết kết quả, mirror
// đúng cơ chế state.currentAudio/stopCurrentAudio() bên exam.js.
let adminReviewAudio = null;

function stopAdminReviewAudio() {
  if (adminReviewAudio) {
    adminReviewAudio.onended = null;
    adminReviewAudio.onerror = null;
    adminReviewAudio.ontimeupdate = null;
    adminReviewAudio.pause();
    adminReviewAudio.src = '';
  }
  adminReviewAudio = null;
}

function showResultListView() {
  // Rời màn chi tiết -> dừng hẳn audio đang gắn (nếu có), tránh phát ngầm
  // sau khi DOM của nút/progress đã bị thay bởi bảng danh sách.
  stopAdminReviewAudio();
  resultDetailState.playingAudioId = null;

  const listView = document.getElementById('result-list-view');
  const detailView = document.getElementById('result-detail-view');
  if (listView) listView.style.display = '';
  if (detailView) detailView.style.display = 'none';
}

function showResultDetailView() {
  const listView = document.getElementById('result-list-view');
  const detailView = document.getElementById('result-detail-view');
  if (listView) listView.style.display = 'none';
  if (detailView) detailView.style.display = '';
}

function closeResultDetail() {
  showResultListView();
}

// ── Load cấu trúc đề (exam_sections -> exam_subsections -> exam_questions
// join question_bank) — copy nguyên logic loadExamStructure()/
// flattenExamStructure() từ exam.js (hàm thuần load data, không đụng DOM/
// session học viên nên port nguyên vẹn được, chỉ đổi tên tránh nhầm lẫn). ──
async function loadExamStructureForAdmin(examId) {
  try {
    const { data: sections, error: sectionsError } = await supabaseClient
      .from('exam_sections')
      .select('id, exam_id, skill_id, title, time_limit_seconds, order_index')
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

    return (sections || []).map(section => ({
      ...section,
      subsections: (subsectionsBySection[section.id] || []).map(sub => ({
        ...sub,
        questions: questionsBySubsection[sub.id] || []
      }))
    }));
  } catch (err) {
    console.error('Lỗi không xác định khi tải cấu trúc đề:', err);
    return null;
  }
}

function flattenExamStructureForAdmin(structure) {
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
          subsectionAudioUrl: subsection.audio_url
        });
      });
    });
  });
  return flat;
}

// Copy nguyên buildQuestionsReview() từ exam.js.
function buildAdminQuestionsReview(flatQuestions, answersByBankId) {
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

// Click vào 1 dòng trong bảng danh sách -> mở màn chi tiết.
// Load nội dung passages theo danh sách passage_id — results.js trước giờ
// select sẵn passage_id trong question_bank (dòng ~281) nhưng CHƯA từng
// fetch nội dung bảng passages lẫn render ra UI, nên màn Đọc hiểu/Ngữ pháp
// (loại câu hỏi dùng chung 1 đoạn văn) luôn thiếu đoạn văn khi admin xem
// kết quả. Mirror đúng loadPassagesByIds() bên exam.js (học viên).
async function loadPassagesByIdsAdmin(passageIds) {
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

async function openResultDetail(attemptId) {
  showResultDetailView();
  const zone = document.getElementById('result-detail-zone');
  if (zone) zone.innerHTML = '<div class="empty-state" style="padding:40px 0;">Đang tải chi tiết bài làm...</div>';

  try {
    const { data: attempt, error } = await supabaseClient
      .from('exam_attempts')
      .select(`
        id, exam_id, user_id, attempt_number, status,
        total_score, total_possible, section_scores,
        started_at, submitted_at, next_retry_date, retry_note,
        exams ( title, pass_threshold_pct )
      `)
      .eq('id', attemptId)
      .single();

    if (error || !attempt) {
      console.error('Lỗi tải chi tiết attempt:', error);
      if (zone) zone.innerHTML = '<div class="empty-state">Không tải được chi tiết bài làm. Thử lại.</div>';
      return;
    }

    const structure = await loadExamStructureForAdmin(attempt.exam_id);
    if (!structure) {
      resultDetailState.attempt = attempt;
      resultDetailState.questionsReview = [];
      initAdminRevealState();
      renderAdminResultDetail();
      return;
    }
    const flatQuestions = flattenExamStructureForAdmin(structure);

    const passageIds = [...new Set(
      flatQuestions
        .map(q => q.question_bank && q.question_bank.passage_id)
        .filter(Boolean)
    )];
    resultDetailState.passagesMap = await loadPassagesByIdsAdmin(passageIds);

    const { data: savedAnswers, error: answersError } = await supabaseClient
      .from('attempt_answers')
      .select('question_id, selected_answer, is_correct')
      .eq('attempt_id', attemptId);

    if (answersError) {
      console.error('Lỗi tải attempt_answers:', answersError);
    }

    const answersByBankId = {};
    (savedAnswers || []).forEach(a => {
      answersByBankId[a.question_id] = {
        selected_answer: a.selected_answer,
        is_correct: !!a.is_correct
      };
    });

    resultDetailState.attempt = attempt;
    resultDetailState.questionsReview = buildAdminQuestionsReview(flatQuestions, answersByBankId);
    resultDetailState.answerFilter = 'all';
    initAdminRevealState();
    renderAdminResultDetail();
  } catch (err) {
    console.error('Lỗi không xác định khi tải chi tiết:', err);
    if (zone) zone.innerHTML = '<div class="empty-state">Đã có lỗi xảy ra, vui lòng thử lại.</div>';
  }
}

// ------------------------------------------------------------
// Trạng thái ẩn/hiện đáp án (Part B — port từ exam.js).
// ------------------------------------------------------------
function initAdminRevealState() {
  resultDetailState.revealed = {};
  resultDetailState.filter = 'all';
}

function isAdminQuestionRevealed(id) {
  return !!resultDetailState.revealed[id];
}

// true khi có ít nhất 1 câu và MỌI câu đều đang hiện.
function areAllAdminQuestionsRevealed() {
  const list = resultDetailState.questionsReview || [];
  return list.length > 0 && list.every(q => isAdminQuestionRevealed(q.examQuestionId));
}

// flag=true: hiện mọi câu; flag=false: ẩn mọi câu và đặt bộ lọc về 'all'.
function setAllAdminRevealed(flag) {
  resultDetailState.revealed = {};
  if (flag) {
    (resultDetailState.questionsReview || []).forEach(q => { resultDetailState.revealed[q.examQuestionId] = true; });
  } else {
    resultDetailState.filter = 'all';
  }
}

function toggleAdminQuestionReveal(id) {
  if (resultDetailState.revealed[id]) delete resultDetailState.revealed[id];
  else resultDetailState.revealed[id] = true;
}

function setAdminResultFilter(filter) {
  resultDetailState.filter = (filter === 'wrong') ? 'wrong' : 'all';
}

// Câu đang liệt kê theo bộ lọc: 'all' -> mọi câu; 'wrong' -> chỉ câu !is_correct.
function getAdminVisibleQuestions() {
  const list = resultDetailState.questionsReview || [];
  return list.filter(q => resultDetailState.filter !== 'wrong' || !q.is_correct);
}

// [Cũ — Part B thay bằng radio Ẩn/Hiện + lọc "Câu sai"; giữ lại, không còn được gọi]
function setResultAnswerFilter(filterValue) {
  // Đổi filter Đúng/Sai -> render lại toàn bộ danh sách câu, làm mất DOM
  // của nút/progress đang gắn audio -> dừng trước để tránh audio phát
  // ngầm không còn cách nào dừng qua UI nữa.
  stopAdminReviewAudio();
  resultDetailState.playingAudioId = null;

  resultDetailState.answerFilter = filterValue;
  renderAdminResultDetail();
}

// Lưu tay next_retry_date + retry_note — CHỈ update 2 cột này, không đụng
// `status`/`section_scores`/điểm. Không tự tính theo exam_retry_rules
// (đó là việc của Tier 6, chưa làm ở đây).
async function saveAttemptRetryInfo(attemptId) {
  const btn = document.getElementById('retry-save-btn');
  const errorEl = document.getElementById('retry-save-error');
  const dateInput = document.getElementById('retry-date-input');
  const noteInput = document.getElementById('retry-note-input');
  if (!btn || !dateInput || !noteInput) return;

  if (errorEl) errorEl.textContent = '';
  btn.disabled = true;
  const originalText = btn.innerHTML;
  btn.innerHTML = 'Đang lưu...';

  // input[type=date] rỗng trả về '' — chuyển thành null để xóa hẳn ngày
  // trong DB thay vì lưu chuỗi rỗng (cột kiểu `date`).
  const nextRetryDate = dateInput.value ? dateInput.value : null;
  const retryNoteValue = noteInput.value.trim();
  const retryNote = retryNoteValue ? retryNoteValue : null;

  try {
    const { data, error } = await supabaseClient
      .from('exam_attempts')
      .update({ next_retry_date: nextRetryDate, retry_note: retryNote })
      .eq('id', attemptId)
      .select('next_retry_date, retry_note')
      .single();

    if (error) throw error;

    // Cập nhật state tại chỗ rồi render lại — không gọi lại
    // loadExamStructureForAdmin()/attempt_answers, giữ nguyên questionsReview
    // đã tải, tránh query thừa.
    if (resultDetailState.attempt && resultDetailState.attempt.id === attemptId) {
      resultDetailState.attempt.next_retry_date = data.next_retry_date;
      resultDetailState.attempt.retry_note = data.retry_note;
    }
    // Đồng bộ luôn dòng tương ứng trong bảng danh sách (Bước 4) — cập nhật
    // cả state lẫn render lại bảng (dù đang ẩn) để khi bấm "Quay lại danh
    // sách" cột Retry dự kiến hiện đúng ngay, không cần tải lại trang.
    const listRow = resultAdminState.rows.find(r => r.id === attemptId);
    if (listRow) {
      listRow.next_retry_date = data.next_retry_date;
      listRow.retry_note = data.retry_note;
    }
    renderResultAdminTable(resultAdminState.rows);

    renderAdminResultDetail();

    // Thông báo cho giáo viên biết đã lưu thành công — hiện sau khi
    // renderAdminResultDetail() vẽ lại DOM (nếu không sẽ bị ghi đè mất).
    const successEl = document.getElementById('retry-save-success');
    if (successEl) {
      successEl.style.display = 'block';
      clearTimeout(window.__retrySaveSuccessTimer);
      window.__retrySaveSuccessTimer = setTimeout(() => {
        successEl.style.display = 'none';
      }, 3000);
    }
  } catch (err) {
    console.error('Lỗi lưu next_retry_date/retry_note:', err);
    if (errorEl) errorEl.textContent = 'Có lỗi khi lưu, vui lòng thử lại.';
    btn.disabled = false;
    btn.innerHTML = originalText;
  }
}

// Lưới tổng quan tất cả câu — copy renderResultQuestionsGrid() từ exam.js.
// Câu đang ẨN -> ô trung tính (không lộ đúng/sai); câu đang HIỆN -> xanh/đỏ.
function buildAdminGridCells(questionsReview) {
  return questionsReview.map(q => {
    const cls = !isAdminQuestionRevealed(q.examQuestionId)
      ? 'exam-review-navnum-neutral'
      : (q.is_correct ? 'exam-review-navnum-correct' : 'exam-review-navnum-wrong');
    return `
      <button type="button" class="exam-review-navnum ${cls}" onclick="scrollToAdminReviewQuestion('${q.examQuestionId}')">
        ${q.globalNumber}
      </button>
    `;
  }).join('');
}

function renderAdminReviewGrid(questionsReview) {
  return `<div class="exam-review-navnum-grid">${buildAdminGridCells(questionsReview)}</div>`;
}

// Vẽ lại riêng lưới số câu ở sidebar theo state (không render lại cả màn).
function refreshAdminReviewGrid() {
  const grid = document.querySelector('#result-detail-zone .exam-review-navnum-grid');
  if (!grid) return;
  grid.innerHTML = buildAdminGridCells(resultDetailState.questionsReview || []);
}

function scrollToAdminReviewQuestion(examQuestionId) {
  const el = document.getElementById(`admin-review-q-${examQuestionId}`);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Chi tiết 1 câu — copy renderResultQuestionDetail() từ exam.js, chỉ đổi
// id phần tử (admin-review-q-...) để không đụng id bên site học viên nếu
// lỡ mở song song 2 tab.
// ------------------------------------------------------------
// Audio ở màn chi tiết kết quả (admin) — port đúng UX từ màn Đáp án bên
// học viên (exam.js: toggleReviewQuestionAudio/setReviewAudioSpeed...):
// pause/resume giữ nguyên vị trí (không phát lại từ đầu), thanh tiến độ
// tua được, 4 mức tốc độ cố định 0.5x/0.75x/1x/1.5x. Dùng chung cho cả
// audio riêng từng câu (q.audio_url) lẫn audio passage (passage.audio_url),
// phân biệt bằng id truyền vào ("passage-<id>" cho passage).
// ------------------------------------------------------------
function toggleAdminReviewAudio(id, url) {
  if (resultDetailState.playingAudioId === id && adminReviewAudio) {
    if (adminReviewAudio.paused) {
      adminReviewAudio.play().catch(e => console.log(e));
      setAdminReviewAudioIcon(id, true);
    } else {
      adminReviewAudio.pause();
      setAdminReviewAudioIcon(id, false);
    }
    return;
  }

  resetAdminReviewAudioUI(resultDetailState.playingAudioId);
  stopAdminReviewAudio();

  adminReviewAudio = new Audio(url);
  resultDetailState.playingAudioId = id;
  setAdminReviewAudioIcon(id, true);

  const resetOnFinish = () => {
    resetAdminReviewAudioUI(id);
    if (resultDetailState.playingAudioId === id) {
      resultDetailState.playingAudioId = null;
    }
  };
  adminReviewAudio.onended = resetOnFinish;
  adminReviewAudio.onerror = resetOnFinish;
  adminReviewAudio.ontimeupdate = () => updateAdminReviewAudioProgress(id);

  adminReviewAudio.play().catch(e => {
    console.log(e);
    resetOnFinish();
  });
}

function setAdminReviewAudioIcon(id, isPlaying) {
  if (!id) return;
  const icon = document.getElementById(`admin-review-audio-icon-${id}`);
  if (icon) icon.className = isPlaying ? 'ti ti-player-pause' : 'ti ti-player-play';
}

function updateAdminReviewAudioProgress(id) {
  const bar = document.getElementById(`admin-review-audio-progress-${id}`);
  if (!bar || !adminReviewAudio) return;
  const duration = adminReviewAudio.duration;
  if (!isFinite(duration) || duration <= 0) return;
  bar.value = (adminReviewAudio.currentTime / duration) * 100;
}

function seekAdminReviewAudio(id, percent) {
  if (resultDetailState.playingAudioId !== id || !adminReviewAudio) return;
  const duration = adminReviewAudio.duration;
  if (!isFinite(duration) || duration <= 0) return;
  adminReviewAudio.currentTime = (parseFloat(percent) / 100) * duration;
}

function resetAdminReviewAudioUI(id) {
  if (!id) return;
  setAdminReviewAudioIcon(id, false);
  const bar = document.getElementById(`admin-review-audio-progress-${id}`);
  if (bar) bar.value = 0;
  const speedGroup = document.getElementById(`admin-review-audio-speed-${id}`);
  if (speedGroup) speedGroup.querySelectorAll('.exam-audio-speed-btn').forEach(b => b.classList.remove('active'));
}

function setAdminReviewAudioSpeed(id, rate, btnEl) {
  if (resultDetailState.playingAudioId !== id || !adminReviewAudio) return;

  const isActive = btnEl.classList.contains('active');
  const group = btnEl.parentElement;
  group.querySelectorAll('.exam-audio-speed-btn').forEach(b => b.classList.remove('active'));

  if (isActive) {
    adminReviewAudio.playbackRate = 1;
    return;
  }

  adminReviewAudio.playbackRate = rate;
  btnEl.classList.add('active');
}

// Render block nút play/pause + progress + speed, dùng chung cho câu hỏi
// và passage — chỉ khác id/url truyền vào.
function renderAdminReviewAudioControls(id, url) {
  if (!url) return '';
  return `
    <div class="exam-audio-controls">
      <button type="button" class="btn btn-outline exam-audio-btn" onclick="toggleAdminReviewAudio('${id}', '${url}')">
        <i class="ti ti-player-play" id="admin-review-audio-icon-${id}"></i> Nghe audio
      </button>
      <input type="range" class="exam-audio-progress" id="admin-review-audio-progress-${id}"
        min="0" max="100" step="0.1" value="0"
        oninput="seekAdminReviewAudio('${id}', this.value)" />
      <div class="exam-audio-speed-group" id="admin-review-audio-speed-${id}">
        <button type="button" class="exam-audio-speed-btn" onclick="setAdminReviewAudioSpeed('${id}', 0.5, this)">0.5x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setAdminReviewAudioSpeed('${id}', 0.75, this)">0.75x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setAdminReviewAudioSpeed('${id}', 1, this)">1x</button>
        <button type="button" class="exam-audio-speed-btn" onclick="setAdminReviewAudioSpeed('${id}', 1.5, this)">1.5x</button>
      </div>
    </div>
  `;
}

// Khối câu hỏi (không gồm "Dạng bài"/đoạn văn) — thay riêng được bằng outerHTML khi
// đổi ẩn/hiện 1 câu mà không đụng audio của instruction/passage ngay phía trên.
// Câu ẨN: không lộ đúng/sai (không badge, không màu, không đáp án đúng, không feedback) —
// thẻ câu đúng và câu sai cho ra HTML giống hệt nhau. Câu HIỆN: HTML cũ + nút "Ẩn đáp án".
function renderAdminReviewQuestionBlock(q) {
  let answerHtml = '';
  const normalizedType = (q.question_type || '').trim().toLowerCase();
  const revealed = isAdminQuestionRevealed(q.examQuestionId);
  const hasAnswer = q.selected_answer != null && q.selected_answer !== '';

  if (!revealed) {
    if (normalizedType === 'multiple_choice' && Array.isArray(q.choices)) {
      const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
      const pickedIdx = hasAnswer ? q.choices.indexOf(q.selected_answer) : -1;
      const pickText = !hasAnswer
        ? '(Chưa trả lời)'
        : (pickedIdx >= 0
          ? `${labels[pickedIdx] || (pickedIdx + 1)}. ${q.choices[pickedIdx]}`
          : q.selected_answer);

      const optionsHtml = q.choices.map((choiceValue, i) => {
        const label = labels[i] || (i + 1);
        const pickedCls = (i === pickedIdx) ? ' exam-review-choice-picked' : '';
        return `
          <div class="exam-choice-btn exam-review-choice${pickedCls}">
            <span class="exam-choice-label">${label}</span>
            <span class="exam-choice-content">${choiceValue}</span>
          </div>
        `;
      }).join('');

      answerHtml = `
        <div class="exam-review-yourpick">Học viên chọn: ${pickText}</div>
        <div class="exam-choices-grid">${optionsHtml}</div>
      `;
    } else {
      answerHtml = `
        <div class="exam-review-yourpick">Học viên chọn: ${hasAnswer ? q.selected_answer : '(Chưa trả lời)'}</div>
      `;
    }
  } else if (normalizedType === 'multiple_choice' && Array.isArray(q.choices)) {
    const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
    const optionsHtml = q.choices.map((choiceValue, i) => {
      const label = labels[i] || (i + 1);
      const isSelected = q.selected_answer === choiceValue;
      const isCorrectChoice = q.correct_answer === choiceValue;

      let cls = '';
      let badge = '';
      if (isSelected && isCorrectChoice) {
        cls = 'exam-review-choice-correct';
        badge = '<span class="exam-review-choice-badge">✓ Học viên chọn — Đúng</span>';
      } else if (isSelected && !isCorrectChoice) {
        cls = 'exam-review-choice-wrong';
        badge = '<span class="exam-review-choice-badge">✗ Học viên chọn</span>';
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
    const yourAnswerText = hasAnswer ? q.selected_answer : '(Chưa trả lời)';

    answerHtml = `
      <div class="exam-review-fillblank">
        <div class="${q.is_correct ? 'exam-review-answer-correct' : 'exam-review-answer-wrong'}">
          Học viên trả lời: <strong>${yourAnswerText}</strong>
        </div>
        ${!q.is_correct ? `<div class="exam-review-answer-correct">Đáp án đúng: <strong>${q.correct_answer || ''}</strong></div>` : ''}
      </div>
    `;
  }

  const feedbackHtml = (revealed && q.explanation) ? `
    <div class="exam-review-feedback">💡 Feedback:<br>${renderFeedbackMarkdown(q.explanation)}</div>
  ` : '';

  const statusBadgeHtml = revealed ? `
        <span class="exam-status-badge ${q.is_correct ? 'exam-status-passed' : 'exam-status-retry'}">
          ${q.is_correct ? 'Đúng' : 'Sai'}
        </span>` : '';

  const revealLabel = revealed ? 'Ẩn đáp án' : 'Hiện đáp án';
  const revealBtnHtml = `
        <button type="button" class="exam-review-reveal-btn" onclick="onToggleAdminQuestionReveal('${q.examQuestionId}')"
          aria-label="${revealLabel}" title="${revealLabel}">
          <i class="ti ${revealed ? 'ti-eye-off' : 'ti-eye'}"></i> ${revealLabel}
        </button>`;

  return `
    <div class="exam-question-block exam-review-question-block" id="admin-review-q-${q.examQuestionId}">
      <div class="exam-question-number">
        Câu ${q.globalNumber} <span class="exam-review-section-tag">${q.sectionTitle || ''}</span>${statusBadgeHtml}${revealBtnHtml}
      </div>
      <div class="exam-question-content">${q.question_text || ''}</div>
      ${renderAdminReviewAudioControls(q.examQuestionId, q.audio_url)}
      ${answerHtml}
      ${feedbackHtml}
    </div>
  `;
}

function renderAdminReviewQuestionDetail(q, prevQuestion) {
  // "Dạng bài" (instruction_text của subsection) — dedup: chỉ hiện khi
  // khác subsection với câu ngay trước đó.
  let instructionHtml = '';
  if (q.instruction_text && q.subsectionId !== prevQuestion?.subsectionId) {
    instructionHtml = `
      <div class="exam-instruction-box">
        <div class="exam-instruction-text">${q.instruction_text}</div>
        ${renderAdminReviewAudioControls(`subsection-${q.subsectionId}`, q.subsectionAudioUrl)}
      </div>
    `;
  }

  // Passage (đoạn văn dùng chung) — chỉ hiện 1 lần khi khác câu ngay trước đó.
  let passageHtml = '';
  if (q.passage_id && q.passage_id !== prevQuestion?.passage_id) {
    const passage = resultDetailState.passagesMap[q.passage_id];
    if (passage) {
      passageHtml = `
        <div class="exam-passage-box">
          ${renderAdminReviewAudioControls(`passage-${q.passage_id}`, passage.audio_url)}
          ${passage.content ? `<div class="exam-passage-content">${passage.content}</div>` : ''}
        </div>
      `;
    }
  }

  return `
    ${instructionHtml}
    ${passageHtml}
    ${renderAdminReviewQuestionBlock(q)}
  `;
}

// Khôi phục UI audio (icon, tiến độ, nút tốc độ) cho audio đang gắn `id` sau khi DOM của nó
// bị thay. Audio vẫn phát tiếp; nếu phần tử không còn trong DOM thì bỏ qua.
function restoreAdminReviewAudioUI(id) {
  if (!id || !adminReviewAudio || resultDetailState.playingAudioId !== id) return;
  if (!document.getElementById(`admin-review-audio-icon-${id}`)) return;

  setAdminReviewAudioIcon(id, !adminReviewAudio.paused);
  updateAdminReviewAudioProgress(id);

  const rate = adminReviewAudio.playbackRate;
  const speedGroup = document.getElementById(`admin-review-audio-speed-${id}`);
  if (speedGroup && rate && rate !== 1) {
    speedGroup.querySelectorAll('.exam-audio-speed-btn').forEach(b => {
      b.classList.toggle('active', b.textContent.trim() === `${rate}x`);
    });
  }
}

// Đảo ẩn/hiện 1 câu — CẬP NHẬT CỤC BỘ: chỉ thay khối #admin-review-q-<id>, audio của
// instruction/passage/câu khác không bị ảnh hưởng. Không gọi Supabase.
function onToggleAdminQuestionReveal(id) {
  const q = (resultDetailState.questionsReview || []).find(x => x.examQuestionId === id);
  if (!q) return;

  toggleAdminQuestionReveal(id);

  // Đang lọc "Câu sai" (mọi câu đều hiện) mà câu này vừa về ẩn -> bỏ lọc, vẽ lại cả danh sách.
  if (resultDetailState.filter === 'wrong' && !isAdminQuestionRevealed(id)) {
    setAdminResultFilter('all');
    rerenderAdminResultList();
  } else {
    const el = document.getElementById(`admin-review-q-${id}`);
    if (el) {
      el.outerHTML = renderAdminReviewQuestionBlock(q);
      restoreAdminReviewAudioUI(id);
    }
    refreshAdminReviewGrid();
  }
  syncAdminRevealControls();
}

// Vẽ lại TOÀN BỘ danh sách câu theo bộ lọc (dùng khi đổi radio tổng/bộ lọc). Giữ vị trí cuộn
// của vùng cuộn (.admin-content); audio đang phát vẫn phát tiếp, UI được khôi phục nếu còn trong DOM.
function rerenderAdminResultList() {
  const container = document.getElementById('admin-review-questions-list');
  if (!container) return;

  const scroller = document.querySelector('.admin-content');
  const scrollTop = scroller ? scroller.scrollTop : 0;

  const visible = getAdminVisibleQuestions();
  container.innerHTML = visible.length > 0
    ? renderAdminReviewQuestionsList(visible)
    : `<div class="empty-state">${resultDetailState.filter === 'wrong' ? 'Không có câu sai.' : 'Không có câu nào khớp bộ lọc.'}</div>`;

  restoreAdminReviewAudioUI(resultDetailState.playingAudioId);
  refreshAdminReviewGrid();
  if (scroller) scroller.scrollTop = scrollTop;
}

// ------------------------------------------------------------
// Thanh điều khiển: "Đáp án: Ẩn | Hiện" (cả bài) + bộ lọc "Tất cả | Câu sai" (chỉ mở khi mọi câu hiện).
// ------------------------------------------------------------
function renderAdminRevealControls(questionsReview) {
  if (!questionsReview || questionsReview.length === 0) return '';

  return `
    <div class="exam-result-controls" id="exam-result-controls">
      <div class="exam-result-controls-group">
        <span class="exam-result-controls-label" id="exam-reveal-all-label">Đáp án:</span>
        <div class="exam-result-seg" role="radiogroup" aria-labelledby="exam-reveal-all-label">
          <button type="button" role="radio" class="exam-result-seg-btn active" id="exam-reveal-all-hide" aria-checked="true"
            onclick="onAdminRevealAllChange(false)">Ẩn</button>
          <button type="button" role="radio" class="exam-result-seg-btn" id="exam-reveal-all-show" aria-checked="false"
            onclick="onAdminRevealAllChange(true)">Hiện</button>
        </div>
      </div>
      <div class="exam-result-controls-group">
        <span class="exam-result-controls-label" id="exam-result-filter-label">Lọc:</span>
        <div class="exam-result-seg is-locked" id="exam-result-filter" role="radiogroup" aria-labelledby="exam-result-filter-label">
          <button type="button" role="radio" class="exam-result-seg-btn active" id="exam-filter-all" aria-checked="true"
            onclick="onAdminResultFilterChange('all')">Tất cả</button>
          <button type="button" role="radio" class="exam-result-seg-btn" id="exam-filter-wrong" aria-checked="false"
            onclick="onAdminResultFilterChange('wrong')">Câu sai</button>
        </div>
      </div>
      <div class="exam-result-filter-note" id="exam-result-filter-note">Bộ lọc câu sai mở khi đáp án đang hiện</div>
    </div>
  `;
}

function syncAdminRevealControls() {
  if (!document.getElementById('exam-result-controls')) return;

  const allRevealed = areAllAdminQuestionsRevealed();

  // Đang lọc "Câu sai" mà không còn mọi câu hiện -> về "Tất cả".
  if (resultDetailState.filter === 'wrong' && !allRevealed) {
    setAdminResultFilter('all');
    rerenderAdminResultList();
  }

  const hasWrong = (resultDetailState.questionsReview || []).some(q => !q.is_correct);
  const setSeg = (id, checked, disabled, title) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('active', checked);
    el.setAttribute('aria-checked', checked ? 'true' : 'false');
    el.disabled = !!disabled;
    if (title) el.title = title; else el.removeAttribute('title');
  };

  setSeg('exam-reveal-all-hide', !allRevealed, false);
  setSeg('exam-reveal-all-show', allRevealed, false);

  const filterLocked = !allRevealed;
  setSeg('exam-filter-all', resultDetailState.filter === 'all', filterLocked);
  setSeg('exam-filter-wrong', resultDetailState.filter === 'wrong', filterLocked || !hasWrong,
    (allRevealed && !hasWrong) ? 'Không có câu sai' : '');

  const filterGroup = document.getElementById('exam-result-filter');
  if (filterGroup) filterGroup.classList.toggle('is-locked', filterLocked);
  const note = document.getElementById('exam-result-filter-note');
  if (note) note.style.display = filterLocked ? 'block' : 'none';
}

function onAdminRevealAllChange(flag) {
  setAllAdminRevealed(flag);
  rerenderAdminResultList();
  syncAdminRevealControls();
}

function onAdminResultFilterChange(filter) {
  if (!areAllAdminQuestionsRevealed()) return;
  setAdminResultFilter(filter);
  rerenderAdminResultList();
  syncAdminRevealControls();
}

// Toggle filter Đúng/Sai (yêu cầu mới ở admin — "có thì càng tốt, tái
// dùng luôn" — dùng lại class .admin-subtabs/.admin-subtab-btn đã có sẵn
// từ section Ngân hàng câu hỏi, không tạo CSS mới).
function renderAdminAnswerFilterBar(questionsReview) {
  const total = questionsReview.length;
  const correctCount = questionsReview.filter(q => q.is_correct).length;
  const wrongCount = total - correctCount;

  const tabs = [
    { key: 'all', label: `Tất cả (${total})` },
    { key: 'correct', label: `Đúng (${correctCount})` },
    { key: 'wrong', label: `Sai (${wrongCount})` }
  ];

  return `
    <div class="admin-subtabs" style="margin-bottom:16px;">
      ${tabs.map(t => `
        <button type="button" class="admin-subtab-btn ${resultDetailState.answerFilter === t.key ? 'active' : ''}"
          onclick="setResultAnswerFilter('${t.key}')">${t.label}</button>
      `).join('')}
    </div>
  `;
}

function renderAdminReviewQuestionsList(questionsReview) {
  if (!questionsReview || questionsReview.length === 0) {
    return '<div class="empty-state">Không có câu nào khớp bộ lọc.</div>';
  }
  return questionsReview.map((q, i) => renderAdminReviewQuestionDetail(q, questionsReview[i - 1])).join('');
}

// ── Màn chi tiết chính — PORT từ renderExamResultScreen() trong exam.js.
// Logic điểm tổng/Đạt-Chưa đạt/điểm theo kỹ năng GIỮ NGUYÊN 100% (đã chốt
// ở Bước 2), chỉ khác phần khung ngoài (không switchMainSection, có tên
// học viên, có filter Đúng/Sai, nút quay lại gọi closeResultDetail()). ──
function renderAdminResultDetail() {
  const zone = document.getElementById('result-detail-zone');
  if (!zone) return;

  const attempt = resultDetailState.attempt;
  if (!attempt) return;

  const exam = attempt.exams || {};
  const studentName = (resultAdminState.studentOptions.find(s => s.id === attempt.user_id) || {}).full_name
    || '(không rõ học viên)';

  const hasScoreData = attempt.total_possible != null;
  const safeTotalScore = attempt.total_score ?? 0;
  const scoreText = hasScoreData ? `${safeTotalScore}/${attempt.total_possible}` : '—';

  const scorePct = hasScoreData && attempt.total_possible > 0
    ? Math.round((safeTotalScore / attempt.total_possible) * 100)
    : null;

  const hasPassThreshold = scorePct != null && exam.pass_threshold_pct != null;
  const isPassed = hasPassThreshold && scorePct >= exam.pass_threshold_pct;

  const statusLabel = RESULT_STATUS_LABEL_MAP[attempt.status] || attempt.status;
  const statusClass = RESULT_STATUS_CLASS_MAP[attempt.status] || 'exam-status-submitted';

  let sidebarHtml = `
    <div class="exam-result-box">
      <div class="exam-result-status-row">
        <span class="exam-status-badge ${statusClass}">${statusLabel}</span>
        <span class="exam-result-attempt-number">Lần thi thứ ${attempt.attempt_number || 1}</span>
      </div>

      <div style="font-size:13px; color:var(--ink-mute); margin-top:4px;">${escHtml(studentName)}</div>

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

  // section_scores format: { "<skill_code>": { score, total } } — giữ
  // nguyên logic đọc/hiển thị đã chốt ở Bước 2.
  if (attempt.section_scores && typeof attempt.section_scores === 'object') {
    const entries = Object.entries(attempt.section_scores);
    if (entries.length > 0) {
      sidebarHtml += `<div class="exam-result-sections"><div class="exam-result-sections-title">Điểm theo phần</div>`;
      entries.forEach(([key, value]) => {
        const displayKey = (key === 'null' || key === 'undefined' || !key)
          ? 'Khác'
          : (RESULT_SKILL_CODE_LABELS[key] || RESULT_SKILL_CODE_LABELS[key.toLowerCase()] || key);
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

  if (attempt.status === 'needs_retry' && attempt.next_retry_date) {
    sidebarHtml += `<div class="exam-result-retry-note">Ngày có thể làm lại: ${attempt.next_retry_date}${attempt.retry_note ? ' — ' + attempt.retry_note : ''}</div>`;
  }

  sidebarHtml += `
      <div class="exam-result-meta">
        ${attempt.submitted_at ? `Nộp lúc: ${new Date(attempt.submitted_at).toLocaleString('vi-VN')}` : ''}
      </div>

      <button class="btn btn-outline" style="margin-top:16px;" onclick="closeResultDetail()">
        <i class="ti ti-arrow-left"></i> Quay lại danh sách
      </button>
    </div>
  `;

  // ── Set tay next_retry_date / retry_note (Bước 6 hiện tại) ──────────
  // CHỈ set tay 1 giá trị + Lưu, KHÔNG tự tính theo exam_retry_rules
  // (thuộc Tier 6 sau này) — dùng lại .admin-form-group (input/textarea đã
  // có sẵn CSS chung) và .admin-panel-card, không tạo class mới.
  sidebarHtml += `
    <div class="admin-panel-card" style="margin-top:16px; padding:16px;">
      <div class="exam-result-sections-title">Lịch làm lại (set tay)</div>
      <div class="admin-form-group">
        <label for="retry-date-input">Ngày có thể làm lại</label>
        <input type="date" id="retry-date-input" value="${attempt.next_retry_date || ''}" />
      </div>
      <div class="admin-form-group">
        <label for="retry-note-input">Ghi chú của giáo viên</label>
        <textarea id="retry-note-input" rows="3" placeholder="Vd: cần ôn lại phần Kanji trước khi thi lại">${escHtml(attempt.retry_note || '')}</textarea>
      </div>
      <div id="retry-save-error" class="login-error" style="margin-bottom:8px;"></div>
      <div id="retry-save-success" style="display:none; color:#0f6e56; background:#e1f5ee; padding:8px 10px; border-radius:8px; font-size:13px; margin-bottom:8px;">
        ✓ Đã lưu lịch làm lại.
      </div>
      <button type="button" class="btn btn-primary" id="retry-save-btn" onclick="saveAttemptRetryInfo('${attempt.id}')">
        <i class="ti ti-device-floppy"></i> Lưu
      </button>
    </div>
  `;

  const questionsReview = resultDetailState.questionsReview || [];

  if (questionsReview.length > 0) {
    sidebarHtml += `
      <div class="exam-review-navnum-title">Câu hỏi</div>
      ${renderAdminReviewGrid(questionsReview)}
    `;
  }

  let mainHtml = '';
  if (questionsReview.length > 0) {
    // Part B: thanh điều khiển ẩn/hiện + lọc "Câu sai" thay cho thanh lọc Tất cả/Đúng/Sai cũ
    // (renderAdminAnswerFilterBar/setResultAnswerFilter còn trong file, không còn được gọi).
    const visible = getAdminVisibleQuestions();
    mainHtml = `
      ${renderAdminRevealControls(questionsReview)}
      <div class="exam-review-section-title">Chi tiết bài làm</div>
      <div class="exam-review-questions-list" id="admin-review-questions-list">
        ${visible.length > 0
          ? renderAdminReviewQuestionsList(visible)
          : `<div class="empty-state">${resultDetailState.filter === 'wrong' ? 'Không có câu sai.' : 'Không có câu nào khớp bộ lọc.'}</div>`}
      </div>
    `;
  }

  zone.innerHTML = `
    <div class="review-page-header">
      <h2>📊 Kết quả bài làm</h2>
      <p>${escHtml(exam.title || '')}</p>
    </div>

    <div class="exam-result-layout">
      <div class="exam-result-sidebar">${sidebarHtml}</div>
      <div class="exam-result-main">${mainHtml}</div>
    </div>
  `;

  // Đồng bộ nút radio/bộ lọc theo state (state được giữ khi render lại, vd sau khi Lưu lịch làm lại).
  syncAdminRevealControls();
  restoreAdminReviewAudioUI(resultDetailState.playingAudioId);
}
