'use strict';

// Mục "Lịch học" (admin). Tiền tố schedule/sch để tránh trùng tên toàn cục.
var scheduleState = {
  initialized: false, tab: 'progress', studentId: null, students: [],
  weekStart: null, original: [], draft: [], daysOriginal: {}, daysDraft: {},
  extraDays: { sat: false, sun: false }, dirty: false,
  catalog: { level: null, vocabPairs: [], exams: [] }, overviewStart: null,
  editingDays: {},  // { 'YYYY-MM-DD': true } — cả ngày (mọi mục + ghi chú) đang ở chế độ sửa
  editingItems: {}  // { itemId: true } — chỉ mục đó đang ở chế độ sửa; còn lại: chế độ xem
};

var SCHEDULE_TABS = ['edit', 'overview', 'progress'];

// Tab "Theo dõi tiến độ" (L4). weekStart riêng, dùng chung học viên với scheduleState.studentId.
var scheduleProgressState = { weekStart: null, status: 'idle', error: '', model: null, notesEdits: {}, noteStatus: {}, noteSaving: {}, newLinkIds: {}, token: 0 };

function loadScheduleSection() {
  scheduleRefreshBadge();
  if (!scheduleState.initialized) {
    scheduleState.initialized = true;
    SCHEDULE_TABS.forEach(function (tab) {
      var btn = document.getElementById('schedule-tab-' + tab + '-btn');
      if (btn) btn.addEventListener('click', function () { switchScheduleTab(tab); });
    });
  }
  // Có thay đổi chưa lưu thì giữ nguyên, không tải lại.
  if (scheduleState.dirty) return;
  switchScheduleTab(scheduleState.tab);
}

function switchScheduleTab(tab) {
  if (SCHEDULE_TABS.indexOf(tab) === -1) return;
  if (tab !== scheduleState.tab && !scheduleCanLeave()) return;
  scheduleState.tab = tab;
  SCHEDULE_TABS.forEach(function (t) {
    var btn = document.getElementById('schedule-tab-' + t + '-btn');
    var box = document.getElementById('schedule-tab-' + t);
    var on = t === tab;
    if (btn) btn.classList.toggle('active', on);
    if (box) box.hidden = !on;
  });
  var fn = tab === 'edit' ? window.renderScheduleEdit
         : tab === 'overview' ? window.renderScheduleOverview
         : tab === 'progress' ? window.renderScheduleProgress : null;
  if (typeof fn === 'function') fn();
}

// ── Badge link học viên chưa xem (không polling) ──
var scheduleBadgeState = { total: 0, byUser: {} };
var scheduleBadgeToken = 0;

async function scheduleRefreshBadge() {
  var token = ++scheduleBadgeToken;
  try {
    // PostgREST trả tối đa 1000 dòng mặc định: đủ cho 1 giáo viên, vượt mức thì số đếm bị thiếu.
    var rows = await scheduleRest('study_plan_links?select=user_id&seen_by_admin_at=is.null');
    if (token !== scheduleBadgeToken) return; // đã có lần đếm mới hơn
    var byUser = {};
    rows.forEach(function (r) { byUser[r.user_id] = (byUser[r.user_id] || 0) + 1; });
    scheduleBadgeState = { total: rows.length, byUser: byUser };
    scheduleApplyBadge();
  } catch (err) {
    console.error('Lỗi đếm link chưa xem:', err);
  }
}

function scheduleAdjustBadge(userId, delta) {
  scheduleBadgeToken++; // kết quả đếm đang chờ (nếu có) đã cũ
  var cur = scheduleBadgeState.byUser[userId] || 0;
  var next = Math.max(0, cur + delta);
  scheduleBadgeState.byUser[userId] = next;
  scheduleBadgeState.total = Math.max(0, scheduleBadgeState.total + next - cur);
  scheduleApplyBadge();
}

function scheduleSetBadge(host, id) {
  if (!host) return;
  var el = document.getElementById(id);
  if (!el) {
    el = document.createElement('span');
    el.className = 'sch-badge';
    el.id = id;
    host.appendChild(el);
  }
  var n = scheduleBadgeState.total;
  el.textContent = n > 99 ? '99+' : String(n);
  el.title = n + ' link học viên chưa xem';
  el.hidden = !n;
}

function scheduleApplyBadge() {
  scheduleSetBadge(document.querySelector('.admin-nav-item[data-target="schedule"]'), 'sch-nav-badge');
  scheduleSetBadge(document.getElementById('schedule-tab-progress-btn'), 'sch-tab-badge');
  if (!scheduleState.students.length) return;
  document.querySelectorAll('[data-sch-student], [data-sch-ov-student], [data-sprog-student]').forEach(function (sel) {
    var value = sel.value;
    sel.innerHTML = scheduleStudentOptions();
    sel.value = value;
  });
}

function scheduleCanLeave() {
  if (scheduleSaving || scheduleCopying) return false;
  if (!scheduleState.dirty) return true;
  if (confirm('Tuần này có thay đổi chưa lưu. Rời đi và bỏ thay đổi?')) {
    scheduleState.dirty = false;
    return true;
  }
  return false;
}

window.addEventListener('beforeunload', function (e) {
  if (scheduleState.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// ============================================================
//  TAB "SOẠN LỊCH" — chọn học viên/tuần và hiển thị (chỉ xem)
// ============================================================

var SCHEDULE_SKILL_LABELS = {
  vocab: 'Từ vựng', grammar: 'Ngữ pháp', kanji: 'Kanji',
  listening: 'Nghe', reading: 'Đọc', other: 'Khác'
};
var SCHEDULE_DAY_NAMES = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
var scheduleLoadToken = 0;       // chống race khi đổi học viên/tuần nhanh
var scheduleCatalogCache = {};   // level -> catalog
var scheduleEditStatus = 'idle'; // idle | loading | error | ready
var scheduleEditError = '';
var scheduleCopying = false;      // đang tải tuần trước để sao chép
var scheduleSaving = false;       // đang ghi DB (chống bấm đúp, chặn đổi tuần)
var scheduleMsgTimer = null;
var scheduleIncludeLower = false; // tick "Hiện cả đề cấp thấp hơn" (dùng chung)
var SCH_SKILLS = ['vocab', 'grammar', 'kanji', 'listening', 'reading', 'other'];
var scheduleExamTitles = {};     // id đề -> tiêu đề (cho đề ngoài catalog cấp độ)

// ── Ngày (chuỗi 'YYYY-MM-DD', tính bằng UTC để không lệch múi giờ) ──
function scheduleAddDays(dateStr, n) {
  var p = dateStr.split('-');
  var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n));
  return d.toISOString().slice(0, 10);
}
function scheduleMondayOf(dateStr) {
  var p = dateStr.split('-');
  var dow = (new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay() + 6) % 7;
  return scheduleAddDays(dateStr, -dow);
}
function scheduleTodayVN() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
}
function scheduleDM(dateStr) {
  var p = dateStr.split('-');
  return p[2] + '/' + p[1];
}
function scheduleWeekLabel(weekStart) {
  var end = scheduleAddDays(weekStart, 6);
  return 'Tuần ' + scheduleDM(weekStart) + ' – ' + scheduleDM(end) + '/' + end.slice(0, 4);
}
function scheduleClone(v) { return JSON.parse(JSON.stringify(v)); }

// ── Tải dữ liệu ──
async function scheduleRest(path) {
  var res = await fetch(ADMIN_CONFIG.supabaseUrl + '/rest/v1/' + path, { headers: await sbAuthedHeaders() });
  if (!res.ok) throw new Error('Lỗi tải dữ liệu (' + res.status + ')');
  return res.json();
}

async function scheduleLoadStudents() {
  var r = await supabaseClient
    .from(ADMIN_CONFIG.profilesTable)
    .select('id, email, full_name, jlpt_level, role, is_active')
    .eq('role', 'student')
    .order('full_name', { ascending: true });
  if (r.error) throw r.error;
  scheduleState.students = r.data || [];
}

// Cặp (unit, part) THỰC SỰ đang có trong bảng vocabulary của một cấp độ — nguồn duy nhất cho picker Unit/Part
// (không dùng bảng units/parts: danh mục có thể có Unit/Part chưa gán từ nào, hoặc thiếu cái dữ liệu đang dùng).
// Loại trùng, sắp tự nhiên theo unit rồi part. Dòng thiếu unit hoặc part bị bỏ qua. Cache theo cấp độ.
var scheduleVocabCache = {};
async function scheduleLoadVocabPairs(lv) {
  if (scheduleVocabCache[lv]) return scheduleVocabCache[lv];
  var rows = await scheduleRestAll('vocabulary?select=unit,part&jlpt_level=eq.' + encodeURIComponent(lv) + '&order=unit.asc,part.asc');
  var seen = {}, pairs = [];
  rows.forEach(function (r) {
    var unit = String(r.unit == null ? '' : r.unit).trim(), part = String(r.part == null ? '' : r.part).trim();
    if (!unit || !part) return;
    var key = unit + '\u0001' + part;
    if (seen[key]) return;
    seen[key] = true;
    pairs.push({ unit: unit, part: part, hasUnderscore: unit.indexOf('_') !== -1 || part.indexOf('_') !== -1 });
  });
  // _naturalSort (admin.js) ổn định → sắp part trước, unit sau = sắp theo (unit, part).
  var nat = typeof _naturalSort === 'function' ? _naturalSort : function (list, keyFn) {
    return list.slice().sort(function (a, b) {
      return String(keyFn(a)).localeCompare(String(keyFn(b)), undefined, { numeric: true, sensitivity: 'base' });
    });
  };
  pairs = nat(nat(pairs, function (p) { return p.part; }), function (p) { return p.unit; });
  scheduleVocabCache[lv] = pairs;
  return pairs;
}

// Danh mục đích theo cấp độ: các cặp Unit/Part và các đề thi. level rỗng/không hợp lệ → rỗng.
// includeLower=true: lấy thêm đề của các cấp thấp hơn. Mỗi đề gắn skillCode (chỉ đề loại 'skill').
async function scheduleLoadCatalog(level, includeLower) {
  var lv = isValidJlptLevel(level) ? normalizeJlptLevel(level) : null;
  if (!lv) return { level: null, vocabPairs: [], exams: [] };
  var key = lv + (includeLower ? '+' : '');
  if (scheduleCatalogCache[key]) return scheduleCatalogCache[key];
  var q = encodeURIComponent(lv);
  var levels = includeLower ? JLPT_LEVELS.slice(0, JLPT_LEVELS.indexOf(lv) + 1) : [lv];
  var examFilter = levels.length > 1 ? 'in.(' + levels.join(',') + ')' : 'eq.' + q;
  var results = await Promise.all([
    scheduleLoadVocabPairs(lv),
    scheduleRest('exams?select=id,title,exam_type,jlpt_level,is_published,available_from,created_at&jlpt_level=' + examFilter + '&order=title.asc'),
    scheduleLoadSkillMap()
  ]);
  var pairs = results[0], exams = results[1], skillMap = results[2];
  // Mới nhất trước theo ngày tạo (created_at); đề đã publish xếp trước đề nháp; hòa thì theo tên.
  function examTime(e) { var t = Date.parse(e.created_at || ''); return isNaN(t) ? 0 : t; }
  exams.sort(function (a, b) {
    if (!!a.is_published !== !!b.is_published) return a.is_published ? -1 : 1;
    if (examTime(a) !== examTime(b)) return examTime(b) - examTime(a);
    return String(a.title).localeCompare(String(b.title), 'vi', { numeric: true, sensitivity: 'base' });
  });
  exams.forEach(function (e) { e.skillCode = (e.exam_type === 'skill' && skillMap[e.id]) || null; });
  var cat = { level: lv, vocabPairs: pairs, exams: exams };
  scheduleCatalogCache[key] = cat;
  return cat;
}

// { exam_id: skills.code } cho đề loại 'skill' (1 section). Lỗi → rỗng (chỉ mất phần gợi ý).
async function scheduleLoadSkillMap() {
  try {
    var r = await Promise.all([
      scheduleRest('skills?select=id,code'),
      scheduleRest('exam_sections?select=exam_id,skill_id')
    ]);
    var codeById = {}, map = {};
    r[0].forEach(function (k) { codeById[k.id] = k.code; });
    r[1].forEach(function (x) { if (x.skill_id != null && codeById[x.skill_id]) map[x.exam_id] = codeById[x.skill_id]; });
    return map;
  } catch (e) { console.error('Không tải được kỹ năng của đề:', e); return {}; }
}

// Mục + ghi chú ngày của 1 tuần. days: { 'YYYY-MM-DD': {note} }
async function scheduleLoadWeek(studentId, weekStart) {
  var from = weekStart, to = scheduleAddDays(weekStart, 6);
  var range = '&plan_date=gte.' + from + '&plan_date=lte.' + to;
  var uid = encodeURIComponent(studentId);
  var res = await Promise.all([
    scheduleRest('study_plan_items?select=*&user_id=eq.' + uid + range + '&order=plan_date.asc,sort_order.asc'),
    scheduleRest('study_plan_days?select=*&user_id=eq.' + uid + range)
  ]);
  var days = {};
  res[1].forEach(function (d) { days[d.plan_date] = { note: d.note || '' }; });
  return { items: res[0], days: days };
}

// Tiêu đề các đề được gắn nhưng không nằm trong catalog cấp độ hiện tại.
async function scheduleLoadMissingExamTitles(items) {
  var known = {};
  scheduleState.catalog.exams.forEach(function (e) { known[e.id] = true; });
  var need = [];
  items.forEach(function (it) {
    if (it.target_exam_id && !known[it.target_exam_id] && !(it.target_exam_id in scheduleExamTitles) && need.indexOf(it.target_exam_id) === -1) need.push(it.target_exam_id);
  });
  if (!need.length) return;
  try {
    var rows = await scheduleRest('exams?select=id,title&id=in.(' + need.join(',') + ')');
    need.forEach(function (id) { scheduleExamTitles[id] = null; });
    rows.forEach(function (e) { scheduleExamTitles[e.id] = e.title; });
  } catch (e) { console.error(e); }
}

function scheduleCurrentStudent() {
  return scheduleState.students.find(function (s) { return s.id === scheduleState.studentId; }) || null;
}
function scheduleLevelMissing() {
  var st = scheduleCurrentStudent();
  return !!st && !isValidJlptLevel(st.jlpt_level);
}

async function scheduleReloadWeek() {
  var token = ++scheduleLoadToken;
  var st = scheduleCurrentStudent();
  if (!st) { scheduleEditStatus = 'idle'; scheduleRenderBody(); return; }
  scheduleEditStatus = 'loading';
  scheduleRenderBody();
  try {
    var catalog = await scheduleLoadCatalog(st.jlpt_level, scheduleIncludeLower);
    var week = await scheduleLoadWeek(st.id, scheduleState.weekStart);
    if (token !== scheduleLoadToken) return;
    scheduleState.catalog = catalog;
    scheduleState.original = scheduleClone(week.items);
    scheduleState.draft = scheduleClone(week.items);
    scheduleState.daysOriginal = scheduleClone(week.days);
    scheduleState.daysDraft = scheduleClone(week.days);
    scheduleState.dirty = false;
    scheduleState.editingDays = {};
    scheduleState.editingItems = {};
    await scheduleLoadMissingExamTitles(week.items);
    if (token !== scheduleLoadToken) return;
    scheduleEditStatus = 'ready';
  } catch (err) {
    if (token !== scheduleLoadToken) return;
    console.error('Lỗi tải lịch học:', err);
    scheduleEditStatus = 'error';
    scheduleEditError = (err && err.message) || 'Không tải được lịch học';
  }
  scheduleRenderBody();
}

// ── Giao diện ──
function renderScheduleEdit() {
  var box = document.getElementById('schedule-tab-edit');
  if (!box) return;
  if (!box.dataset.built) {
    box.dataset.built = '1';
    box.innerHTML = '<div id="sch-toolbar"></div><div id="sch-save-msg"></div><div id="sch-body"></div>';
    box.addEventListener('click', scheduleOnEditClick);
    box.addEventListener('change', scheduleOnEditChange);
    box.addEventListener('input', function (e) { scheduleOnInput(e.target); });
  }
  if (scheduleState.dirty) return;
  if (!scheduleState.weekStart) scheduleState.weekStart = scheduleMondayOf(scheduleTodayVN());
  if (!scheduleState.students.length) {
    document.getElementById('sch-body').innerHTML = '<div class="empty-state">Đang tải...</div>';
    scheduleLoadStudents().then(function () {
      if (scheduleState.students.length === 1 && !scheduleState.studentId) scheduleState.studentId = scheduleState.students[0].id;
      scheduleRenderToolbar();
      scheduleReloadWeek();
    }).catch(function (err) {
      console.error('Lỗi tải học viên:', err);
      scheduleEditStatus = 'error';
      scheduleEditError = 'Không tải được danh sách học viên';
      scheduleRenderToolbar();
      scheduleRenderBody();
    });
    return;
  }
  scheduleRenderToolbar();
  scheduleReloadWeek();
}

function scheduleDayHasContent(date) {
  return scheduleState.draft.some(function (it) { return it.plan_date === date; })
    || !!(scheduleState.daysDraft[date] && scheduleState.daysDraft[date].note);
}

// Danh sách <option> học viên dùng chung cho 3 tab (đồng bộ scheduleState.studentId).
function scheduleStudentOptions() {
  var s = scheduleState;
  return '<option value="">— Chọn học viên —</option>' + s.students.map(function (st) {
    var name = st.full_name || '(chưa có tên)';
    var lv = isValidJlptLevel(st.jlpt_level) ? normalizeJlptLevel(st.jlpt_level) : 'chưa có cấp độ';
    var unseen = scheduleBadgeState.byUser[st.id] || 0;
    return '<option value="' + escHtml(st.id) + '"' + (st.id === s.studentId ? ' selected' : '') + '>'
      + escHtml(name + ' (' + (st.email || '') + ') — ' + lv + (st.is_active === false ? ' (ngưng)' : '')
        + (unseen ? ' — ● ' + unseen + ' link mới' : '')) + '</option>';
  }).join('');
}

function scheduleRenderToolbar() {
  var el = document.getElementById('sch-toolbar');
  if (!el) return;
  var s = scheduleState;
  var opts = scheduleStudentOptions();
  var curSt = scheduleCurrentStudent();
  var cohortLevel = curSt && isValidJlptLevel(curSt.jlpt_level) ? normalizeJlptLevel(curSt.jlpt_level) : null;
  var sat = scheduleAddDays(s.weekStart || scheduleMondayOf(scheduleTodayVN()), 5);
  var sun = scheduleAddDays(s.weekStart || scheduleMondayOf(scheduleTodayVN()), 6);
  function dayBtn(key, date, label) {
    if (scheduleDayHasContent(date)) return '';
    var on = s.extraDays[key];
    return '<button type="button" class="btn btn-outline" data-sch-act="toggle-' + key + '">' + (on ? '− ' : '+ ') + label + '</button>';
  }
  el.innerHTML =
    '<div class="admin-vocab-toolbar sch-toolbar">'
    + '<div class="admin-filter-group">'
    + '<select class="admin-select sch-student-select" data-sch-student>' + opts + '</select>'
    + '<button type="button" class="btn btn-outline" data-sch-act="prev">◀ Tuần trước</button>'
    + '<span class="sch-week-label">' + escHtml(scheduleWeekLabel(s.weekStart || scheduleMondayOf(scheduleTodayVN()))) + '</span>'
    + '<button type="button" class="btn btn-outline" data-sch-act="next">Tuần sau ▶</button>'
    + '<button type="button" class="btn btn-outline" data-sch-act="today">Tuần này</button>'
    + dayBtn('sat', sat, 'Thứ 7') + dayBtn('sun', sun, 'Chủ nhật')
    + '</div>'
    + '<div class="admin-toolbar-actions">'
    + '<button type="button" class="btn btn-outline" id="sch-copy-btn" data-sch-act="copy-prev"' + (scheduleEditStatus === 'ready' && !scheduleSaving && !scheduleCopying ? '' : ' disabled') + '>Sao chép tuần trước</button>'
    + '<button type="button" class="btn btn-outline" id="sch-import-btn" data-sch-act="import-csv"' + (scheduleEditStatus === 'ready' && !scheduleSaving && !scheduleCopying ? '' : ' disabled') + '>Import CSV</button>'
    + (cohortLevel ? '<button type="button" class="btn btn-outline" id="sch-cohort-btn" data-sch-act="apply-cohort"' + (scheduleEditStatus === 'ready' && !scheduleSaving && !scheduleCopying ? '' : ' disabled') + '>Áp dụng cho cả nhóm ' + escHtml(cohortLevel) + '</button>' : '')
    + '<span class="sch-dirty-label" id="sch-dirty-label"' + (s.dirty ? '' : ' hidden') + '>● Chưa lưu</span>'
    + '<button type="button" class="btn btn-primary" id="sch-save-btn" data-sch-act="save"' + (s.dirty && !scheduleSaving && scheduleEditStatus === 'ready' ? '' : ' disabled') + '>' + (scheduleSaving ? 'Đang lưu...' : 'Lưu tuần') + '</button>'
    + '</div></div>';
}

function scheduleRenderBody() {
  var el = document.getElementById('sch-body');
  if (!el) return;
  var s = scheduleState;
  if (scheduleEditStatus === 'error') {
    el.innerHTML = '<div class="empty-state sch-error">' + escHtml(scheduleEditError)
      + '<div><button type="button" class="btn btn-outline" data-sch-act="retry">Thử lại</button></div></div>';
    return;
  }
  if (!scheduleCurrentStudent()) {
    el.innerHTML = '<div class="empty-state">Chọn học viên để xem lịch học</div>';
    return;
  }
  if (scheduleEditStatus === 'loading') {
    el.innerHTML = '<div class="empty-state">Đang tải...</div>';
    return;
  }
  scheduleRenderToolbar();
  var today = scheduleTodayVN();
  var html = scheduleLevelMissing()
    ? '<div class="sch-warn">Học viên chưa có cấp độ; chưa chọn được đích Vocab/Đề.</div>' : '';
  html += '<div class="sch-grid">';
  for (var i = 0; i < 7; i++) {
    var date = scheduleAddDays(s.weekStart, i);
    if (i === 5 && !(s.extraDays.sat || scheduleDayHasContent(date))) continue;
    if (i === 6 && !(s.extraDays.sun || scheduleDayHasContent(date))) continue;
    html += '<div class="sch-day' + (date === today ? ' is-today' : '') + '" data-sch-day="' + date + '">'
      + scheduleDayInner(date) + '</div>';
  }
  html += '</div>';
  el.innerHTML = html;
}

// ── Soạn mục (chỉ sửa bản nháp trong bộ nhớ) ──
function scheduleDayItems(date) {
  return scheduleState.draft.filter(function (it) { return it.plan_date === date; })
    .sort(function (a, b) { return a.sort_order - b.sort_order; });
}
function scheduleFindItem(id) {
  return scheduleState.draft.find(function (it) { return it.id === id; }) || null;
}
function scheduleDayIndex(date) {
  for (var i = 0; i < 7; i++) if (scheduleAddDays(scheduleState.weekStart, i) === date) return i;
  return 0;
}

function schNormItem(it) {
  return [it.id, it.plan_date, it.sort_order, it.skill, it.target_type, it.target_unit || '',
    it.target_part || '', it.target_exam_id || '', (it.instruction || '').trim(),
    (it.extra_link_url || '').trim(), (it.extra_link_label || '').trim()].join('\u0001');
}
function schNormDays(days) {
  var out = [];
  Object.keys(days).sort().forEach(function (d) {
    var n = ((days[d] && days[d].note) || '').trim();
    if (n) out.push(d + '\u0001' + n);
  });
  return out.join('\u0002');
}
function schNormItems(list) {
  return list.map(schNormItem).sort().join('\u0002');
}
function schIsDirty() {
  var s = scheduleState;
  return schNormItems(s.original) !== schNormItems(s.draft) || schNormDays(s.daysOriginal) !== schNormDays(s.daysDraft);
}
function scheduleRefreshDirty() {
  scheduleState.dirty = schIsDirty();
  var lbl = document.getElementById('sch-dirty-label');
  if (lbl) lbl.hidden = !scheduleState.dirty;
  var btn = document.getElementById('sch-save-btn');
  if (btn) btn.disabled = !scheduleState.dirty || scheduleSaving || scheduleEditStatus !== 'ready';
  document.querySelectorAll('[data-sch-day]').forEach(function (card) {
    var b = card.querySelector('.sch-day-unsaved');
    if (b) b.hidden = !scheduleDayChanged(card.dataset.schDay);
  });
}

function scheduleLinkError(url) {
  url = (url || '').trim();
  if (!url) return '';
  if (url.length > 2000) return 'Link dài quá 2000 ký tự';
  try {
    var u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Link không hợp lệ (chỉ nhận http/https)';
  } catch (e) { return 'Link không hợp lệ (chỉ nhận http/https)'; }
  return '';
}

// Đề chưa đến ngày mở (available_from sau ngày học của mục) → chỉ hiện tên, không chọn được.
function scheduleExamNotOpenYet(e, planDate) {
  return !!e.available_from && String(e.available_from).slice(0, 10) > planDate;
}
function scheduleExamLabel(e, planDate) {
  return e.title + ' — ' + e.jlpt_level + (e.is_published ? '' : ' — [Chưa publish]')
    + (planDate && scheduleExamNotOpenYet(e, planDate) ? ' — [Mở từ ' + scheduleDM(String(e.available_from).slice(0, 10)) + '/' + String(e.available_from).slice(0, 4) + ']' : '');
}

// Cảnh báo đỏ/vàng của 1 mục (không bao gồm hành động của người dùng đang gõ dở).
function scheduleItemWarns(it) {
  var red = [], yellow = [], cat = scheduleState.catalog;
  var err = scheduleLinkError(it.extra_link_url);
  if (err) red.push(err);
  if (it.target_type !== 'none' && scheduleLevelMissing()) yellow.push('Học viên chưa có cấp độ; chưa chọn được đích Vocab/Đề.');
  if (it.target_type === 'vocab') {
    if (cat.level) {
      if (!it.target_unit) red.push('Chưa chọn Unit.');
      else if (!it.target_part) {
        if (!cat.vocabPairs.some(function (p) { return p.unit === it.target_unit; })) red.push('Unit này không còn tồn tại trong từ vựng của cấp ' + cat.level + '.');
        else yellow.push('Chưa chọn Part: học viên sẽ chỉ mở cả Unit.');
      } else if (!cat.vocabPairs.some(function (p) { return p.unit === it.target_unit && p.part === it.target_part; })) {
        red.push('Unit/Part này không còn tồn tại trong từ vựng của cấp ' + cat.level + '.');
      }
    }
    var sel = cat.vocabPairs.find(function (p) { return p.unit === it.target_unit && p.part === it.target_part; });
    if (sel && sel.hasUnderscore) yellow.push('Tên chứa dấu _ sẽ không mở đúng bài ở phía học viên');
  } else if (it.target_type === 'exam') {
    var ex = it.target_exam_id && cat.exams.find(function (e) { return e.id === it.target_exam_id; });
    if (!it.target_exam_id) red.push('Chưa chọn đề, hoặc đề này không còn tồn tại.');
    else if (!ex) {
      if (scheduleExamTitles[it.target_exam_id]) yellow.push('Đề này không nằm trong danh sách hiện tại (khác cấp độ).');
      else red.push('Đề này không còn tồn tại.');
    } else {
      if (!ex.is_published) yellow.push('Đề này chưa publish, học viên chưa mở được.');
      if (ex.available_from && String(ex.available_from).slice(0, 10) > it.plan_date) {
        yellow.push('Đề này chỉ mở từ ' + String(ex.available_from).slice(0, 10) + ', sau ngày học này.');
      }
    }
  }
  return { red: red, yellow: yellow };
}

function scheduleWarnsHtml(it) {
  var w = scheduleItemWarns(it);
  return w.red.map(function (m) { return '<div class="sch-warn is-red">' + escHtml(m) + '</div>'; }).join('')
    + w.yellow.map(function (m) { return '<div class="sch-warn">' + escHtml(m) + '</div>'; }).join('');
}

// Class màu theo kỹ năng (mỗi kỹ năng 1 màu, định nghĩa trong admin.css: .sch-skill-<mã>).
function scheduleSkillClass(code) {
  return 'sch-skill sch-skill-' + (SCH_SKILLS.indexOf(code) === -1 ? 'other' : code);
}
function scheduleSkillTag(code) {
  return '<span class="' + scheduleSkillClass(code) + '">' + escHtml(SCHEDULE_SKILL_LABELS[code] || code || '') + '</span>';
}

function scheduleOpt(value, label, selected, disabled) {
  return '<option value="' + escHtml(value) + '"' + (selected ? ' selected' : '') + (disabled ? ' disabled' : '') + '>' + escHtml(label) + '</option>';
}

// Mục đã lưu trong DB (bản original) đang gắn Unit nhưng để trống Part.
function scheduleSavedEmptyPart(it) {
  return scheduleState.original.some(function (x) {
    return x.id === it.id && x.target_type === 'vocab' && x.target_unit && !x.target_part;
  });
}

function scheduleTargetHtml(it) {
  var cat = scheduleState.catalog;
  if (it.target_type === 'vocab') {
    var units = [];
    cat.vocabPairs.forEach(function (p) { if (units.indexOf(p.unit) === -1) units.push(p.unit); });
    var uopts = [scheduleOpt('', '— Chọn Unit —', !it.target_unit)];
    if (it.target_unit && units.indexOf(it.target_unit) === -1) units.push(it.target_unit);
    units.forEach(function (u) { uopts.push(scheduleOpt(u, u, u === it.target_unit)); });
    var parts = cat.vocabPairs.filter(function (p) { return p.unit === it.target_unit && p.part; }).map(function (p) { return p.part; });
    if (it.target_part && parts.indexOf(it.target_part) === -1) parts.push(it.target_part);
    // Không có lựa chọn "Cả Unit"; chỉ giữ cho mục đã lưu sẵn đang để trống Part (xem scheduleSavedEmptyPart).
    var popts = scheduleSavedEmptyPart(it)
      ? [scheduleOpt('', '— Cả Unit (chưa chọn Part) —', !it.target_part)]
      : ['<option value=""' + (it.target_part ? '' : ' selected') + ' disabled>— Chọn Part —</option>'];
    parts.forEach(function (pt) { popts.push(scheduleOpt(pt, pt, pt === it.target_part)); });
    return '<div class="sch-field-row">'
      + '<select class="admin-select" data-f="target_unit">' + uopts.join('') + '</select>'
      + '<select class="admin-select" data-f="target_part"' + (it.target_unit ? '' : ' disabled') + '>' + popts.join('') + '</select></div>';
  }
  if (it.target_type === 'exam') {
    var all = cat.exams.slice();
    var opts = [scheduleOpt('', '— Chọn đề —', !it.target_exam_id)];
    var sug = all.filter(function (e) { return e.skillCode && e.skillCode === it.skill; });
    var rest = all.filter(function (e) { return sug.indexOf(e) === -1; });
    function group(label, list) {
      return '<optgroup label="' + escHtml(label) + '">' + list.map(function (e) {
        return scheduleOpt(e.id, scheduleExamLabel(e, it.plan_date), e.id === it.target_exam_id, e.id !== it.target_exam_id && scheduleExamNotOpenYet(e, it.plan_date));
      }).join('') + '</optgroup>';
    }
    if (sug.length) { opts.push(group('Gợi ý', sug)); if (rest.length) opts.push(group('Tất cả đề', rest)); }
    else rest.forEach(function (e) { opts.push(scheduleOpt(e.id, scheduleExamLabel(e, it.plan_date), e.id === it.target_exam_id, e.id !== it.target_exam_id && scheduleExamNotOpenYet(e, it.plan_date))); });
    if (it.target_exam_id && !all.some(function (e) { return e.id === it.target_exam_id; })) {
      opts.push(scheduleOpt(it.target_exam_id, scheduleExamTitles[it.target_exam_id] || '(đề không còn tồn tại)', true));
    }
    return '<select class="admin-select" data-f="target_exam_id">' + opts.join('') + '</select>'
      + '<label class="sch-check"><input type="checkbox" data-sch-lower' + (scheduleIncludeLower ? ' checked' : '') + '> Hiện cả đề cấp thấp hơn</label>';
  }
  return '';
}

function scheduleItemFormHtml(it, idx, count) {
  var skillOpts = SCH_SKILLS.map(function (c) { return scheduleOpt(c, SCHEDULE_SKILL_LABELS[c], c === it.skill); }).join('');
  var tt = it.target_type;
  var ttOpts = scheduleOpt('none', 'Không có', tt === 'none') + scheduleOpt('vocab', 'Vocab (Unit-Part)', tt === 'vocab')
    + scheduleOpt('exam', 'Đề thi', tt === 'exam');
  var urlBad = !!scheduleLinkError(it.extra_link_url);
  return '<div class="sch-item" data-sch-item="' + escHtml(it.id) + '">'
    + '<div class="sch-item-head"><div class="sch-item-title"><span class="sch-item-num">Mục ' + (idx + 1) + '</span>' + scheduleSkillTag(it.skill) + '</div>'
    + '<div class="admin-row-actions">'
    + '<button type="button" class="admin-row-action-btn" data-sch-act="item-up" title="Lên"' + (idx === 0 ? ' disabled' : '') + '>▲</button>'
    + '<button type="button" class="admin-row-action-btn" data-sch-act="item-down" title="Xuống"' + (idx === count - 1 ? ' disabled' : '') + '>▼</button>'
    + '<button type="button" class="admin-row-action-btn danger" data-sch-act="item-del" title="Xóa mục"><i class="ti ti-trash"></i></button>'
    + '</div></div>'
    + '<div class="sch-item-top">'
    + '<select class="admin-select" data-f="skill" title="Kỹ năng">' + skillOpts + '</select>'
    + '<select class="admin-select" data-f="target_type" title="Đích đến">' + ttOpts + '</select>'
    + '</div>'
    + scheduleTargetHtml(it)
    + (it.target_type === 'none' && !(it.instruction || '').trim() ? '<div class="sch-none-label">Chưa gắn đích</div>' : '')
    + '<textarea class="admin-select sch-textarea" data-f="instruction" rows="2" placeholder="Hướng dẫn (tùy chọn)">' + escHtml(it.instruction || '') + '</textarea>'
    + '<div class="sch-field-row">'
    + '<input type="text" class="admin-select' + (urlBad ? ' is-invalid' : '') + '" data-f="extra_link_url" maxlength="2100" placeholder="Link phụ (https://...)" value="' + escHtml(it.extra_link_url || '') + '">'
    + '<input type="text" class="admin-select" data-f="extra_link_label" maxlength="200" placeholder="Nhãn link" value="' + escHtml(it.extra_link_label || '') + '">'
    + '<button type="button" class="btn btn-outline" data-sch-act="link-preview">Xem thử</button></div>'
    + '<div class="sch-item-warns">' + scheduleWarnsHtml(it) + '</div>'
    + '</div>';
}

function scheduleDayChanged(date) {
  var s = scheduleState;
  var o = schNormItems(s.original.filter(function (it) { return it.plan_date === date; }));
  var n = schNormItems(s.draft.filter(function (it) { return it.plan_date === date; }));
  var on = ((s.daysOriginal[date] && s.daysOriginal[date].note) || '').trim();
  var nn = ((s.daysDraft[date] && s.daysDraft[date].note) || '').trim();
  return o !== n || on !== nn;
}

function scheduleViewTarget(it) {
  if (it.target_type === 'vocab' && it.target_unit) return it.target_unit + (it.target_part ? ' · ' + it.target_part : '');
  if (it.target_type === 'exam' && it.target_exam_id) {
    var ex = scheduleState.catalog.exams.find(function (e) { return e.id === it.target_exam_id; });
    var title = ex ? ex.title : scheduleExamTitles[it.target_exam_id];
    return title ? 'Đề: ' + title : 'Đề (không còn tồn tại)';
  }
  return 'Chưa gắn đích';
}

function scheduleItemViewHtml(it, idx) {
  var ins = String(it.instruction || '').trim();
  if (ins.length > 120) ins = ins.slice(0, 120) + '…';
  var link = '';
  if (it.extra_link_url && /^https?:\/\//i.test(it.extra_link_url)) {
    link = '<div class="sch-item-link"><i class="ti ti-link"></i> <a href="' + escHtml(it.extra_link_url)
      + '" target="_blank" rel="noopener noreferrer">' + escHtml(it.extra_link_label || it.extra_link_url) + '</a></div>';
  }
  return '<div class="sch-item sch-item-view" data-sch-item-view="' + escHtml(it.id) + '">'
    + '<div class="sch-item-head"><div class="sch-item-title"><span class="sch-item-num">Mục ' + (idx + 1) + '</span>' + scheduleSkillTag(it.skill) + '</div>'
    + '<button type="button" class="btn btn-outline sch-day-btn" data-sch-act="item-edit"><i class="ti ti-pencil"></i> Sửa</button></div>'
    + '<div class="sch-item-target' + (it.target_type === 'none' ? ' is-none' : '') + '">' + escHtml(scheduleViewTarget(it)) + '</div>'
    + (ins ? '<div class="sch-item-ins">' + escHtml(ins) + '</div>' : '') + link
    + '<div class="sch-item-warns">' + scheduleWarnsHtml(it) + '</div></div>';
}

function scheduleDayEditing(date) {
  var s = scheduleState;
  return !!s.editingDays[date] || scheduleDayItems(date).some(function (it) { return s.editingItems[it.id]; });
}

function scheduleDayInner(date) {
  var s = scheduleState, items = scheduleDayItems(date), allEdit = !!s.editingDays[date];
  var editing = scheduleDayEditing(date), changed = scheduleDayChanged(date);
  var note = (s.daysDraft[date] && s.daysDraft[date].note) || '';
  var head = '<div class="sch-day-head"><span>' + SCHEDULE_DAY_NAMES[scheduleDayIndex(date)] + ' ' + scheduleDM(date) + '</span>'
    + '<span class="sch-day-unsaved"' + (changed ? '' : ' hidden') + '>● Chưa lưu</span></div>';
  var actions = '<div class="sch-day-actions">'
    + (editing || changed
      ? '<button type="button" class="btn btn-primary sch-day-btn" data-sch-act="day-save">Lưu</button>'
        + '<button type="button" class="btn btn-outline sch-day-btn" data-sch-act="day-cancel">Hủy</button>' : '')
    + (allEdit ? '' : '<button type="button" class="btn btn-outline sch-day-btn" data-sch-act="day-edit"><i class="ti ti-pencil"></i> Sửa cả ngày</button>')
    + '</div>';
  var addBtn = '<button type="button" class="btn btn-outline sch-add-btn" data-sch-act="item-add">+ Thêm mục</button>';
  var noteHtml = allEdit
    ? '<textarea class="admin-select sch-textarea" data-sch-note rows="2" placeholder="Ghi chú ngày (tùy chọn)">' + escHtml(note) + '</textarea>'
    : (note.trim() ? '<div class="sch-day-note">📝 ' + escHtml(note) + '</div>' : '');
  return head + actions + noteHtml
    + (items.length ? items.map(function (it, i) {
        return (allEdit || s.editingItems[it.id]) ? scheduleItemFormHtml(it, i, items.length) : scheduleItemViewHtml(it, i);
      }).join('') : '<div class="sch-day-empty">Chưa có mục</div>')
    + addBtn;
}

function scheduleRerenderDay(date) {
  var card = document.querySelector('[data-sch-day="' + date + '"]');
  if (card) card.innerHTML = scheduleDayInner(date);
}

// Sau mọi thay đổi cấu trúc: vẽ lại thẻ ngày, cập nhật nhãn "Chưa lưu" và nút Thứ 7/CN.
function scheduleAfterChange(date) {
  scheduleRefreshDirty();
  if (date) scheduleRerenderDay(date);
  scheduleRenderToolbar();
}

function scheduleAddItem(date) {
  var s = scheduleState, items = scheduleDayItems(date);
  var newId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : scheduleFallbackUuid();
  s.editingItems[newId] = true;
  s.draft.push({
    id: newId,
    user_id: s.studentId, plan_date: date,
    sort_order: items.length ? items[items.length - 1].sort_order + 1 : 0,
    skill: 'vocab', target_type: 'none', target_unit: null, target_part: null, target_exam_id: null,
    instruction: null, extra_link_url: null, extra_link_label: null
  });
  scheduleAfterChange(date);
}
function scheduleFallbackUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
  });
}

function scheduleMoveItem(id, dir) {
  var it = scheduleFindItem(id); if (!it) return;
  var items = scheduleDayItems(it.plan_date), i = items.indexOf(it), j = i + dir;
  if (j < 0 || j >= items.length) return;
  var tmp = items[i]; items[i] = items[j]; items[j] = tmp;
  items.forEach(function (x, k) { x.sort_order = k; });
  scheduleAfterChange(it.plan_date);
}

function scheduleDeleteItem(id) {
  var it = scheduleFindItem(id); if (!it) return;
  if (!confirm('Xóa mục này? Nếu học viên đã tick mục này thì tiến độ của mục cũng bị xóa theo.')) return;
  delete scheduleState.editingItems[id];
  scheduleState.draft = scheduleState.draft.filter(function (x) { return x.id !== id; });
  scheduleDayItems(it.plan_date).forEach(function (x, k) { x.sort_order = k; });
  scheduleAfterChange(it.plan_date);
}

// Gợi ý đích theo kỹ năng — chỉ áp dụng khi mục đang "Không có".
function scheduleSuggestTarget(it) {
  if (it.target_type !== 'none') return;
  if (it.skill === 'vocab') it.target_type = 'vocab';
  else if (['listening', 'reading', 'grammar'].indexOf(it.skill) !== -1 &&
    scheduleState.catalog.exams.some(function (e) { return e.skillCode === it.skill; })) it.target_type = 'exam';
}

function scheduleSetTargetType(it, type) {
  it.target_type = type;
  if (type !== 'vocab') { it.target_unit = null; it.target_part = null; }
  if (type !== 'exam') it.target_exam_id = null;
}

function scheduleOnSelectChange(el) {
  var itemEl = el.closest('[data-sch-item]');
  var it = itemEl && scheduleFindItem(itemEl.dataset.schItem);
  if (!it) return;
  var f = el.dataset.f, v = el.value;
  if (f === 'skill') { it.skill = v; scheduleSuggestTarget(it); }
  else if (f === 'target_type') scheduleSetTargetType(it, v);
  else if (f === 'target_unit') { it.target_unit = v || null; it.target_part = null; }
  else if (f === 'target_part') it.target_part = v || null;
  else if (f === 'target_exam_id') it.target_exam_id = v || null;
  else return;
  scheduleAfterChange(it.plan_date);
}

// Gõ chữ: chỉ ghi nháp + cập nhật cảnh báo tại chỗ, KHÔNG vẽ lại để giữ con trỏ.
function scheduleOnInput(el) {
  var s = scheduleState;
  if (el.hasAttribute('data-sch-note')) {
    var date = el.closest('[data-sch-day]').dataset.schDay;
    if (el.value.trim()) s.daysDraft[date] = { note: el.value };
    else delete s.daysDraft[date];
    scheduleRefreshDirty();
    return;
  }
  var itemEl = el.closest('[data-sch-item]');
  var it = itemEl && scheduleFindItem(itemEl.dataset.schItem);
  var f = el.dataset.f;
  if (!it || (f !== 'instruction' && f !== 'extra_link_url' && f !== 'extra_link_label')) return;
  it[f] = el.value === '' ? null : el.value;
  if (f === 'extra_link_url') {
    el.classList.toggle('is-invalid', !!scheduleLinkError(el.value));
    itemEl.querySelector('.sch-item-warns').innerHTML = scheduleWarnsHtml(it);
  }
  scheduleRefreshDirty();
}

function scheduleLinkPreview(itemEl) {
  var it = scheduleFindItem(itemEl.dataset.schItem); if (!it) return;
  var url = (it.extra_link_url || '').trim();
  var err = url ? scheduleLinkError(url) : 'Chưa nhập link';
  if (err) {
    itemEl.querySelector('.sch-item-warns').innerHTML = scheduleWarnsHtml(it)
      + (url ? '' : '<div class="sch-warn is-red">' + escHtml(err) + '</div>');
    return;
  }
  window.open(new URL(url).href, '_blank', 'noopener,noreferrer');
}

async function scheduleToggleLower(checked) {
  scheduleIncludeLower = checked;
  var st = scheduleCurrentStudent(); if (!st) return;
  try {
    scheduleState.catalog = await scheduleLoadCatalog(st.jlpt_level, checked);
  } catch (err) {
    console.error(err);
    scheduleIncludeLower = !checked;
    alert('Không tải được danh sách đề, thử lại.');
  }
  scheduleRenderBody();
}

// ── Lưu tuần (batch) ──
function scheduleShowMsg(kind, lines, autoHideMs) {
  var el = document.getElementById('sch-save-msg');
  if (!el) return;
  clearTimeout(scheduleMsgTimer);
  if (!lines || !lines.length) { el.innerHTML = ''; return; }
  var body = lines.length === 1 ? escHtml(lines[0])
    : '<ul>' + lines.map(function (l) { return '<li>' + escHtml(l) + '</li>'; }).join('') + '</ul>';
  el.innerHTML = '<div class="sch-warn ' + (kind === 'ok' ? 'is-ok' : 'is-red') + '" role="status">' + body + '</div>';
  if (autoHideMs) scheduleMsgTimer = setTimeout(function () { el.innerHTML = ''; }, autoHideMs);
  el.scrollIntoView({ block: 'nearest' });
}

// Trả về danh sách lỗi chặn lưu (rỗng = hợp lệ).
function scheduleValidateDraft(dates) {
  var errors = [];
  for (var i = 0; i < 7; i++) {
    var date = scheduleAddDays(scheduleState.weekStart, i);
    if (dates && dates.indexOf(date) === -1) continue;
    scheduleDayItems(date).forEach(function (it, k) {
      var where = SCHEDULE_DAY_NAMES[scheduleDayIndex(date)] + ' ' + scheduleDM(date) + ' · mục ' + (k + 1)
        + ' (' + (SCHEDULE_SKILL_LABELS[it.skill] || it.skill) + '): ';
      var red = scheduleItemWarns(it).red.slice();
      if (it.target_type === 'vocab' && !it.target_unit && red.indexOf('Chưa chọn Unit.') === -1) red.push('Chưa chọn Unit.');
      if (SCH_SKILLS.indexOf(it.skill) === -1) red.push('Kỹ năng không hợp lệ.');
      red.forEach(function (m) { errors.push(where + m); });
    });
  }
  return errors;
}

function scheduleRowForDb(it, userId) {
  function t(v) { v = (v == null ? '' : String(v)).trim(); return v === '' ? null : v; }
  return {
    id: it.id, user_id: userId, plan_date: it.plan_date, sort_order: it.sort_order, skill: it.skill,
    target_type: it.target_type,
    target_unit: it.target_type === 'vocab' ? t(it.target_unit) : null,
    target_part: it.target_type === 'vocab' ? t(it.target_part) : null,
    target_exam_id: it.target_type === 'exam' ? (it.target_exam_id || null) : null,
    instruction: t(it.instruction), extra_link_url: t(it.extra_link_url), extra_link_label: t(it.extra_link_label)
  };
}

function scheduleSetSaving(on) {
  scheduleSaving = on;
  var body = document.getElementById('sch-body');
  if (body) body.classList.toggle('is-saving', on);
  scheduleRenderToolbar();
  scheduleRefreshDirty();
}

// Lưu cả tuần (dates = null) hoặc chỉ một số ngày (dates = ['YYYY-MM-DD', ...]).
async function scheduleSaveScope(dates) {
  var s = scheduleState, isWeek = !dates;
  if (scheduleSaving || !s.studentId) return;
  if (isWeek && !s.dirty) return;
  function inScope(d) { return isWeek || dates.indexOf(d) !== -1; }
  var errors = scheduleValidateDraft(dates);
  if (errors.length) { scheduleShowMsg('error', ['Chưa lưu được, cần sửa:'].concat(errors)); return; }
  scheduleShowMsg('', []);

  var userId = s.studentId;
  var origScoped = s.original.filter(function (it) { return inScope(it.plan_date); });
  var draftScoped = s.draft.filter(function (it) { return inScope(it.plan_date); });
  var origById = {}, draftIds = {}, toUpsert = [];
  origScoped.forEach(function (it) { origById[it.id] = it; });
  draftScoped.forEach(function (it) {
    draftIds[it.id] = true;
    if (!origById[it.id] || schNormItem(origById[it.id]) !== schNormItem(it)) toUpsert.push(scheduleRowForDb(it, userId));
  });
  var toDelete = origScoped.filter(function (it) { return !draftIds[it.id]; }).map(function (it) { return it.id; });

  // Ghi chú: các ngày có ghi chú khác bản gốc (so sau khi trim); trống + chưa có dòng → bỏ qua.
  var dayRows = [], seen = {};
  Object.keys(s.daysOriginal).concat(Object.keys(s.daysDraft)).forEach(function (d) { if (inScope(d)) seen[d] = true; });
  Object.keys(seen).sort().forEach(function (d) {
    var o = ((s.daysOriginal[d] && s.daysOriginal[d].note) || '').trim();
    var n = ((s.daysDraft[d] && s.daysDraft[d].note) || '').trim();
    if (o !== n) dayRows.push({ user_id: userId, plan_date: d, note: n === '' ? null : n });
  });

  // Lưu 1 ngày mà không có gì thay đổi: chỉ thoát chế độ sửa.
  if (!isWeek && !toUpsert.length && !toDelete.length && !dayRows.length) {
    dates.forEach(scheduleLeaveDayEdit);
    scheduleAfterChange(dates[0]);
    return;
  }

  scheduleSetSaving(true);
  var done = [], todo = [];
  if (toUpsert.length) todo.push('lưu mục');
  if (toDelete.length) todo.push('xóa mục');
  if (dayRows.length) todo.push('lưu ghi chú');
  var stage = '';
  try {
    if (toUpsert.length) {
      stage = 'lưu mục';
      var r1 = await supabaseClient.from('study_plan_items').upsert(toUpsert, { onConflict: 'id' });
      if (r1.error) throw r1.error;
      done.push('lưu mục'); todo = todo.filter(function (x) { return x !== 'lưu mục'; });
    }
    if (toDelete.length) {
      stage = 'xóa mục';
      var r2 = await supabaseClient.from('study_plan_items').delete().in('id', toDelete).eq('user_id', userId);
      if (r2.error) throw r2.error;
      done.push('xóa mục'); todo = todo.filter(function (x) { return x !== 'xóa mục'; });
    }
    if (dayRows.length) {
      stage = 'lưu ghi chú';
      var r3 = await supabaseClient.from('study_plan_days').upsert(dayRows, { onConflict: 'user_id,plan_date' });
      if (r3.error) throw r3.error;
      done.push('lưu ghi chú'); todo = todo.filter(function (x) { return x !== 'lưu ghi chú'; });
    }
  } catch (err) {
    console.error('Lỗi lưu:', err);
    scheduleSetSaving(false);
    scheduleShowMsg('error', [
      'Lỗi khi ' + stage + ': ' + ((err && err.message) || 'không rõ nguyên nhân'),
      'Đã làm: ' + (done.length ? done.join(', ') : 'chưa có gì') + '. Chưa làm: ' + todo.join(', ') + '.',
      'Bản nháp được giữ nguyên, bấm "' + (isWeek ? 'Lưu tuần' : 'Lưu') + '" để thử lại.'
    ]);
    return;
  }

  if (!isWeek) {
    // Đồng bộ original/draft của ngày vừa lưu bằng đúng các dòng đã ghi; các ngày khác giữ nguyên.
    dates.forEach(function (d) {
      var rows = draftScoped.filter(function (it) { return it.plan_date === d; }).map(function (it) { return scheduleRowForDb(it, userId); });
      s.original = s.original.filter(function (it) { return it.plan_date !== d; }).concat(scheduleClone(rows));
      s.draft = s.draft.filter(function (it) { return it.plan_date !== d; }).concat(scheduleClone(rows));
      var note = ((s.daysDraft[d] && s.daysDraft[d].note) || '').trim();
      if (note) { s.daysOriginal[d] = { note: note }; s.daysDraft[d] = { note: note }; }
      else { delete s.daysOriginal[d]; delete s.daysDraft[d]; }
      scheduleLeaveDayEdit(d);
    });
    scheduleSetSaving(false);
    scheduleAfterChange(dates[0]);
    scheduleShowMsg('ok', ['Đã lưu ' + SCHEDULE_DAY_NAMES[scheduleDayIndex(dates[0])] + ' ' + scheduleDM(dates[0])], 4000);
    return;
  }

  // Lưu tuần: tải lại từ DB cho original/draft khớp DB.
  s.dirty = false;
  scheduleSaving = false;
  await scheduleReloadWeek();
  scheduleSetSaving(false);
  if (scheduleEditStatus === 'ready') scheduleShowMsg('ok', ['Đã lưu tuần'], 4000);
  else scheduleShowMsg('ok', ['Đã lưu tuần, nhưng chưa tải lại được dữ liệu mới. Bấm "Thử lại".']);
}
function scheduleSaveWeek() { return scheduleSaveScope(null); }

// Thoát chế độ sửa của một ngày (không đổi dữ liệu).
function scheduleLeaveDayEdit(date) {
  var s = scheduleState;
  delete s.editingDays[date];
  scheduleDayItems(date).forEach(function (it) { delete s.editingItems[it.id]; });
}

// Hủy: bỏ thay đổi của riêng một ngày, quay lại bản đã lưu.
function scheduleDiscardDay(date) {
  var s = scheduleState;
  if (scheduleDayChanged(date) && !confirm('Bỏ thay đổi của ngày này và quay lại bản đã lưu?')) return;
  scheduleLeaveDayEdit(date);
  s.draft = s.draft.filter(function (it) { return it.plan_date !== date; })
    .concat(scheduleClone(s.original.filter(function (it) { return it.plan_date === date; })));
  if (s.daysOriginal[date]) s.daysDraft[date] = scheduleClone(s.daysOriginal[date]); else delete s.daysDraft[date];
  scheduleAfterChange(date);
}

// ── Sao chép tuần trước (chỉ vào bản nháp) ──
async function scheduleCopyPreviousWeek() {
  var s = scheduleState;
  if (scheduleSaving || scheduleCopying || scheduleEditStatus !== 'ready' || !s.studentId) return;
  if (s.dirty && !confirm('Tuần này có thay đổi chưa lưu. Sao chép sẽ thêm vào bản nháp hiện tại. Tiếp tục?')) return;

  var studentId = s.studentId, weekStart = s.weekStart, token = scheduleLoadToken;
  scheduleCopying = true;
  scheduleRenderToolbar();
  scheduleShowMsg('', []);
  var prev;
  try {
    prev = await scheduleLoadWeek(studentId, scheduleAddDays(weekStart, -7));
  } catch (err) {
    console.error('Lỗi tải tuần trước:', err);
    scheduleCopying = false;
    scheduleRenderToolbar();
    scheduleShowMsg('error', ['Không tải được tuần trước: ' + ((err && err.message) || 'lỗi không rõ')]);
    return;
  }
  scheduleCopying = false;
  // Người dùng đã đổi học viên/tuần trong lúc tải → bỏ kết quả.
  if (s.studentId !== studentId || s.weekStart !== weekStart || token !== scheduleLoadToken) { scheduleRenderToolbar(); return; }
  scheduleRenderToolbar();

  if (!prev.items.length) { scheduleShowMsg('error', ['Tuần trước chưa có mục nào']); return; }

  var replace = false;
  if (s.draft.length) {
    var append = confirm('Tuần này đã có ' + s.draft.length + ' mục.\n\nOK = "Thêm vào cuối" (giữ mục hiện có, nối thêm mục sao chép).\nHủy = chọn cách khác.');
    if (!append) {
      replace = confirm('Thay thế các mục hiện có bằng mục sao chép?\n(Mục cũ chỉ bị xóa khỏi DB khi bạn bấm "Lưu tuần".)\n\nOK = Thay thế.\nHủy = không sao chép.');
      if (!replace) return;
    }
  }
  if (replace) { s.draft = []; s.daysDraft = {}; }

  // Nhóm mục tuần trước theo ngày, giữ thứ tự; ngày +7.
  var byDate = {}, copied = [];
  prev.items.slice().sort(function (a, b) { return a.sort_order - b.sort_order; }).forEach(function (it) {
    (byDate[it.plan_date] = byDate[it.plan_date] || []).push(it);
  });
  Object.keys(byDate).sort().forEach(function (oldDate) {
    var date = scheduleAddDays(oldDate, 7), existing = scheduleDayItems(date);
    var base = existing.length ? existing[existing.length - 1].sort_order + 1 : 0;
    byDate[oldDate].forEach(function (it, k) {
      var copy = {
        id: (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : scheduleFallbackUuid(),
        user_id: studentId, plan_date: date, sort_order: base + k,
        skill: it.skill, target_type: it.target_type, target_unit: it.target_unit || null,
        target_part: it.target_part || null, target_exam_id: it.target_exam_id || null,
        instruction: it.instruction || null, extra_link_url: it.extra_link_url || null,
        extra_link_label: it.extra_link_label || null
      };
      s.draft.push(copy); copied.push(copy);
    });
  });
  // Ghi chú ngày: nếu cả hai có ghi chú thì giữ ghi chú hiện có.
  Object.keys(prev.days).forEach(function (oldDate) {
    var note = (prev.days[oldDate].note || '').trim(), date = scheduleAddDays(oldDate, 7);
    if (note && !(s.daysDraft[date] && (s.daysDraft[date].note || '').trim())) s.daysDraft[date] = { note: prev.days[oldDate].note };
  });
  if (scheduleDayHasContent(scheduleAddDays(weekStart, 5))) s.extraDays.sat = true;
  if (scheduleDayHasContent(scheduleAddDays(weekStart, 6))) s.extraDays.sun = true;

  await scheduleLoadMissingExamTitles(copied);
  if (s.studentId !== studentId || s.weekStart !== weekStart) return;
  scheduleRefreshDirty();
  scheduleRenderBody();
  scheduleShowMsg('ok', ['Đã sao chép ' + copied.length + ' mục (chưa lưu)'], 6000);
}

// ── Import khung lịch từ CSV (ghi thẳng DB, không đụng mục cũ) ──
var SCH_IMPORT_MAX_ITEMS = 400;
var SCH_SKILL_ALIASES = {
  'vocab': 'vocab', 'tu vung': 'vocab', 'tuvung': 'vocab',
  'grammar': 'grammar', 'ngu phap': 'grammar',
  'kanji': 'kanji', 'han tu': 'kanji',
  'listening': 'listening', 'nghe': 'listening', 'nghe hieu': 'listening',
  'reading': 'reading', 'doc': 'reading', 'doc hieu': 'reading',
  'other': 'other', 'khac': 'other'
};

// 'YYYY-MM-DD' | 'D/M/YYYY' | 'D-M-YYYY' | 'D.M.YYYY' → 'YYYY-MM-DD' hoặc null.
function schParseUserDate(str) {
  var t = String(str == null ? '' : str).trim(), y, m, d, mt;
  if ((mt = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
  else if ((mt = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/.exec(t))) { d = +mt[1]; m = +mt[2]; y = +mt[3]; }
  else return null;
  var dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}
// Tên kỹ năng (mã hoặc tiếng Việt, không phân biệt hoa thường/dấu) → mã kỹ năng hoặc null.
function schParseSkill(str) {
  var k = String(str == null ? '' : str).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase().trim().replace(/\s+/g, ' ');
  return SCH_SKILL_ALIASES[k] || null;
}
function schDateLabel(date) {
  var p = date.split('-');
  var dow = (new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay() + 6) % 7;
  return SCHEDULE_DAY_NAMES[dow] + ' ' + p[2] + '/' + p[1] + '/' + p[0];
}

function scheduleImportCsv() {
  var s = scheduleState;
  if (scheduleSaving || scheduleCopying) return;
  if (!s.studentId) { scheduleShowMsg('error', ['Hãy chọn học viên trước khi import.']); return; }
  if (s.dirty) { scheduleShowMsg('error', ['Tuần này có thay đổi chưa lưu. Hãy bấm "Lưu tuần" trước khi import (import ghi thẳng vào DB).']); return; }
  scheduleShowMsg('', []);
  var input = document.getElementById('sch-import-file');
  if (!input) {
    input = document.createElement('input');
    input.type = 'file'; input.accept = '.csv,text/csv'; input.id = 'sch-import-file'; input.hidden = true;
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      input.value = '';
      if (f) scheduleHandleCsvFile(f);
    });
    document.body.appendChild(input);
  }
  input.click();
}

function scheduleParseCsvFile(file) {
  return new Promise(function (resolve, reject) {
    if (typeof Papa === 'undefined') { reject(new Error('Thiếu thư viện PapaParse')); return; }
    Papa.parse(file, {
      header: true, skipEmptyLines: true,
      transformHeader: function (h) { return h.trim().toLowerCase(); },
      complete: resolve, error: reject
    });
  });
}

// Trả về { errors:[], notes:[], rows:[{line,date,skills:[]}], total }
function scheduleValidateCsv(res) {
  var out = { errors: [], notes: [], days: {}, total: 0 };
  var fields = (res.meta && res.meta.fields) || [];
  var missing = ['date', 'skills'].filter(function (c) { return fields.indexOf(c) === -1; });
  if (missing.length) {
    out.errors.push('Thiếu cột: ' + missing.join(', ') + '. Dòng tiêu đề cần có đúng 2 cột "date" và "skills".');
    return out;
  }
  var extra = fields.filter(function (c) { return c !== 'date' && c !== 'skills'; });
  if (extra.length) out.notes.push('Bỏ qua cột không dùng: ' + extra.join(', '));
  var bad = JSON.stringify(res.data || []).indexOf('\uFFFD') !== -1 || fields.join('').indexOf('\uFFFD') !== -1;
  if (bad) { out.errors.push('File có ký tự lỗi mã hóa (�). Hãy lưu file CSV mã hóa UTF-8.'); return out; }
  (res.errors || []).forEach(function (e) {
    if (e.code === 'TooFewFields' || e.code === 'TooManyFields' || e.code === 'UndetectableDelimiter') return;
    out.errors.push('Dòng ' + ((e.row || 0) + 2) + ': lỗi định dạng CSV (' + e.message + ')');
  });
  (res.data || []).forEach(function (row, i) {
    var line = i + 2;
    var rawDate = (row.date || '').trim(), rawSkills = (row.skills || '').trim();
    var date = schParseUserDate(rawDate);
    if (!date) out.errors.push('Dòng ' + line + ': ngày \'' + rawDate + '\' không hợp lệ');
    if (!rawSkills) { out.errors.push('Dòng ' + line + ': cột skills đang trống'); return; }
    var list = [];
    rawSkills.split(/[,;|\/\n+]+/).forEach(function (part) {
      if (!part.trim()) return;
      var code = schParseSkill(part);
      if (!code) out.errors.push('Dòng ' + line + ': kỹ năng \'' + part.trim() + '\' không hợp lệ (dùng: ' + SCH_SKILLS.join(', ') + ')');
      else list.push(code);
    });
    if (!list.length) { if (rawSkills) out.errors.push('Dòng ' + line + ': không có kỹ năng nào hợp lệ'); return; }
    if (date) {
      (out.days[date] = out.days[date] || []).push.apply(out.days[date], list);
      out.total += list.length;
    }
  });
  if (out.total > SCH_IMPORT_MAX_ITEMS) {
    out.errors.push('File tạo ra ' + out.total + ' mục, vượt giới hạn ' + SCH_IMPORT_MAX_ITEMS + ' mục. Hãy chia nhỏ file.');
  }
  if (!out.errors.length && !out.total) out.errors.push('File không có dòng dữ liệu nào.');
  return out;
}

// Mục đã có của học viên trong khoảng ngày: { 'YYYY-MM-DD': {count, maxSort} } (có phân trang).
async function scheduleLoadExistingDays(studentId, from, to) {
  var map = {}, offset = 0, page = 1000;
  for (;;) {
    var rows = await scheduleRest('study_plan_items?select=id,plan_date,sort_order&user_id=eq.' + encodeURIComponent(studentId)
      + '&plan_date=gte.' + from + '&plan_date=lte.' + to + '&order=plan_date.asc,sort_order.asc&limit=' + page + '&offset=' + offset);
    rows.forEach(function (r) {
      var e = map[r.plan_date] = map[r.plan_date] || { count: 0, maxSort: -1 };
      e.count++; if (r.sort_order > e.maxSort) e.maxSort = r.sort_order;
    });
    if (rows.length < page) break;
    offset += page;
  }
  return map;
}

function scheduleCloseImportModal() {
  var o = document.getElementById('sch-import-overlay'), m = document.getElementById('sch-import-modal');
  if (o) o.remove(); if (m) m.remove();
}

function scheduleOpenImportModal(innerHtml, title) {
  scheduleCloseImportModal();
  var o = document.createElement('div');
  o.className = 'admin-overlay'; o.id = 'sch-import-overlay';
  var m = document.createElement('div');
  m.className = 'admin-slide-panel admin-modal-centered admin-slide-panel-wide'; m.id = 'sch-import-modal';
  m.setAttribute('role', 'dialog');
  m.innerHTML = '<div class="admin-slide-panel-header"><h3>' + escHtml(title || 'Import khung lịch từ CSV') + '</h3>'
    + '<button type="button" class="admin-slide-close-btn" data-sch-imp="cancel" aria-label="Đóng"><i class="ti ti-x"></i></button></div>'
    + '<div class="admin-slide-panel-body">' + innerHtml + '</div>';
  document.body.appendChild(o); document.body.appendChild(m);
  return m;
}

async function scheduleHandleCsvFile(file) {
  var s = scheduleState, studentId = s.studentId;
  var res;
  try { res = await scheduleParseCsvFile(file); }
  catch (err) {
    console.error(err);
    scheduleShowMsg('error', ['Không đọc được file CSV: ' + ((err && err.message) || 'lỗi không rõ')]);
    return;
  }
  var v = scheduleValidateCsv(res);
  var dates = Object.keys(v.days).sort();
  var existing = {};
  if (!v.errors.length) {
    try { existing = await scheduleLoadExistingDays(studentId, dates[0], dates[dates.length - 1]); }
    catch (err) {
      console.error(err);
      scheduleShowMsg('error', ['Không kiểm tra được các ngày đã có mục: ' + ((err && err.message) || 'lỗi không rõ')]);
      return;
    }
  }
  if (s.studentId !== studentId) return;
  scheduleShowImportPreview(file.name, v, dates, existing, studentId);
}

function scheduleShowImportPreview(fileName, v, dates, existing, studentId) {
  var st = { mode: 'skip', busy: false };
  var hasExisting = dates.some(function (d) { return existing[d]; });
  var html = '<p class="admin-hint">File: <strong>' + escHtml(fileName) + '</strong>. Số dòng tính theo các dòng có dữ liệu (dòng 1 là tiêu đề).</p>';
  v.notes.forEach(function (n) { html += '<div class="sch-warn">' + escHtml(n) + '</div>'; });
  if (v.errors.length) {
    html += '<div class="sch-warn is-red"><strong>Có ' + v.errors.length + ' lỗi, chưa thể import. Hãy sửa file rồi chọn lại:</strong><ul>'
      + v.errors.map(function (e) { return '<li>' + escHtml(e) + '</li>'; }).join('') + '</ul></div>'
      + '<div class="admin-form-actions"><button type="button" class="btn btn-outline" data-sch-imp="cancel">Hủy</button></div>';
    scheduleOpenImportModal(html).addEventListener('click', onClick);
    return;
  }
  if (hasExisting) {
    html += '<div class="admin-form-group"><label>Ngày đã có mục — chỉ chọn một cách cho cả file:</label>'
      + '<label class="sch-check"><input type="radio" name="sch-imp-mode" value="skip" checked> Bỏ qua ngày đã có mục (mặc định)</label>'
      + '<label class="sch-check"><input type="radio" name="sch-imp-mode" value="append"> Thêm vào cuối ngày</label>'
      + '<div class="admin-hint-text">Mục đã có không bao giờ bị xóa hay sửa.</div></div>';
  }
  html += '<div class="admin-table-scroll"><table class="admin-vocab-table"><thead><tr><th>Ngày</th><th>Kỹ năng sẽ tạo</th><th>Trạng thái</th></tr></thead><tbody id="sch-imp-rows"></tbody></table></div>'
    + '<p class="admin-hint" id="sch-imp-summary"></p><div class="sch-warn is-red" id="sch-imp-err" hidden></div>'
    + '<div class="admin-form-actions"><button type="button" class="btn btn-outline" data-sch-imp="cancel">Hủy</button>'
    + '<button type="button" class="btn btn-primary" id="sch-imp-go" data-sch-imp="go">Tạo mục</button></div>';
  var modal = scheduleOpenImportModal(html);

  function plan() {
    var days = 0, items = 0, rows = [];
    dates.forEach(function (d) {
      var ex = existing[d], skipped = !!ex && st.mode === 'skip';
      var skills = v.days[d];
      if (!skipped) { days++; items += skills.length; }
      rows.push({ date: d, skills: skills, ex: ex, skipped: skipped });
    });
    return { days: days, items: items, rows: rows };
  }
  function paint() {
    var p = plan();
    modal.querySelector('#sch-imp-rows').innerHTML = p.rows.map(function (r) {
      var status = !r.ex ? 'Mới' : ('Đã có ' + r.ex.count + ' mục' + (r.skipped ? ' — sẽ bỏ qua' : ' — thêm vào cuối'));
      return '<tr' + (r.skipped ? ' style="opacity:.5"' : '') + '><td>' + escHtml(schDateLabel(r.date)) + '</td><td>'
        + r.skills.map(function (c) { return scheduleSkillTag(c) + ' '; }).join('')
        + '</td><td>' + escHtml(status) + '</td></tr>';
    }).join('');
    modal.querySelector('#sch-imp-summary').textContent = 'Sẽ tạo ' + p.items + ' mục cho ' + p.days + ' ngày.';
    modal.querySelector('#sch-imp-go').disabled = st.busy || p.items === 0;
  }
  paint();
  modal.addEventListener('change', function (e) {
    if (e.target.name === 'sch-imp-mode') { st.mode = e.target.value; paint(); }
  });
  modal.addEventListener('click', onClick);

  async function onClick(e) {
    var b = e.target.closest('[data-sch-imp]');
    if (!b || st.busy) return;
    if (b.dataset.schImp === 'cancel') { scheduleCloseImportModal(); return; }
    if (b.dataset.schImp !== 'go') return;
    var p = plan();
    if (!p.items) return;
    if (!confirm('Tạo ' + p.items + ' mục cho ' + p.days + ' ngày?')) return;
    var rows = [];
    p.rows.forEach(function (r) {
      if (r.skipped) return;
      var base = r.ex ? r.ex.maxSort + 1 : 0;
      r.skills.forEach(function (code, k) {
        rows.push({
          id: (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : scheduleFallbackUuid(),
          user_id: studentId, plan_date: r.date, sort_order: base + k, skill: code, target_type: 'none',
          target_unit: null, target_part: null, target_exam_id: null,
          instruction: null, extra_link_url: null, extra_link_label: null
        });
      });
    });
    st.busy = true; scheduleSaving = true; paint();
    var errBox = modal.querySelector('#sch-imp-err'); errBox.hidden = true;
    try {
      var r = await supabaseClient.from('study_plan_items').upsert(rows, { onConflict: 'id' });
      if (r.error) throw r.error;
    } catch (err) {
      console.error('Lỗi import CSV:', err);
      st.busy = false; scheduleSaving = false; paint();
      errBox.textContent = 'Không ghi được: ' + ((err && err.message) || 'lỗi không rõ') + '. Chưa có mục nào được tạo, có thể thử lại.';
      errBox.hidden = false;
      return;
    }
    scheduleSaving = false;
    scheduleCloseImportModal();
    var wk = scheduleState.weekStart, wkEnd = scheduleAddDays(wk, 6);
    var outside = rows.some(function (x) { return x.plan_date < wk || x.plan_date > wkEnd; });
    if (scheduleState.studentId === studentId) await scheduleReloadWeek();
    scheduleShowMsg('ok', ['Đã tạo ' + rows.length + ' mục' + (outside ? ' (có mục nằm ngoài tuần đang xem)' : '')], 8000);
  }
}

// ============================================================
//  TAB "TỔNG QUAN" — 4 tuần × 7 ngày, chỉ đọc DB
//  (Nút "Xem như học viên": làm sau — mục 7 câu 8.)
// ============================================================
var scheduleOvStatus = 'idle';   // idle | loading | error | ready
var scheduleOvError = '';
var scheduleOvData = { items: [], days: {}, titles: {} };
var scheduleOvToken = 0;

function scheduleOvStart() {
  if (!scheduleState.overviewStart) scheduleState.overviewStart = scheduleMondayOf(scheduleTodayVN());
  return scheduleState.overviewStart;
}

async function scheduleLoadOverview(studentId, start) {
  var to = scheduleAddDays(start, 27);
  var range = '&plan_date=gte.' + start + '&plan_date=lte.' + to;
  var uid = encodeURIComponent(studentId);
  var res = await Promise.all([
    scheduleRest('study_plan_items?select=plan_date,skill,target_type,target_unit,target_part,target_exam_id,sort_order&user_id=eq.'
      + uid + range + '&order=plan_date.asc,sort_order.asc&limit=1000'),
    scheduleRest('study_plan_days?select=plan_date,note&user_id=eq.' + uid + range)
  ]);
  var days = {};
  res[1].forEach(function (d) { if ((d.note || '').trim()) days[d.plan_date] = d.note; });
  var ids = [];
  res[0].forEach(function (it) { if (it.target_exam_id && ids.indexOf(it.target_exam_id) === -1) ids.push(it.target_exam_id); });
  var titles = {};
  if (ids.length) {
    try {
      (await scheduleRest('exams?select=id,title&id=in.(' + ids.join(',') + ')')).forEach(function (e) { titles[e.id] = e.title; });
    } catch (e) { console.error('Không tải được tên đề:', e); }
  }
  return { items: res[0], days: days, titles: titles };
}

async function scheduleOvReload() {
  var token = ++scheduleOvToken, s = scheduleState;
  if (!s.studentId) { scheduleOvStatus = 'idle'; scheduleOvRenderBody(); return; }
  scheduleOvStatus = 'loading';
  scheduleOvRenderBody();
  try {
    var data = await scheduleLoadOverview(s.studentId, scheduleOvStart());
    if (token !== scheduleOvToken) return;
    scheduleOvData = data;
    scheduleOvStatus = 'ready';
  } catch (err) {
    if (token !== scheduleOvToken) return;
    console.error('Lỗi tải tổng quan lịch học:', err);
    scheduleOvStatus = 'error';
    scheduleOvError = (err && err.message) || 'Không tải được tổng quan';
  }
  scheduleOvRenderBody();
}

function renderScheduleOverview() {
  var box = document.getElementById('schedule-tab-overview');
  if (!box) return;
  if (!box.dataset.built) {
    box.dataset.built = '1';
    box.innerHTML = '<div id="sch-ov-toolbar"></div><div id="sch-ov-body"></div>';
    box.addEventListener('click', scheduleOvOnClick);
    box.addEventListener('change', scheduleOvOnChange);
    box.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-sch-ov-date]')) { e.preventDefault(); scheduleOvOnClick(e); }
    });
  }
  scheduleOvStart();
  var go = function () { scheduleOvRenderToolbar(); scheduleOvReload(); };
  if (scheduleState.students.length) { go(); return; }
  document.getElementById('sch-ov-body').innerHTML = '<div class="empty-state">Đang tải...</div>';
  scheduleLoadStudents().then(function () {
    if (scheduleState.students.length === 1 && !scheduleState.studentId) scheduleState.studentId = scheduleState.students[0].id;
    go();
  }).catch(function (err) {
    console.error('Lỗi tải học viên:', err);
    scheduleOvStatus = 'error';
    scheduleOvError = 'Không tải được danh sách học viên';
    scheduleOvRenderBody();
  });
}

function scheduleOvRenderToolbar() {
  var el = document.getElementById('sch-ov-toolbar');
  if (!el) return;
  var start = scheduleOvStart(), end = scheduleAddDays(start, 27);
  el.innerHTML = '<div class="admin-vocab-toolbar sch-toolbar"><div class="admin-filter-group">'
    + '<select class="admin-select sch-student-select" data-sch-ov-student>' + scheduleStudentOptions() + '</select>'
    + '<button type="button" class="btn btn-outline" data-sch-ov-act="prev">◀ 4 tuần trước</button>'
    + '<span class="sch-week-label">' + escHtml(scheduleDM(start) + ' – ' + scheduleDM(end) + '/' + end.slice(0, 4)) + '</span>'
    + '<button type="button" class="btn btn-outline" data-sch-ov-act="today">Tuần này</button>'
    + '<button type="button" class="btn btn-outline" data-sch-ov-act="next">4 tuần sau ▶</button>'
    + '</div></div>';
}

function scheduleChipLabel(it) {
  var skill = SCHEDULE_SKILL_LABELS[it.skill] || it.skill || '';
  function short(name, prefix) {
    var n = String(name || '').trim(), m = /(\d+)(?!.*\d)/.exec(n);
    return m ? prefix + m[1] : n.slice(0, 8).trim();
  }
  if (it.target_type === 'vocab' && it.target_unit) {
    return skill + ' ' + short(it.target_unit, 'U') + (it.target_part ? '-' + short(it.target_part, 'P') : '');
  }
  if (it.target_type === 'exam' && it.target_exam_id) {
    var title = scheduleOvData.titles[it.target_exam_id];
    return skill + ' Đề ' + (title ? (title.length > 12 ? title.slice(0, 12) + '…' : title) : '?');
  }
  return skill;
}
function scheduleChipTitle(it) {
  var skill = SCHEDULE_SKILL_LABELS[it.skill] || it.skill || '', target;
  if (it.target_type === 'vocab' && it.target_unit) target = it.target_unit + (it.target_part ? ' · ' + it.target_part : '');
  else if (it.target_type === 'exam' && it.target_exam_id) target = 'Đề: ' + (scheduleOvData.titles[it.target_exam_id] || '(không tải được tên đề)');
  else target = 'Chưa gắn đích';
  return skill + ' — ' + target;
}

function scheduleOvRenderBody() {
  var el = document.getElementById('sch-ov-body');
  if (!el) return;
  if (scheduleOvStatus === 'error') {
    el.innerHTML = '<div class="empty-state sch-error">' + escHtml(scheduleOvError)
      + '<div><button type="button" class="btn btn-outline" data-sch-ov-act="retry">Thử lại</button></div></div>';
    return;
  }
  if (!scheduleState.studentId) { el.innerHTML = '<div class="empty-state">Chọn học viên để xem tổng quan lịch học</div>'; return; }
  if (scheduleOvStatus !== 'ready') { el.innerHTML = '<div class="empty-state">Đang tải...</div>'; return; }

  var start = scheduleOvStart(), today = scheduleTodayVN(), byDate = {};
  scheduleOvData.items.forEach(function (it) { (byDate[it.plan_date] = byDate[it.plan_date] || []).push(it); });
  var html = '<div class="sch-ov-scroll"><div class="sch-ov-grid"><div class="sch-ov-row sch-ov-headrow"><div></div>'
    + SCHEDULE_DAY_NAMES.map(function (n) { return '<div class="sch-ov-colhead">' + n + '</div>'; }).join('') + '</div>';
  for (var w = 0; w < 4; w++) {
    var ws = scheduleAddDays(start, w * 7), we = scheduleAddDays(ws, 6), has = false, cells = '';
    for (var i = 0; i < 7; i++) {
      var date = scheduleAddDays(ws, i), items = byDate[date] || [], note = scheduleOvData.days[date];
      if (items.length) has = true;
      cells += '<div class="sch-ov-cell' + (items.length ? '' : ' is-empty') + (i >= 5 ? ' is-weekend' : '')
        + (date === today ? ' is-today' : '') + '" role="button" tabindex="0" data-sch-ov-date="' + date + '" title="Mở tuần này trong Soạn lịch">'
        + '<div class="sch-ov-date">' + scheduleDM(date)
        + (note ? ' <span title="' + escHtml(note.length > 120 ? note.slice(0, 120) + '…' : note) + '">📝</span>' : '') + '</div>'
        + (items.length ? items.map(function (it) {
            return '<span class="' + scheduleSkillClass(it.skill) + ' sch-chip" title="' + escHtml(scheduleChipTitle(it)) + '">' + escHtml(scheduleChipLabel(it)) + '</span>';
          }).join('') : '<div class="sch-ov-none">Chưa có mục</div>')
        + '</div>';
    }
    html += '<div class="sch-ov-row"><div class="sch-ov-weeklabel" role="button" tabindex="0" data-sch-ov-date="' + ws + '" title="Mở tuần này trong Soạn lịch">'
      + escHtml(scheduleDM(ws) + ' – ' + scheduleDM(we))
      + '<div><span class="exam-status-badge ' + (has ? 'is-published' : 'is-draft') + '">' + (has ? 'Đã soạn' : 'Trống') + '</span></div></div>'
      + cells + '</div>';
  }
  el.innerHTML = html + '</div></div>';
}

function scheduleOvOnChange(e) {
  if (!e.target.matches('[data-sch-ov-student]')) return;
  var sel = e.target, prev = scheduleState.studentId || '';
  if (!scheduleCanLeave()) { sel.value = prev; return; }
  scheduleState.studentId = sel.value || null;
  scheduleState.extraDays = { sat: false, sun: false };
  scheduleOvReload();
}

function scheduleOvOnClick(e) {
  var s = scheduleState;
  var cell = e.target.closest('[data-sch-ov-date]');
  if (cell) {
    if (!scheduleCanLeave()) return;
    s.weekStart = scheduleMondayOf(cell.dataset.schOvDate);
    s.extraDays = { sat: false, sun: false };
    switchScheduleTab('edit');
    return;
  }
  var btn = e.target.closest('[data-sch-ov-act]');
  if (!btn) return;
  var act = btn.dataset.schOvAct;
  if (act === 'prev') s.overviewStart = scheduleAddDays(scheduleOvStart(), -28);
  else if (act === 'next') s.overviewStart = scheduleAddDays(scheduleOvStart(), 28);
  else if (act === 'today') s.overviewStart = scheduleMondayOf(scheduleTodayVN());
  else if (act !== 'retry') return;
  if (act === 'retry' && !s.students.length) { renderScheduleOverview(); return; }
  scheduleOvRenderToolbar();
  scheduleOvReload();
}

// ============================================================
//  ÁP DỤNG TUẦN CHO CẢ NHÓM CÙNG CẤP ĐỘ (hướng B)
//  Nhân bản tuần ĐÃ LƯU của học viên đang chọn thành các bản RIÊNG cho từng học viên
//  cùng cấp. Chỉ thêm, không bao giờ xóa/sửa mục cũ. Không có "lịch chung" trong DB.
//
//  Chừa chỗ cho hướng 2 (lịch chung theo cấp độ): toàn bộ logic nhóm nằm trong khối này,
//  tách thành 3 phần độc lập — (1) chọn đối tượng: scheduleCohortStudents(),
//  (2) tính dòng cần ghi: scheduleCohortBuildRows() (hàm thuần, không đụng DOM/DB),
//  (3) giao diện + ghi: scheduleOpenCohortModal(). Khi có lịch chung, thay (2)+(3) bằng
//  "ghi 1 dòng lịch chung theo cấp độ"; (1) và form soạn mục dùng lại nguyên.
// ============================================================
var SCH_COHORT_CHUNK = 400; // số dòng mục tối đa mỗi request upsert

// (1) Các học viên khác cùng cấp độ với học viên nguồn (học viên chưa có cấp độ không thuộc nhóm nào).
function scheduleCohortStudents(sourceId) {
  var src = scheduleState.students.find(function (x) { return x.id === sourceId; });
  if (!src || !isValidJlptLevel(src.jlpt_level)) return [];
  var lv = normalizeJlptLevel(src.jlpt_level);
  return scheduleState.students.filter(function (x) {
    return x.id !== sourceId && isValidJlptLevel(x.jlpt_level) && normalizeJlptLevel(x.jlpt_level) === lv;
  });
}

// Tải toàn bộ (phân trang) một truy vấn REST.
async function scheduleRestAll(path) {
  var out = [], off = 0, page = 1000;
  for (;;) {
    var rows = await scheduleRest(path + '&limit=' + page + '&offset=' + off);
    out = out.concat(rows);
    if (rows.length < page) return out;
    off += page;
  }
}

// Mục + ghi chú đã có của các học viên đích trong tuần: { uid: { items:{date:{count,maxSort}}, notes:{date:true}, total } }
async function scheduleCohortExisting(ids, from, to) {
  var q = '&user_id=in.(' + ids.map(encodeURIComponent).join(',') + ')&plan_date=gte.' + from + '&plan_date=lte.' + to;
  var res = await Promise.all([
    scheduleRestAll('study_plan_items?select=user_id,plan_date,sort_order&order=user_id.asc,plan_date.asc,sort_order.asc' + q),
    scheduleRestAll('study_plan_days?select=user_id,plan_date,note&order=user_id.asc,plan_date.asc' + q)
  ]);
  var map = {};
  ids.forEach(function (id) { map[id] = { items: {}, notes: {}, total: 0 }; });
  res[0].forEach(function (r) {
    var m = map[r.user_id]; if (!m) return;
    var e = m.items[r.plan_date] = m.items[r.plan_date] || { count: 0, maxSort: -1 };
    e.count++; m.total++; if (r.sort_order > e.maxSort) e.maxSort = r.sort_order;
  });
  res[1].forEach(function (r) { var m = map[r.user_id]; if (m && (r.note || '').trim()) m.notes[r.plan_date] = true; });
  return map;
}

// (2) Hàm thuần: dòng cần ghi cho MỘT học viên đích. mode: 'skip' | 'append'.
// Trả về { skipped, items:[], days:[] }. newId: hàm tạo id (để test/giữ id ổn định khi thử lại).
function scheduleCohortBuildRows(sourceItems, sourceDays, targetId, existing, mode, newId) {
  if (mode === 'skip' && existing.total > 0) return { skipped: true, items: [], days: [] };
  var items = [], days = [], perDate = {};
  sourceItems.slice().sort(function (a, b) {
    return a.plan_date < b.plan_date ? -1 : a.plan_date > b.plan_date ? 1 : a.sort_order - b.sort_order;
  }).forEach(function (it) {
    var d = it.plan_date, ex = existing.items[d];
    var k = perDate[d] = (d in perDate) ? perDate[d] + 1 : 0;
    var base = (mode === 'append' && ex) ? ex.maxSort + 1 : 0;
    items.push({
      id: newId(), user_id: targetId, plan_date: d, sort_order: base + k, skill: it.skill, target_type: it.target_type,
      target_unit: it.target_unit || null, target_part: it.target_part || null, target_exam_id: it.target_exam_id || null,
      instruction: it.instruction || null, extra_link_url: it.extra_link_url || null, extra_link_label: it.extra_link_label || null
    });
  });
  Object.keys(sourceDays).sort().forEach(function (d) {
    var note = (sourceDays[d].note || '').trim();
    if (note && !existing.notes[d]) days.push({ user_id: targetId, plan_date: d, note: note });
  });
  return { skipped: false, items: items, days: days };
}

// (3) Giao diện xem trước + ghi.
async function scheduleApplyToCohort() {
  var s = scheduleState;
  if (scheduleSaving || scheduleCopying || scheduleEditStatus !== 'ready' || !s.studentId) return;
  if (s.dirty) { scheduleShowMsg('error', ['Tuần này có thay đổi chưa lưu. Hãy bấm "Lưu tuần" trước khi áp dụng cho cả nhóm.']); return; }
  var src = scheduleCurrentStudent(), level = src && isValidJlptLevel(src.jlpt_level) ? normalizeJlptLevel(src.jlpt_level) : null;
  if (!level) { scheduleShowMsg('error', ['Học viên này chưa có cấp độ nên không có nhóm để áp dụng.']); return; }
  var sourceItems = scheduleClone(s.original), sourceDays = scheduleClone(s.daysOriginal);
  if (!sourceItems.length) { scheduleShowMsg('error', ['Tuần này chưa có mục nào đã lưu để áp dụng.']); return; }
  var targets = scheduleCohortStudents(s.studentId);
  if (!targets.length) { scheduleShowMsg('error', ['Không có học viên ' + level + ' nào khác trong danh sách.']); return; }
  scheduleShowMsg('', []);

  var weekStart = s.weekStart, weekEnd = scheduleAddDays(weekStart, 6), sourceId = s.studentId, existing;
  try { existing = await scheduleCohortExisting(targets.map(function (t) { return t.id; }), weekStart, weekEnd); }
  catch (err) {
    console.error(err);
    scheduleShowMsg('error', ['Không kiểm tra được lịch hiện có của nhóm: ' + ((err && err.message) || 'lỗi không rõ')]);
    return;
  }
  if (s.studentId !== sourceId || s.weekStart !== weekStart) return;

  var st = { mode: 'skip', busy: false, selected: {}, cacheKey: '', cache: null };
  targets.forEach(function (t) { st.selected[t.id] = true; });
  var anyExisting = targets.some(function (t) { return existing[t.id].total > 0; });
  var html = '<p class="admin-hint">Nhân bản tuần <strong>' + escHtml(scheduleWeekLabel(weekStart)) + '</strong> của <strong>'
    + escHtml(src.full_name || src.email || '') + '</strong> (' + sourceItems.length + ' mục) cho các học viên ' + escHtml(level)
    + '. Mỗi học viên nhận một bản riêng; sau đó sửa riêng từng người nếu cần.</p>';
  if (anyExisting) {
    html += '<div class="admin-form-group"><label>Học viên đã có mục trong tuần này:</label>'
      + '<label class="sch-check"><input type="radio" name="sch-co-mode" value="skip" checked> Bỏ qua học viên đó (mặc định)</label>'
      + '<label class="sch-check"><input type="radio" name="sch-co-mode" value="append"> Thêm vào cuối ngày</label></div>';
  }
  html += '<div class="admin-table-scroll"><table class="admin-vocab-table"><thead><tr><th><input type="checkbox" id="sch-co-all" checked></th><th>Học viên</th><th>Trạng thái</th></tr></thead><tbody id="sch-co-rows"></tbody></table></div>'
    + '<p class="admin-hint">Mục đã có không bao giờ bị xóa hay sửa.</p><p class="admin-hint" id="sch-co-summary"></p>'
    + '<div class="sch-warn is-red" id="sch-co-err" hidden></div>'
    + '<div class="admin-form-actions"><button type="button" class="btn btn-outline" data-sch-imp="cancel">Hủy</button>'
    + '<button type="button" class="btn btn-primary" id="sch-co-go" data-sch-imp="go">Áp dụng</button></div>';
  var modal = scheduleOpenImportModal(html, 'Áp dụng tuần cho cả nhóm ' + level);

  function chosen() { return targets.filter(function (t) { return st.selected[t.id]; }); }
  function newId() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : scheduleFallbackUuid(); }
  // Id được giữ ổn định khi thử lại cùng lựa chọn → ghi lại là idempotent (không nhân đôi mục).
  function plan() {
    var key = st.mode + '|' + chosen().map(function (t) { return t.id; }).join(',');
    if (st.cacheKey !== key) {
      st.cacheKey = key;
      st.cache = chosen().map(function (t) {
        return { t: t, r: scheduleCohortBuildRows(sourceItems, sourceDays, t.id, existing[t.id], st.mode, newId) };
      });
    }
    return st.cache;
  }
  function paint() {
    modal.querySelector('#sch-co-rows').innerHTML = targets.map(function (t) {
      var ex = existing[t.id], status = ex.total ? 'Đã có ' + ex.total + ' mục' + (st.mode === 'skip' ? ' — sẽ bỏ qua' : ' — thêm vào cuối') : 'Chưa có mục';
      return '<tr><td><input type="checkbox" data-sch-co-id="' + escHtml(t.id) + '"' + (st.selected[t.id] ? ' checked' : '') + '></td><td>'
        + escHtml((t.full_name || '(chưa có tên)') + ' (' + (t.email || '') + ')') + '</td><td>' + escHtml(status) + '</td></tr>';
    }).join('');
    var p = plan(), items = 0, studs = 0;
    p.forEach(function (x) { if (!x.r.skipped) { studs++; items += x.r.items.length; } });
    modal.querySelector('#sch-co-summary').textContent = 'Sẽ tạo ' + items + ' mục cho ' + studs + ' học viên'
      + (p.length - studs ? ' (bỏ qua ' + (p.length - studs) + ' học viên đã có mục)' : '') + '.';
    modal.querySelector('#sch-co-go').disabled = st.busy || items === 0;
    modal.querySelector('#sch-co-all').checked = chosen().length === targets.length;
  }
  paint();
  modal.addEventListener('change', function (e) {
    if (st.busy) return;
    if (e.target.name === 'sch-co-mode') st.mode = e.target.value;
    else if (e.target.id === 'sch-co-all') targets.forEach(function (t) { st.selected[t.id] = e.target.checked; });
    else if (e.target.dataset.schCoId) st.selected[e.target.dataset.schCoId] = e.target.checked;
    else return;
    paint();
  });
  modal.addEventListener('click', async function (e) {
    var b = e.target.closest('[data-sch-imp]');
    if (!b || st.busy) return;
    if (b.dataset.schImp === 'cancel') { scheduleCloseImportModal(); return; }
    if (b.dataset.schImp !== 'go') return;
    var p = plan(), itemRows = [], dayRows = [], studs = 0;
    p.forEach(function (x) { if (!x.r.skipped) { studs++; itemRows = itemRows.concat(x.r.items); dayRows = dayRows.concat(x.r.days); } });
    if (!itemRows.length) return;
    if (!confirm('Tạo ' + itemRows.length + ' mục cho ' + studs + ' học viên ' + level + '?')) return;
    st.busy = true; scheduleSaving = true; paint();
    var errBox = modal.querySelector('#sch-co-err'); errBox.hidden = true;
    var written = 0;
    try {
      for (var i = 0; i < itemRows.length; i += SCH_COHORT_CHUNK) {
        var chunk = itemRows.slice(i, i + SCH_COHORT_CHUNK);
        var r = await supabaseClient.from('study_plan_items').upsert(chunk, { onConflict: 'id' });
        if (r.error) throw r.error;
        written += chunk.length;
      }
      if (dayRows.length) {
        var r2 = await supabaseClient.from('study_plan_days').upsert(dayRows, { onConflict: 'user_id,plan_date' });
        if (r2.error) throw r2.error;
      }
    } catch (err) {
      console.error('Lỗi áp dụng cho nhóm:', err);
      st.busy = false; scheduleSaving = false; paint();
      errBox.textContent = 'Lỗi: ' + ((err && err.message) || 'không rõ') + '. Đã ghi ' + written + '/' + itemRows.length
        + ' mục. Bấm "Áp dụng" để thử lại (không bị nhân đôi mục).';
      errBox.hidden = false;
      return;
    }
    scheduleSaving = false;
    scheduleCloseImportModal();
    scheduleRenderToolbar();
    scheduleShowMsg('ok', ['Đã tạo ' + itemRows.length + ' mục cho ' + studs + ' học viên ' + level], 8000);
  });
}

// ============================================================
//  TAB "THEO DÕI TIẾN ĐỘ" (L4) — khung; dữ liệu thật làm ở bước sau
// ============================================================
function renderScheduleProgress() {
  var box = document.getElementById('schedule-tab-progress');
  if (!box) return;
  if (!box.dataset.built) {
    box.dataset.built = '1';
    box.innerHTML = '<div id="sprog-toolbar"></div><div id="sprog-body"></div>';
    box.addEventListener('click', scheduleProgressOnClick);
    box.addEventListener('change', scheduleProgressOnChange);
    box.addEventListener('input', scheduleProgressOnInput);
  }
  // Còn ghi chú chưa lưu thì giữ nguyên, không tải lại.
  if (scheduleState.dirty && Object.keys(scheduleProgressState.notesEdits).length) return;
  if (!scheduleProgressState.weekStart) scheduleProgressState.weekStart = scheduleMondayOf(scheduleTodayVN());
  scheduleProgressReload();
}

// ── Dữ liệu tuần ──
// Items kèm tiến độ (embed). PostgREST không nhận ra quan hệ (300/400) → đọc 2 truy vấn rồi ghép.
async function scheduleLoadProgressItems(uid, range) {
  var itemsQ = 'study_plan_items?select=*';
  var tail = '&user_id=eq.' + uid + range + '&order=plan_date.asc,sort_order.asc';
  try {
    return await scheduleRest(itemsQ + ',study_plan_progress(item_id,completed_at,completed_by)' + tail);
  } catch (err) {
    if (!/\((300|400)\)/.test((err && err.message) || '')) throw err;
  }
  var items = await scheduleRest(itemsQ + tail);
  if (!items.length) return items;
  var rows = await scheduleRest('study_plan_progress?select=item_id,completed_at,completed_by&user_id=eq.' + uid
    + '&item_id=in.(' + items.map(function (it) { return encodeURIComponent(it.id); }).join(',') + ')');
  var byItem = {};
  rows.forEach(function (r) { byItem[r.item_id] = r; });
  items.forEach(function (it) { it.study_plan_progress = byItem[it.id] || null; });
  return items;
}

async function scheduleLoadProgressWeek(userId, weekStart) {
  var uid = encodeURIComponent(userId);
  var range = '&plan_date=gte.' + weekStart + '&plan_date=lte.' + scheduleAddDays(weekStart, 6);
  var res = await Promise.all([
    scheduleLoadProgressItems(uid, range),
    scheduleRest('study_plan_days?select=plan_date,note&user_id=eq.' + uid + range),
    scheduleRest('study_plan_links?select=id,plan_date,url,created_at,seen_by_admin_at&user_id=eq.' + uid + range + '&order=created_at.asc')
  ]);
  var raw = { weekStart: weekStart, items: res[0], days: {}, links: res[2], attemptsByExam: {}, examsById: {} };
  res[1].forEach(function (d) { raw.days[d.plan_date] = { note: d.note || '' }; });

  var seen = {}, ids = [];
  raw.items.forEach(function (it) {
    if (it.target_type !== 'exam' || !it.target_exam_id || seen[it.target_exam_id]) return;
    seen[it.target_exam_id] = true;
    ids.push(encodeURIComponent(it.target_exam_id));
  });
  if (!ids.length) return raw;

  var list = ids.join(',');
  var res2 = await Promise.all([
    scheduleRest('exam_attempts?select=id,exam_id,attempt_number,status,submitted_at,total_score,total_possible&user_id=eq.' + uid
      + '&exam_id=in.(' + list + ')&order=attempt_number.desc'),
    scheduleRest('exams?select=id,title,pass_threshold_pct&id=in.(' + list + ')')
  ]);
  res2[0].forEach(function (a) { (raw.attemptsByExam[a.exam_id] = raw.attemptsByExam[a.exam_id] || []).push(a); });
  res2[1].forEach(function (e) { raw.examsById[e.id] = e; });
  return raw;
}

// ── Mô hình (hàm thuần: không DOM, không mạng) ──
// Ngày theo giờ VN ('YYYY-MM-DD') của một mốc thời gian ISO; rỗng/sai → ''.
function scheduleVnDate(iso) {
  var d = iso ? new Date(iso) : null;
  if (!d || isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(d);
}

function scheduleProgressLabel(it, examsById) {
  if (it.target_type === 'vocab' && it.target_unit) {
    return 'Unit ' + String(it.target_unit).replace(/^unit\s*/i, '')
      + (it.target_part ? ' · Part ' + String(it.target_part).replace(/^part\s*/i, '') : '');
  }
  if (it.target_type === 'exam') {
    var ex = it.target_exam_id && examsById[it.target_exam_id];
    return (ex && ex.title) || '(đề không tìm thấy)';
  }
  var ins = String(it.instruction || '').trim().replace(/\s+/g, ' ');
  if (!ins) return 'Chưa gắn đích';
  return ins.length > 60 ? ins.slice(0, 59) + '…' : ins;
}

// Trạng thái làm đề của một mục, từ mọi lượt làm của đề đó.
function scheduleProgressExam(attempts, planDate) {
  var running = null, latest = null;
  attempts.forEach(function (a) {
    if (a.status === 'in_progress') {
      if (!running || a.attempt_number > running.attempt_number) running = a;
    } else if (!latest || a.attempt_number > latest.attempt_number) latest = a;
  });
  var cur = running || latest;
  var submittedOn = latest ? scheduleVnDate(latest.submitted_at) : '';
  return {
    state: running ? 'in_progress' : latest ? 'submitted' : 'none',
    attemptNo: cur ? cur.attempt_number : null,
    pct: !running && latest && latest.total_possible > 0 ? Math.round(latest.total_score * 100 / latest.total_possible) : null,
    status: cur ? cur.status : null,
    latestSubmittedId: latest ? latest.id : null,
    beforePlan: !!submittedOn && submittedOn < planDate
  };
}

function scheduleBuildProgressModel(raw, today) {
  var weekStart = raw.weekStart || scheduleMondayOf(today);
  var model = { weekDone: 0, weekTotal: 0, weekPct: 0, weekOverdue: 0, newLinkCount: 0, days: [] };
  for (var i = 0; i < 7; i++) {
    var date = scheduleAddDays(weekStart, i);
    var day = {
      date: date, isToday: date === today, items: [],
      links: raw.links.filter(function (l) { return l.plan_date === date; }),
      note: (raw.days[date] && raw.days[date].note) || '', hasNoteRow: !!raw.days[date],
      done: 0, total: 0, hasOverdue: false, hasNewLink: false
    };
    raw.items.filter(function (it) { return it.plan_date === date; })
      .sort(function (a, b) { return a.sort_order - b.sort_order; })
      .forEach(function (it) {
        // Embed trả mảng hoặc object tùy ràng buộc unique trên item_id.
        var p = it.study_plan_progress;
        if (Array.isArray(p)) p = p[0];
        var isExam = it.target_type === 'exam';
        var deleted = isExam && !it.target_exam_id;
        var exam = isExam && !deleted ? scheduleProgressExam(raw.attemptsByExam[it.target_exam_id] || [], date) : null;
        var done = !!p || !!(exam && exam.latestSubmittedId);
        var overdue = !done && date < today;
        day.items.push({
          id: it.id, skill: it.skill, targetType: it.target_type, label: scheduleProgressLabel(it, raw.examsById),
          done: done, overdue: overdue,
          progress: p ? { completed_at: p.completed_at, completed_by: p.completed_by } : null,
          exam: exam, examDeleted: deleted
        });
        day.total++;
        if (done) day.done++;
        if (overdue) { day.hasOverdue = true; model.weekOverdue++; }
      });
    day.links.forEach(function (l) { if (!l.seen_by_admin_at) { day.hasNewLink = true; model.newLinkCount++; } });
    model.weekDone += day.done;
    model.weekTotal += day.total;
    model.days.push(day);
  }
  model.weekPct = model.weekTotal ? Math.round(model.weekDone * 100 / model.weekTotal) : 0;
  return model;
}

// Chạy tay trong Console: schProgressSelfTest()
function schProgressSelfTest() {
  function item(id, date, extra) {
    return Object.assign({ id: id, plan_date: date, sort_order: 0, skill: 'vocab', target_type: 'none', target_exam_id: null, study_plan_progress: null }, extra);
  }
  var model = scheduleBuildProgressModel({
    weekStart: '2026-12-28',
    items: [
      item('tick', '2026-12-28', { study_plan_progress: [{ completed_at: '2026-12-28T10:00:00Z', completed_by: 'u' }] }),
      item('running', '2026-12-28', { sort_order: 1, target_type: 'exam', target_exam_id: 'e2' }),
      item('submitted', '2026-12-29', { target_type: 'exam', target_exam_id: 'e1' }),
      item('late', '2026-12-29', { sort_order: 1 })
    ],
    days: {}, links: [],
    attemptsByExam: {
      e1: [{ id: 'a1', attempt_number: 1, status: 'submitted', submitted_at: '2026-12-29T03:00:00Z', total_score: 8, total_possible: 10 }],
      e2: [{ id: 'a2', attempt_number: 1, status: 'in_progress', submitted_at: null }]
    },
    examsById: {}
  }, '2026-12-31');
  var mon = model.days[0].items, tue = model.days[1].items, failed = [];
  function check(name, ok) { if (!ok) failed.push(name); }
  check('tick tay = done', mon[0].done);
  check('đề đang làm = chưa xong và trễ', !mon[1].done && mon[1].overdue && mon[1].exam.state === 'in_progress');
  check('đề đã nộp = done, 80%', tue[0].done && tue[0].exam.pct === 80);
  check('không tick, ngày đã qua = trễ', !tue[1].done && tue[1].overdue);
  check('weekDone', model.weekDone === 2);
  check('weekTotal', model.weekTotal === 4);
  check('weekOverdue', model.weekOverdue === 2);
  console.log(failed.length ? 'schProgressSelfTest LỖI: ' + failed.join('; ') : 'schProgressSelfTest: OK');
  return !failed.length;
}

async function scheduleProgressReload() {
  var p = scheduleProgressState, token = ++p.token;
  p.error = '';
  p.model = null;
  p.newLinkIds = {};
  p.notesEdits = {}; // chỉ tới đây khi không còn gì chưa lưu, hoặc người dùng đã đồng ý bỏ
  p.noteStatus = {};
  p.noteSaving = {};
  try {
    if (!scheduleState.students.length) {
      p.status = 'loading';
      scheduleProgressRenderToolbar();
      scheduleProgressRenderBody();
      await scheduleLoadStudents();
      if (token !== p.token) return;
      if (scheduleState.students.length === 1 && !scheduleState.studentId) scheduleState.studentId = scheduleState.students[0].id;
    }
    if (scheduleState.studentId) {
      p.status = 'loading';
      scheduleProgressRenderToolbar();
      scheduleProgressRenderBody();
      var raw = await scheduleLoadProgressWeek(scheduleState.studentId, p.weekStart);
      if (token !== p.token) return;
      p.model = scheduleBuildProgressModel(raw, scheduleTodayVN());
      // Chụp lại link chưa xem để nhãn "Link mới" còn hiện sau khi đánh dấu đã xem.
      p.newLinkIds = {};
      raw.links.forEach(function (l) { if (!l.seen_by_admin_at) p.newLinkIds[l.id] = true; });
      p.status = 'ready';
    } else {
      p.status = 'idle';
    }
  } catch (err) {
    if (token !== p.token) return;
    console.error('Lỗi tải tiến độ:', err);
    p.status = 'error';
    p.error = (err && err.message) || 'Không tải được tiến độ';
  }
  scheduleProgressRenderToolbar();
  scheduleProgressRenderBody();
  var loaded = p.status === 'ready' && !!p.model;
  scheduleMarkLinksSeen(token).then(function () { if (loaded) scheduleRefreshBadge(); });
}

function scheduleProgressRenderToolbar() {
  var el = document.getElementById('sprog-toolbar');
  if (!el) return;
  el.innerHTML = '<div class="admin-vocab-toolbar sch-toolbar"><div class="admin-filter-group">'
    + '<select class="admin-select sch-student-select" data-sprog-student>' + scheduleStudentOptions() + '</select>'
    + '<button type="button" class="btn btn-outline" data-sprog-act="prev">◀ Tuần trước</button>'
    + '<span class="sch-week-label">' + escHtml(scheduleWeekLabel(scheduleProgressState.weekStart)) + '</span>'
    + '<button type="button" class="btn btn-outline" data-sprog-act="next">Tuần sau ▶</button>'
    + '<button type="button" class="btn btn-outline" data-sprog-act="today">Tuần này</button>'
    + '</div><div class="admin-toolbar-actions">'
    + '<button type="button" class="btn btn-outline" data-sprog-act="refresh">Làm mới</button>'
    + '</div></div>';
}

function scheduleProgressRenderBody() {
  var el = document.getElementById('sprog-body');
  if (!el) return;
  var p = scheduleProgressState;
  if (p.status === 'error') {
    el.innerHTML = '<div class="empty-state sch-error">' + escHtml(p.error)
      + '<div><button type="button" class="btn btn-outline" data-sprog-act="retry">Thử lại</button></div></div>';
  } else if (p.status === 'loading') {
    el.innerHTML = '<div class="empty-state">Đang tải...</div>';
  } else if (!scheduleState.studentId) {
    el.innerHTML = '<div class="empty-state">Chọn học viên để xem tiến độ</div>';
  } else {
    scheduleRenderProgressBody();
  }
}

// ── Vẽ tuần / ngày / mục ──
// 'HH:mm dd/MM' theo giờ VN; rỗng/sai → ''.
function scheduleVnDateTime(iso) {
  var date = scheduleVnDate(iso);
  if (!date) return '';
  var time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
  return time + ' ' + date.slice(8, 10) + '/' + date.slice(5, 7);
}

function scheduleProgressTag(kind, text) {
  return '<span class="sch-tag sch-tag-' + kind + '">' + escHtml(text) + '</span>';
}

function scheduleProgressItemStatus(it) {
  var p = it.progress, exam = it.exam, parts = [];
  var ticked = p ? 'Học viên tick lúc ' + scheduleVnDateTime(p.completed_at) : '';
  if (it.examDeleted) {
    parts.push('<span>Đề đã bị xóa</span>');
    if (p) parts.push('<span>' + escHtml(ticked) + '</span>');
  } else if (exam && exam.state === 'in_progress') {
    parts.push('<span>' + escHtml('Đang làm dở (lần ' + exam.attemptNo + ')') + '</span>');
  } else if (exam && exam.state === 'submitted') {
    var result = exam.status === 'passed' ? 'Đạt' : exam.status === 'needs_retry' ? 'Cần làm lại' : 'Đã nộp bài';
    parts.push('<span>' + escHtml(exam.pct === null ? 'Đã nộp' : 'Đã nộp — ' + exam.pct + '%') + '</span>');
    parts.push(scheduleProgressTag(exam.status === 'passed' ? 'ok' : exam.status === 'needs_retry' ? 'warn' : 'info', result));
  } else if (p) {
    parts.push('<span>' + escHtml(ticked) + '</span>');
  } else {
    parts.push('<span>' + (exam ? 'Chưa làm' : 'Chưa tick') + '</span>');
  }
  if (it.overdue) parts.push(scheduleProgressTag('late', 'Trễ'));
  if (exam && p && p.completed_by === 'auto') parts.push(scheduleProgressTag('info', 'tự động'));
  if (exam && exam.beforePlan) parts.push(scheduleProgressTag('info', 'Làm trước ngày kế hoạch'));
  if (exam && exam.state === 'submitted') {
    parts.push('<button type="button" class="btn btn-outline sch-day-btn" data-sprog-act="view-result" data-attempt-id="'
      + escHtml(String(exam.latestSubmittedId)) + '">Xem kết quả</button>');
  }
  return parts.join('');
}

function scheduleProgressItemHtml(it) {
  var skill = SCHEDULE_SKILL_LABELS[it.skill] || it.skill || '';
  return '<li class="sch-pitem">'
    + '<span class="sch-tick' + (it.done ? ' is-done' : '') + '" role="img" aria-label="' + (it.done ? 'Đã xong' : 'Chưa xong') + '">' + (it.done ? '✓' : '') + '</span>'
    + '<div class="sch-pitem-main"><div class="sch-pitem-name">' + escHtml(skill + ' — ' + it.label) + '</div>'
    + '<div class="sch-pitem-status">' + scheduleProgressItemStatus(it) + '</div></div></li>';
}

// ── Link học viên gửi ──
// hostname đầy đủ + pathname, cắt phần đường dẫn cho tổng ~50 ký tự.
function scheduleShortUrl(url) {
  var u;
  try { u = new URL(url); } catch (err) { return String(url); }
  if (!u.hostname) return String(url);
  var path = u.pathname === '/' ? '' : u.pathname;
  var room = Math.max(50 - u.hostname.length, 0);
  return u.hostname + (path.length > room ? path.slice(0, room) + '…' : path);
}

function scheduleProgressLinkHtml(link) {
  var url = String(link.url || ''), parsed = null;
  try { parsed = new URL(url); } catch (err) { /* không phải URL: hiện văn bản thường */ }
  var body;
  if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    // href dùng bản đã chuẩn hóa (dấu nháy được mã hóa); title thay thêm '"' để không thoát khỏi thuộc tính.
    body = '<a href="' + escHtml(parsed.href) + '" target="_blank" rel="noopener noreferrer" title="'
      + escHtml(url).replace(/"/g, '&quot;') + '">' + escHtml(scheduleShortUrl(url)) + '</a>';
  } else {
    body = '<span>' + escHtml(url) + '</span>';
  }
  var sent = scheduleVnDateTime(link.created_at).split(' '); // ['HH:mm', 'dd/MM']
  return '<div class="sch-item-link">'
    + (scheduleProgressState.newLinkIds[link.id] ? scheduleProgressTag('warn', 'Link mới') + ' ' : '')
    + body + (sent.length === 2 ? ' · ' + escHtml(sent[1] + ' ' + sent[0]) : '') + '</div>';
}

function scheduleProgressLinksHtml(links) {
  if (!links.length) return '';
  return '<strong>Link học viên gửi (' + links.length + ')</strong>' + links.map(scheduleProgressLinkHtml).join('');
}

// Đánh dấu đã xem các link đang hiển thị. Chỉ ghi cột seen_by_admin_at; lỗi thì chỉ log.
async function scheduleMarkLinksSeen(token) {
  var p = scheduleProgressState, model = p.model, userId = scheduleState.studentId;
  var section = document.getElementById('section-schedule');
  if (token !== p.token || p.status !== 'ready' || scheduleState.tab !== 'progress') return;
  if (section && !section.classList.contains('active')) return; // đã sang mục khác của trang admin
  if (!model) return;
  var unseen = [];
  model.days.forEach(function (d) {
    d.links.forEach(function (l) { if (l.seen_by_admin_at == null) unseen.push(l); });
  });
  if (!unseen.length) return;
  var seenAt = new Date().toISOString();
  try {
    var r = await supabaseClient.from('study_plan_links').update({ seen_by_admin_at: seenAt })
      .in('id', unseen.map(function (l) { return l.id; }));
    if (r.error) throw r.error;
  } catch (err) {
    console.error('Lỗi đánh dấu link đã xem:', err);
    return;
  }
  unseen.forEach(function (l) { l.seen_by_admin_at = seenAt; });
  if (typeof scheduleAdjustBadge === 'function') scheduleAdjustBadge(userId, -unseen.length);
}

// ── Ghi chú ngày ──
function scheduleProgressNoteHtml(day) {
  var p = scheduleProgressState, date = day.date;
  var value = date in p.notesEdits ? p.notesEdits[date] : day.note;
  // '\n' ngay sau thẻ mở bị trình duyệt bỏ qua, nhờ vậy giữ được dòng trống đầu ghi chú.
  return '<textarea class="admin-select sch-textarea" style="width:100%;box-sizing:border-box;padding:4px 8px;font-size:12px;margin-top:4px" data-sprog-note rows="2" placeholder="Ghi chú (tùy chọn)" aria-label="Ghi chú ngày">\n'
    + escHtml(value) + '</textarea>'
    + '<button type="button" class="btn btn-outline sch-day-btn" data-sprog-act="save-note"' + (p.noteSaving[date] ? ' disabled' : '') + '>Lưu ghi chú</button> '
    + '<small data-sprog-note-status role="status">' + escHtml(p.noteStatus[date] || '') + '</small>';
}

function scheduleProgressDay(date) {
  var m = scheduleProgressState.model;
  return (m && m.days.find(function (d) { return d.date === date; })) || null;
}

function scheduleProgressUpdateNoteUi(date) {
  var box = document.querySelector('.sprog-note[data-date="' + date + '"]');
  if (!box) return;
  var p = scheduleProgressState;
  box.querySelector('[data-sprog-note-status]').textContent = p.noteStatus[date] || '';
  box.querySelector('[data-sprog-act="save-note"]').disabled = !!p.noteSaving[date];
}

function scheduleProgressTrackNote(date, text) {
  var p = scheduleProgressState, day = scheduleProgressDay(date);
  if (!day) return;
  if (text !== day.note) p.notesEdits[date] = text;
  else delete p.notesEdits[date];
  scheduleState.dirty = Object.keys(p.notesEdits).length > 0;
}

function scheduleProgressOnInput(e) {
  if (!e.target.matches('[data-sprog-note]')) return;
  var date = e.target.closest('.sprog-note').dataset.date;
  scheduleProgressTrackNote(date, e.target.value);
  delete scheduleProgressState.noteStatus[date];
  scheduleProgressUpdateNoteUi(date);
}

async function scheduleSaveDayNote(date) {
  var p = scheduleProgressState, model = p.model, day = scheduleProgressDay(date);
  if (!day || p.noteSaving[date]) return;
  var sent = date in p.notesEdits ? p.notesEdits[date] : day.note;
  var note = sent.trim() || null;
  if (!day.hasNoteRow && !note) {
    p.noteStatus[date] = 'Không có gì để lưu';
    scheduleProgressUpdateNoteUi(date);
    return;
  }
  var userId = scheduleState.studentId, saving = p.noteSaving;
  saving[date] = true;
  delete p.noteStatus[date];
  scheduleProgressUpdateNoteUi(date);
  var failed = null;
  try {
    var r = await supabaseClient.from('study_plan_days')
      .upsert({ user_id: userId, plan_date: date, note: note }, { onConflict: 'user_id,plan_date' });
    failed = r.error;
  } catch (err) {
    failed = err;
  }
  delete saving[date];
  if (failed) console.error('Lỗi lưu ghi chú:', failed);
  if (p.model !== model) return; // đã đổi tuần/học viên hoặc tải lại trong lúc lưu
  if (failed) {
    p.noteStatus[date] = 'Lỗi lưu';
  } else {
    day.note = note || '';
    day.hasNoteRow = true;
    var el = document.querySelector('.sprog-note[data-date="' + date + '"] [data-sprog-note]');
    var now = date in p.notesEdits ? p.notesEdits[date] : sent;
    if (now === sent) { // không gõ thêm trong lúc lưu
      delete p.notesEdits[date];
      if (el) el.value = day.note;
      p.noteStatus[date] = 'Đã lưu';
    } else {
      scheduleProgressTrackNote(date, now);
    }
    scheduleState.dirty = Object.keys(p.notesEdits).length > 0;
  }
  scheduleProgressUpdateNoteUi(date);
}

function scheduleProgressDayHtml(day, idx) {
  var newLink = day.links.some(function (l) { return scheduleProgressState.newLinkIds[l.id]; });
  return '<div class="sch-day sch-pday' + (day.isToday ? ' is-today' : '') + '">'
    + '<div class="sch-pday-head"><strong>' + escHtml(SCHEDULE_DAY_NAMES[idx] + ' ' + scheduleDM(day.date)) + '</strong>'
    + (day.isToday ? scheduleProgressTag('info', 'Hôm nay') : '')
    + (day.hasOverdue ? scheduleProgressTag('late', 'Có mục trễ') : '')
    + (newLink ? scheduleProgressTag('warn', 'Link mới') : '')
    + (day.total ? '<span class="sch-pday-count">' + day.done + '/' + day.total + '</span>' : '')
    + '</div>'
    + (day.items.length ? '<ul class="sch-pitems">' + day.items.map(scheduleProgressItemHtml).join('') + '</ul>'
      : '<div class="sch-day-empty">Chưa có mục</div>')
    + '<div class="sprog-links" data-date="' + day.date + '">' + scheduleProgressLinksHtml(day.links) + '</div>'
    + '<div class="sprog-note" data-date="' + day.date + '">' + scheduleProgressNoteHtml(day) + '</div>'
    + '</div>';
}

function scheduleRenderProgressBody() {
  var el = document.getElementById('sprog-body');
  var m = scheduleProgressState.model;
  if (!el || !m) return;
  var empty = !m.weekTotal;
  var newLinks = m.newLinkCount ? scheduleProgressTag('warn', m.newLinkCount + ' link mới') : '';
  var head = empty
    ? '<div class="empty-state">Tuần này chưa có lịch cho học viên này.<div>Soạn lịch ở tab Soạn lịch</div>' + newLinks + '</div>'
    : '<div class="sch-summary"><div class="sch-summary-line">'
      + '<strong>Tiến độ tuần: ' + m.weekDone + '/' + m.weekTotal + ' mục (' + m.weekPct + '%)</strong>'
      + '<span class="sch-summary-late' + (m.weekOverdue ? ' is-late' : '') + '">' + m.weekOverdue + ' mục trễ</span>'
      + newLinks + '</div>'
      + '<div class="sch-bar" role="progressbar" aria-label="Tiến độ tuần" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + m.weekPct + '">'
      + '<div class="sch-bar-fill" style="width:' + m.weekPct + '%"></div></div></div>';
  // Tuần trống vẫn giữ các ngày có link/ghi chú để không giấu nội dung của học viên.
  var days = m.days.filter(function (d) {
    var hasContent = d.items.length || d.links.length || d.note.trim();
    return hasContent || (!empty && m.days.indexOf(d) < 5);
  });
  el.innerHTML = head + days.map(function (d) { return scheduleProgressDayHtml(d, m.days.indexOf(d)); }).join('');
}

function scheduleProgressOnChange(e) {
  if (!e.target.matches('[data-sprog-student]')) return;
  var sel = e.target, prev = scheduleState.studentId || '';
  if (!scheduleCanLeave()) { sel.value = prev; return; }
  scheduleState.studentId = sel.value || null;
  scheduleState.extraDays = { sat: false, sun: false };
  scheduleProgressReload();
}

// ── Xem kết quả chi tiết (dùng màn có sẵn trong admin/results.js) ──
var scheduleOpeningResult = false;

// Khác null khi màn chi tiết được mở từ Lịch học: "Quay lại" sẽ về tab Theo dõi tiến độ.
var scheduleReturnFromResult = null;
var scheduleReturnHooked = false;

// Bọc showResultListView() của results.js một lần (nút "Quay lại" gọi nó qua closeResultDetail()).
function scheduleHookResultBack() {
  if (scheduleReturnHooked) return;
  scheduleReturnHooked = true;
  var orig = window.showResultListView;
  window.showResultListView = function () {
    var r = scheduleReturnFromResult;
    scheduleReturnFromResult = null;
    var result = orig.apply(this, arguments); // vẫn dừng audio và trả mục Kết quả về danh sách
    if (r) {
      scheduleState.tab = r.tab;
      scheduleState.studentId = r.studentId;
      scheduleProgressState.weekStart = r.weekStart;
      switchAdminSection('schedule'); // loadScheduleSection() mở lại đúng tab và tải lại
    }
    return result;
  };
  // Người dùng tự đi mục khác bằng thanh điều hướng thì bỏ cờ (chạy ở pha capture, trước switchAdminSection).
  document.addEventListener('click', function (e) {
    if (e.target.closest('.admin-nav-item')) scheduleReturnFromResult = null;
  }, true);
}

async function scheduleOpenAttemptResult(attemptId) {
  if (scheduleOpeningResult || !attemptId) return;
  if (scheduleState.dirty && !scheduleCanLeave()) return; // ghi chú chưa lưu
  scheduleOpeningResult = true;
  scheduleReturnFromResult = null; // cờ của lần xem trước, tránh bị đẩy về ngay khi mục Kết quả nạp lại
  try {
    // Nạp fragment TRƯỚC khi chuyển mục: nếu không, loadResultsSection() và hàm này cùng nạp một lúc,
    // và showResultListView() của nó có thể đè lên màn chi tiết.
    await ensureResultsFragmentLoaded();
    if (!resultsFragmentLoaded) throw new Error('Chưa nạp được giao diện kết quả thi');
    switchAdminSection('results');
    // Chờ loadResultsSection() gọi xong showResultListView() rồi mới mở chi tiết.
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    resultDetailState.attempt = null;
    // Đặt cờ SAU khi loadResultsSection() đã gọi showResultListView(), nếu không sẽ bị đẩy về ngay.
    scheduleHookResultBack();
    scheduleReturnFromResult = { tab: 'progress', studentId: scheduleState.studentId, weekStart: scheduleProgressState.weekStart };
    await openResultDetail(attemptId);
    // openResultDetail tự bắt lỗi, không ném ra: không có attempt nghĩa là tải thất bại.
    if (!resultDetailState.attempt) throw new Error('Không tải được bài làm ' + attemptId);
  } catch (err) {
    console.error('Lỗi mở kết quả chi tiết:', err);
    scheduleReturnFromResult = null; // lỗi thì ở lại mục Kết quả như thông báo
    if (typeof showResultListView === 'function') showResultListView();
    alert('Không mở được kết quả chi tiết. Mở trong mục Kết quả thi.');
  } finally {
    scheduleOpeningResult = false;
  }
}

function scheduleProgressOnClick(e) {
  var btn = e.target.closest('[data-sprog-act]');
  if (!btn) return;
  var act = btn.dataset.sprogAct, p = scheduleProgressState;
  if (act === 'view-result') {
    scheduleOpenAttemptResult(btn.dataset.attemptId);
    return;
  }
  if (act === 'prev' || act === 'next' || act === 'today') {
    if (!scheduleCanLeave()) return;
    p.weekStart = act === 'today' ? scheduleMondayOf(scheduleTodayVN())
      : scheduleAddDays(p.weekStart, act === 'prev' ? -7 : 7);
  } else if (act === 'save-note') {
    scheduleSaveDayNote(btn.closest('.sprog-note').dataset.date);
    return;
  } else if (act === 'refresh') {
    if (!scheduleCanLeave()) return;
  } else if (act !== 'retry') return;
  scheduleProgressReload();
}

// ── Sự kiện ──
function scheduleOnEditChange(e) {
  if (scheduleSaving || scheduleCopying) { if (e.target.matches('[data-sch-student]')) e.target.value = scheduleState.studentId || ''; return; }
  if (e.target.matches('[data-sch-lower]')) { scheduleToggleLower(e.target.checked); return; }
  if (e.target.tagName === 'SELECT' && e.target.dataset.f) { scheduleOnSelectChange(e.target); return; }
  if (!e.target.matches('[data-sch-student]')) return;
  var sel = e.target, prev = scheduleState.studentId || '';
  if (!scheduleCanLeave()) { sel.value = prev; return; }
  scheduleState.studentId = sel.value || null;
  scheduleState.extraDays = { sat: false, sun: false };
  scheduleReloadWeek().then(scheduleRenderToolbar);
}

function scheduleOnEditClick(e) {
  var btn = e.target.closest('[data-sch-act]');
  if (!btn || btn.disabled || scheduleSaving || scheduleCopying) return;
  var act = btn.dataset.schAct, s = scheduleState;
  if (act === 'save') { scheduleSaveWeek(); return; }
  if (act === 'copy-prev') { scheduleCopyPreviousWeek(); return; }
  if (act === 'import-csv') { scheduleImportCsv(); return; }
  if (act === 'apply-cohort') { scheduleApplyToCohort(); return; }
  if (act === 'retry') {
    if (!s.students.length) { renderScheduleEdit(); return; }
    scheduleReloadWeek(); return;
  }
  if (act === 'toggle-sat' || act === 'toggle-sun') {
    var key = act === 'toggle-sat' ? 'sat' : 'sun';
    s.extraDays[key] = !s.extraDays[key];
    scheduleRenderToolbar();
    if (scheduleEditStatus === 'ready') scheduleRenderBody();
    return;
  }
  var itemEl = btn.closest('[data-sch-item]');
  if (act === 'day-edit') { var de = btn.closest('[data-sch-day]').dataset.schDay; scheduleState.editingDays[de] = true; scheduleRerenderDay(de); return; }
  if (act === 'day-save') { scheduleSaveScope([btn.closest('[data-sch-day]').dataset.schDay]); return; }
  if (act === 'day-cancel') { scheduleDiscardDay(btn.closest('[data-sch-day]').dataset.schDay); return; }
  if (act === 'item-edit') {
    var iv = btn.closest('[data-sch-item-view]');
    scheduleState.editingItems[iv.dataset.schItemView] = true;
    scheduleRerenderDay(btn.closest('[data-sch-day]').dataset.schDay);
    return;
  }
  if (act === 'item-add') { scheduleAddItem(btn.closest('[data-sch-day]').dataset.schDay); return; }
  if (act === 'item-up' || act === 'item-down') { scheduleMoveItem(itemEl.dataset.schItem, act === 'item-up' ? -1 : 1); return; }
  if (act === 'item-del') { scheduleDeleteItem(itemEl.dataset.schItem); return; }
  if (act === 'link-preview') { scheduleLinkPreview(itemEl); return; }
  if (!scheduleCanLeave()) return;
  if (act === 'prev') s.weekStart = scheduleAddDays(s.weekStart, -7);
  else if (act === 'next') s.weekStart = scheduleAddDays(s.weekStart, 7);
  else if (act === 'today') s.weekStart = scheduleMondayOf(scheduleTodayVN());
  else return;
  s.extraDays = { sat: false, sun: false };
  scheduleRenderToolbar();
  scheduleReloadWeek();
}
