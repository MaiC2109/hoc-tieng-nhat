// lichhoc.js — giao diện Lịch học của học viên.
// Bọc IIFE: chỉ đưa ra window openLichHoc() và refreshLichHocBadge().
// Không lưu dữ liệu người dùng trong trình duyệt.
(function () {
  const LH_TZ = 'Asia/Ho_Chi_Minh';
  // Việc còn nợ chỉ xét từ hôm nay lùi lại ngần này ngày, để không kéo cả lịch sử.
  // Mục cũ hơn bị bỏ qua và không đếm: muốn biết có bao nhiêu thì phải truy vấn thêm.
  const LH_OVERDUE_DAYS = 30;
  const LH_ID_CHUNK = 150; // số id tối đa trong một bộ lọc in(), tránh URL quá dài
  const LH_EXAM_FALLBACK = 'Đề không còn khả dụng';
  const LH_LINK_LIMIT = 5;     // số link tối đa mỗi ngày (DB cũng chặn)
  const LH_LINK_MAX_LEN = 2000; // khớp check trong DB
  const LH_LINK_COLUMNS = 'id, plan_date, url, created_at, seen_by_admin_at';
  const LH_WEEKDAYS = ['Chủ nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];

  // ── Ngày giờ ──
  // Ngày lịch là chuỗi 'yyyy-mm-dd'; tính toán bằng UTC để không phụ thuộc múi giờ của máy.
  function lhTodayVN() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: LH_TZ }).format(new Date());
  }

  function lhUtcDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  }

  function lhAddDays(iso, n) {
    const date = lhUtcDate(iso);
    date.setUTCDate(date.getUTCDate() + n);
    const pad = value => String(value).padStart(2, '0');
    return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
  }

  function lhMondayOf(iso) {
    return lhAddDays(iso, -((lhUtcDate(iso).getUTCDay() + 6) % 7));
  }

  function lhWeekdayLabel(iso) {
    return LH_WEEKDAYS[lhUtcDate(iso).getUTCDay()];
  }

  // '2026-12-21' → '21/12'
  function lhFmtDM(iso) {
    return iso.slice(8, 10) + '/' + iso.slice(5, 7);
  }

  // Mốc thời gian ISO → 'HH:mm' giờ VN; rỗng/sai → ''.
  function lhTimeVN(isoTimestamp) {
    const date = isoTimestamp ? new Date(isoTimestamp) : null;
    if (!date || isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat('vi-VN', { timeZone: LH_TZ, hour: '2-digit', minute: '2-digit' }).format(date);
  }

  // ── State (chỉ trong bộ nhớ) ──
  const lh = {
    mode: 'today', // 'today' | 'week'
    weekStart: null,     // tuần đã tải xong (thứ Hai)
    viewWeek: null,      // tuần đang muốn xem; có thể đang tải
    selectedDate: null,  // chế độ tuần: null = bảng 7 ngày, có ngày = xem chi tiết ngày đó
    items: [],
    progress: new Set(), // item_id đã xong (đã tick hoặc đã nộp đề)
    days: {},            // { 'yyyy-mm-dd': note }
    links: [],
    overdue: [],
    overdueTruncated: false, // có bài cũ hơn LH_OVERDUE_DAYS ngày (không được xét nợ)
    examTitles: {},
    loading: false,
    loadSeq: 0,          // chống kết quả tải cũ ghi đè kết quả mới
    busy: new Set(),
    linkDrafts: {},          // { 'yyyy-mm-dd': ['chữ trong ô 1', ...] }, giữ qua các lần vẽ lại
    sendingDates: new Set(), // ngày đang gửi link
    deletingLinks: new Set(),
    expanded: new Set(), // id các dòng đang mở, giữ qua các lần vẽ lại
    error: null,
    bound: false,
    badgeSeq: 0
  };
  const LH_SKILL_LABELS = { vocab: 'Từ vựng', grammar: 'Ngữ pháp', kanji: 'Kanji', listening: 'Nghe', reading: 'Đọc', other: 'Khác' };

  // Ưu tiên escapeHtmlSafe() có sẵn; chưa định nghĩa thì tự escape.
  function esc(value) {
    if (typeof escapeHtmlSafe === 'function') return escapeHtmlSafe(value);
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ── Tải dữ liệu ──
  // Các hàm lhLoad* không ném lỗi ra ngoài: lỗi → { error }. Chúng không ghi vào lh; lhLoadData() ghi.
  function lhUserId() {
    return typeof state !== 'undefined' && state.currentUser ? state.currentUser.id : null;
  }

  // supabase-js trả lỗi trong { error } chứ không ném.
  function lhRows(res) {
    if (res.error) throw res.error;
    return res.data || [];
  }

  // Chạy query(lô id) cho từng lô rồi gộp các dòng.
  async function lhInChunks(ids, query) {
    const chunks = [];
    for (let i = 0; i < ids.length; i += LH_ID_CHUNK) chunks.push(ids.slice(i, i + LH_ID_CHUNK));
    const results = await Promise.all(chunks.map(query));
    return results.flatMap(lhRows);
  }

  // Id các mục đã xong: có dòng progress, HOẶC là mục đề mà học viên đã nộp ít nhất một lượt
  // (status khác 'in_progress') — cùng quy tắc với tab Theo dõi tiến độ bên admin.
  async function lhLoadDoneIds(uid, items) {
    const examIds = [...new Set(items.filter(it => it.target_type === 'exam' && it.target_exam_id).map(it => it.target_exam_id))];
    const [ticked, submitted] = await Promise.all([
      lhInChunks(items.map(it => it.id), ids =>
        supabaseClient.from('study_plan_progress').select('item_id').eq('user_id', uid).in('item_id', ids)),
      lhInChunks(examIds, ids =>
        supabaseClient.from('exam_attempts').select('exam_id').eq('user_id', uid).neq('status', 'in_progress').in('exam_id', ids))
    ]);
    const done = new Set(ticked.map(row => row.item_id));
    const doneExams = new Set(submitted.map(row => row.exam_id));
    items.forEach(it => { if (it.target_type === 'exam' && doneExams.has(it.target_exam_id)) done.add(it.id); });
    return done;
  }

  async function lhLoadWeek(weekStart) {
    const uid = lhUserId();
    if (!uid) return { items: [], days: {}, links: [], progress: new Set() };
    try {
      const end = lhAddDays(weekStart, 6);
      const inWeek = (table, columns) => supabaseClient.from(table).select(columns)
        .eq('user_id', uid).gte('plan_date', weekStart).lte('plan_date', end);
      // Tiến độ lọc theo id mục nên phải chờ items; days và links chạy song song với chuỗi đó.
      const itemsAndProgress = (async () => {
        const items = lhRows(await inWeek('study_plan_items', '*').order('plan_date').order('sort_order'));
        return { items, progress: await lhLoadDoneIds(uid, items) };
      })();
      const [main, dayRes, linkRes] = await Promise.all([
        itemsAndProgress,
        inWeek('study_plan_days', 'plan_date, note'),
        inWeek('study_plan_links', LH_LINK_COLUMNS).order('created_at')
      ]);
      const days = {};
      lhRows(dayRes).forEach(d => { days[d.plan_date] = d.note || ''; });
      return { items: main.items, days, links: lhRows(linkRes), progress: main.progress };
    } catch (error) {
      console.error('lhLoadWeek:', error);
      return { error };
    }
  }

  async function lhLoadOverdue() {
    const uid = lhUserId();
    if (!uid) return { items: [] };
    try {
      const today = lhTodayVN();
      const cutoff = lhAddDays(today, -LH_OVERDUE_DAYS);
      const [itemRes, olderRes] = await Promise.all([
        supabaseClient.from('study_plan_items').select('*')
          .eq('user_id', uid).gte('plan_date', cutoff).lt('plan_date', today)
          .order('plan_date').order('sort_order'),
        // Chỉ để biết có nên ghi chú giới hạn hay không; lỗi thì bỏ ghi chú.
        supabaseClient.from('study_plan_items').select('id')
          .eq('user_id', uid).lt('plan_date', cutoff).limit(1)
      ]);
      const items = lhRows(itemRes);
      const done = await lhLoadDoneIds(uid, items);
      return { items: items.filter(it => !done.has(it.id)), truncated: !!(olderRes.data && olderRes.data.length) };
    } catch (error) {
      console.error('lhLoadOverdue:', error);
      return { error };
    }
  }

  // { examId: tiêu đề }. Đề đã xóa hoặc bị RLS ẩn → tên dự phòng. Lỗi → {} (chỉ mất tiêu đề).
  async function lhLoadExamTitles(items) {
    const ids = [...new Set(items.map(it => it.target_exam_id).filter(id => id !== null && id !== undefined))];
    if (!lhUserId() || !ids.length) return {};
    try {
      const rows = lhRows(await supabaseClient.from('exams').select('id,title').in('id', ids));
      const titles = {};
      ids.forEach(id => { titles[id] = LH_EXAM_FALLBACK; });
      rows.forEach(row => { titles[row.id] = row.title || LH_EXAM_FALLBACK; });
      return titles;
    } catch (error) {
      console.error('lhLoadExamTitles:', error);
      return {};
    }
  }

  // Tải tuần + việc nợ + tên đề rồi ghi vào lh. Bấm nhanh: chỉ lần tải mới nhất được ghi.
  // Trả { stale: true } nếu đã có lần tải mới hơn, { error } nếu lỗi, { ok: true } nếu đã ghi.
  async function lhLoadData(weekStart) {
    const seq = ++lh.loadSeq;
    lh.loading = true;
    const [week, overdue] = await Promise.all([lhLoadWeek(weekStart), lhLoadOverdue()]);
    if (seq !== lh.loadSeq) return { stale: true };
    const error = week.error || overdue.error;
    const titles = error ? {} : await lhLoadExamTitles(week.items.concat(overdue.items));
    if (seq !== lh.loadSeq) return { stale: true };
    lh.loading = false;
    if (error) return { error };
    lh.weekStart = weekStart;
    lh.items = week.items;
    lh.days = week.days;
    lh.links = week.links;
    lh.progress = week.progress;
    lh.overdue = overdue.items;
    lh.overdueTruncated = !!overdue.truncated;
    lh.examTitles = titles;
    return { ok: true };
  }

  // ── Model (không đụng DOM, không gọi mạng; chỉ đọc lh) ──
  // Tên hiển thị của mục: tên đề, Unit · Part, hoặc lời dặn của giáo viên.
  function lhItemName(item) {
    if (item.target_type === 'exam') return lh.examTitles[item.target_exam_id] || LH_EXAM_FALLBACK;
    if (item.target_type === 'vocab' && item.target_unit) {
      return item.target_part ? item.target_unit + ' · ' + item.target_part : item.target_unit;
    }
    return String(item.instruction || '').trim() || 'Bài tự học';
  }

  function lhRowModel(item, today) {
    const done = lh.progress.has(item.id);
    const isExam = item.target_type === 'exam';
    const hasBtn = typeof hasNavTarget === 'function' ? hasNavTarget(item) : item.target_type !== 'none';
    return {
      item,
      name: lhItemName(item),
      done,
      late: !done && item.plan_date < today,
      isExam,
      canTick: !isExam,
      hasBtn,
      btnLabel: hasBtn ? (isExam ? 'Mở đề' : 'Mở bài') : ''
    };
  }

  function lhBuildDayModel(date, today = lhTodayVN()) {
    const items = lh.items
      .filter(item => item.plan_date === date)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(item => lhRowModel(item, today));
    return {
      date,
      isToday: date === today,
      isFuture: date > today,
      items,
      doneCount: items.filter(x => x.done).length,
      total: items.length,
      emptyText: items.length ? '' : 'Chưa có bài',
      note: lh.days[date] || '',
      links: lh.links.filter(link => link.plan_date === date)
    };
  }

  // Mục còn nợ, ngày cũ trước. Mục vừa tick có trong lh.progress nên tự rời danh sách.
  function lhBuildOverdueModel(today = lhTodayVN()) {
    return lh.overdue
      .filter(item => item.plan_date < today && !lh.progress.has(item.id))
      .sort((a, b) => a.plan_date.localeCompare(b.plan_date) || a.sort_order - b.sort_order)
      .map(item => lhRowModel(item, today));
  }

  // Tuần đang tải (lh.weekStart); chưa tải thì là tuần chứa hôm nay.
  function lhBuildWeekModel(today = lhTodayVN()) {
    const weekStart = lh.weekStart || lhMondayOf(today);
    const days = Array.from({ length: 7 }, (_, i) => lhBuildDayModel(lhAddDays(weekStart, i), today));
    const done = days.reduce((sum, d) => sum + d.doneCount, 0);
    const total = days.reduce((sum, d) => sum + d.total, 0);
    return { weekStart, days, done, total, pct: total ? Math.round(done * 100 / total) : 0 };
  }

  // Số mục hôm nay chưa xong. null = tuần đang tải không chứa hôm nay nên không biết
  // (nơi cập nhật badge phải giữ nguyên số cũ, không coi là 0).
  function lhCountTodayPending(today = lhTodayVN()) {
    if (lh.weekStart !== lhMondayOf(today)) return null;
    const day = lhBuildDayModel(today, today);
    return day.total - day.doneCount;
  }

  // ── Vẽ màn Lịch học ──
  // Không đặt dữ liệu người dùng vào onclick: nút chỉ mang id. Mọi chuỗi đưa vào HTML đều qua esc().
  function lhZone() {
    return document.getElementById('schedule-zone');
  }

  function lhButton(action, label, attrs = '', extraClass = '') {
    return '<button type="button" class="btn btn-outline' + (extraClass ? ' ' + extraClass : '') + '" data-lh-action="' + action + '" ' + attrs + '>' + esc(label) + '</button>';
  }

  function lhRenderModes() {
    return '<div class="lh-modes">' + [['today', 'Hôm nay'], ['week', 'Tuần này']].map(([mode, label]) =>
      lhButton('mode', label, 'data-lh-mode="' + mode + '" aria-pressed="' + (lh.mode === mode) + '"')).join('') + '</div>';
  }

  function lhDateLabel(iso) {
    return lhWeekdayLabel(iso) + ', ' + lhFmtDM(iso);
  }

  function lhRenderRow(row, showDate) {
    const item = row.item;
    const open = lh.expanded.has(item.id);
    const skill = LH_SKILL_LABELS[item.skill] || item.skill || '';
    const instruction = String(item.instruction || '').trim();
    return '<div class="lh-row' + (row.done ? ' is-done' : '') + '" data-item-id="' + esc(item.id) + '">'
      + '<div class="lh-row-head" data-lh-action="toggle-row">'
      // Mục đề chỉ đọc (tự xong khi nộp bài); đang lưu thì khóa.
      // <label> nới vùng bấm của ô tick; data-lh-action riêng để bấm vào nó không mở/đóng hàng.
      + '<label class="lh-check" data-lh-action="tick-area">'
      + '<input type="checkbox" data-lh-action="tick" aria-label="Đã xong"' + (row.canTick && !lh.busy.has(item.id) ? '' : ' disabled')
      + (row.done ? ' checked' : '') + '></label>'
      + '<div class="lh-main">'
      + '<button type="button" class="lh-row-title" aria-expanded="' + open + '">'
      + (showDate ? '<small class="lh-row-date">' + esc(lhDateLabel(item.plan_date)) + '</small> · ' : '')
      + (skill ? '<strong>' + esc(skill) + '</strong> — ' : '') + esc(row.name) + '</button>'
      + (row.late ? '<span class="lh-tag-late">Trễ</span>' : '')
      + (row.isExam ? '<small class="lh-auto">tự động khi nộp bài</small>' : '')
      + '</div>'
      + (row.hasBtn ? lhButton('open', row.btnLabel, '', 'lh-open') : '')
      + '<span class="lh-chevron" aria-hidden="true">›</span>'
      + '</div>'
      + '<div class="lh-row-body"' + (open ? '' : ' hidden') + '>'
      + (instruction ? '<p>' + esc(instruction) + '</p>' : '')
      + (item.extra_link_url ? lhButton('extra-link', 'Mở link phụ') : '')
      + (!instruction && !item.extra_link_url ? '<p>Không có ghi chú thêm.</p>' : '')
      + '</div></div>';
  }

  // host + 30 ký tự đầu của phần đường dẫn.
  function lhShortUrl(url) {
    const parsed = new URL(url);
    const rest = parsed.pathname + parsed.search + parsed.hash;
    if (rest === '/') return parsed.host;
    return parsed.host + (rest.length > 30 ? rest.slice(0, 30) + '…' : rest);
  }

  function lhRenderLinkItem(link) {
    const checked = lhValidateUrl(link.url);
    // Dữ liệu cũ không đạt kiểm tra thì chỉ hiện chữ, không gắn href.
    const shown = checked.url
      ? '<a href="' + esc(checked.url) + '" title="' + esc(link.url) + '" target="_blank" rel="noopener noreferrer">' + esc(lhShortUrl(checked.url)) + '</a>'
      : '<span>' + esc(link.url) + '</span>';
    return '<li data-link-id="' + esc(link.id) + '">' + shown
      + ' <small>' + esc(lhTimeVN(link.created_at)) + '</small> '
      + (link.seen_by_admin_at
        ? '<small class="lh-seen">Giáo viên đã xem</small>'
        : lhButton('del-link', 'Xóa', lh.deletingLinks.has(link.id) ? 'disabled' : ''))
      + '</li>';
  }

  // Các ô nhập của một ngày: ít nhất 1, và đã gửi + ô nhập không quá giới hạn.
  function lhDrafts(date, sent) {
    const room = Math.max(LH_LINK_LIMIT - sent, 0);
    const drafts = lh.linkDrafts[date] || (lh.linkDrafts[date] = []);
    if (!drafts.length && room) drafts.push('');
    return drafts.slice(0, room);
  }

  function lhRenderLinks(model) {
    const list = model.links.map(lhRenderLinkItem).join('');
    const drafts = lhDrafts(model.date, model.links.length);
    const off = lh.sendingDates.has(model.date) ? 'disabled' : '';
    const inputs = drafts.map((value, i) =>
      '<div class="lh-link-input">'
      + '<input type="url" class="admin-select" data-lh-index="' + i + '" placeholder="https://..." aria-label="Link gửi giáo viên ' + (i + 1) + '"'
      + ' maxlength="' + LH_LINK_MAX_LEN + '" autocapitalize="off" autocomplete="off" value="' + esc(value) + '" ' + off + '>'
      + lhButton('send-link', 'Gửi link', off) + '</div>').join('');
    const full = model.links.length + drafts.length >= LH_LINK_LIMIT;
    return '<div class="lh-links" data-lh-date="' + esc(model.date) + '"><h4>Link gửi giáo viên</h4>'
      + (list ? '<ul>' + list + '</ul>' : '<p>Chưa gửi link nào.</p>')
      + '<p><small>Nhớ bật quyền chia sẻ để giáo viên mở được link.</small></p>'
      + inputs
      + (full
        ? '<p><small>Đã đủ ' + LH_LINK_LIMIT + ' link ' + esc(model.isToday ? 'hôm nay' : 'ngày ' + lhFmtDM(model.date)) + '</small></p>'
        : lhButton('add-link', 'Thêm link', off))
      + '</div>';
  }

  function lhRenderOverdue() {
    const rows = lhBuildOverdueModel();
    if (!rows.length) return '';
    return '<div class="lh-overdue">'
      + '<h4>Còn nợ (' + rows.length + ')</h4>'
      + '<div class="lh-rows">' + rows.map(row => lhRenderRow(row, true)).join('') + '</div>'
      + (lh.overdueTruncated ? '<small class="lh-limit">Chỉ hiện nợ trong ' + LH_OVERDUE_DAYS + ' ngày gần nhất</small>' : '')
      + '</div>';
  }

  function lhRenderDay(model) {
    const pct = model.total ? Math.round(model.doneCount * 100 / model.total) : 0;
    let html = '<div class="lh-day"><h3>' + esc(lhDateLabel(model.date))
      + (model.isToday ? ' <span class="nav-badge">Hôm nay</span>' : '') + '</h3>';
    if (model.total) {
      html += '<p class="lh-count">' + model.doneCount + '/' + model.total + ' mục</p>'
        + '<div class="progress-bar-mini lh-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '">'
        + '<div class="progress-bar-mini-fill" style="width:' + pct + '%"></div></div>'
        + '<div class="lh-rows">' + model.items.map(row => lhRenderRow(row)).join('') + '</div>';
    } else {
      html += '<div class="empty-state">' + esc(model.isToday ? 'Hôm nay chưa có bài được giao' : model.emptyText) + '</div>';
    }
    // Khối nợ chỉ nằm ở màn Hôm nay; xem ngày khác chỉ có chip "Trễ" trên từng mục.
    if (lh.mode === 'today' && model.isToday) html += lhRenderOverdue();
    if (model.note.trim()) html += '<div class="lh-note">📝 ' + esc(model.note) + '</div>';
    return html + lhRenderLinks(model) + '</div>';
  }

  function lhRenderDayNav() {
    return '<div class="lh-day-nav">' + lhButton('back-week', '← Về tuần')
      + '<span class="lh-day-steps">'
      + lhButton('day-prev', '‹ Trước', 'aria-label="Ngày trước"')
      + lhButton('day-next', 'Sau ›', 'aria-label="Ngày sau"')
      + '</span></div>';
  }

  function lhRenderWeekNav() {
    const start = lh.viewWeek;
    return '<div class="lh-week-nav">'
      + lhButton('week-prev', '‹', 'aria-label="Tuần trước"')
      + '<strong>' + esc(lhFmtDM(start) + ' – ' + lhFmtDM(lhAddDays(start, 6))) + '</strong>'
      + lhButton('week-next', '›', 'aria-label="Tuần sau"') + '</div>';
  }

  // Một chip cho mỗi mục: xanh = xong, đỏ = trễ, xám = chưa (kèm ký hiệu để không chỉ dựa vào màu).
  function lhRenderChip(row) {
    const [kind, mark, label] = row.done ? ['done', '✓ ', 'đã xong']
      : row.late ? ['late', '! ', 'trễ'] : ['todo', '', 'chưa xong'];
    const skill = LH_SKILL_LABELS[row.item.skill] || row.item.skill || 'Bài';
    return '<span class="lh-chip is-' + kind + '" title="' + esc(row.name + ' (' + label + ')') + '">' + mark + esc(skill) + '</span>';
  }

  function lhRenderWeekDay(day) {
    return '<button type="button" class="lh-week-day' + (day.isToday ? ' is-today' : '') + '" data-lh-action="open-day" data-lh-day="' + esc(day.date) + '"'
      + '>'
      + '<span class="lh-day-name"><strong>' + esc(lhWeekdayLabel(day.date)) + '</strong><small>' + esc(lhFmtDM(day.date)) + '</small>'
      + (day.isToday ? '<span class="nav-badge">Hôm nay</span>' : '') + '</span>'
      + '<span class="lh-chips">' + day.items.map(lhRenderChip).join('') + '</span>'
      + '<span>' + (day.total ? day.doneCount + '/' + day.total : '—') + '</span>'
      + '<span class="lh-chevron" aria-hidden="true">›</span></button>';
  }

  function lhRenderWeek() {
    const model = lhBuildWeekModel();
    const summary = model.total
      ? '<p class="lh-count">' + model.done + '/' + model.total + ' mục · ' + model.pct + '%</p>'
        + '<div class="progress-bar-mini lh-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + model.pct + '">'
        + '<div class="progress-bar-mini-fill" style="width:' + model.pct + '%"></div></div>'
      : '<div class="empty-state">Tuần này chưa có bài</div>';
    // Vẫn liệt kê đủ 7 ngày khi tuần trống, để mở ngày nộp link.
    return '<div class="lh-week">' + summary + model.days.map(lhRenderWeekDay).join('') + '</div>';
  }

  function lhRender() {
    const zone = lhZone();
    if (!zone) return;
    const weekList = lh.mode === 'week' && !lh.selectedDate;
    let content;
    if (lh.loading) {
      content = '<div class="empty-state">Đang tải lịch…</div>';
    } else if (lh.error) {
      content = '<div class="empty-state">Không tải được lịch. Thử lại<br>' + lhButton('retry', 'Thử lại') + '</div>';
    } else if (weekList) {
      content = lhRenderWeek();
    } else if (lh.mode === 'week') {
      content = lhRenderDay(lhBuildDayModel(lh.selectedDate));
    } else {
      content = lhRenderDay(lhBuildDayModel(lhTodayVN()));
    }
    // Vẽ lại giữa lúc đang gõ link (vd vừa lưu tick xong) thì trả focus về ô đó.
    const active = document.activeElement;
    const typing = active && zone.contains(active) && active.dataset.lhIndex !== undefined
      ? [active.closest('[data-lh-date]').dataset.lhDate, Number(active.dataset.lhIndex)] : null;
    // Thanh điều hướng nằm ngoài nội dung để vẫn bấm được khi đang tải tuần khác.
    const nav = lh.mode !== 'week' ? '' : weekList ? lhRenderWeekNav() : lhRenderDayNav();
    zone.innerHTML = lhRenderModes() + nav + '<div class="lh-content">' + content + '</div>';
    if (typing) lhFocusDraft(typing[0], typing[1]);
  }

  function lhFocusDraft(date, index) {
    const zone = lhZone();
    const input = zone && zone.querySelector('[data-lh-date="' + date + '"] input[data-lh-index="' + index + '"]');
    if (!input || input.disabled) return;
    input.focus({ preventScroll: true });
    const value = input.value;
    input.value = '';
    input.value = value; // đưa con trỏ về cuối
  }

  // ── Sự kiện (một listener trên #schedule-zone) ──
  function lhOnClick(event) {
    const target = event.target.closest('[data-lh-action]');
    if (!target) return;
    const action = target.dataset.lhAction;
    const rowEl = target.closest('[data-item-id]');
    const item = rowEl ? lh.items.concat(lh.overdue).find(it => String(it.id) === rowEl.dataset.itemId) : null;

    if (action === 'tick' && item) {
      return lhToggleTick(item.id);
    } else if (action === 'mode') {
      lh.mode = target.dataset.lhMode;
      lh.selectedDate = null;
      const thisWeek = lhMondayOf(lhTodayVN());
      // Màn Hôm nay cần dữ liệu tuần hiện tại.
      if (lh.mode === 'today' && (lh.viewWeek !== thisWeek || lh.error)) lhGoWeek(thisWeek);
      else lhRender();
    } else if (action === 'week-prev' || action === 'week-next') {
      lhGoWeek(lhAddDays(lh.viewWeek, action === 'week-prev' ? -7 : 7));
      lhFocus('[data-lh-action="' + action + '"]');
    } else if (action === 'open-day') {
      lh.selectedDate = target.dataset.lhDay;
      lhRender();
      lhFocus('[data-lh-action="back-week"]');
    } else if (action === 'day-prev' || action === 'day-next') {
      lhGoDay(lhAddDays(lh.selectedDate, action === 'day-prev' ? -1 : 1));
      lhFocus('[data-lh-action="' + action + '"]');
    } else if (action === 'back-week') {
      const date = lh.selectedDate;
      lh.selectedDate = null;
      lhRender();
      lhFocus('[data-lh-day="' + date + '"]');
    } else if (action === 'retry') {
      lhLoadAndRender();
    } else if (action === 'toggle-row' && item) {
      // Đổi tại chỗ, không vẽ lại để giữ focus.
      const open = !lh.expanded.has(item.id);
      if (open) lh.expanded.add(item.id);
      else lh.expanded.delete(item.id);
      rowEl.querySelector('.lh-row-body').hidden = !open;
      rowEl.querySelector('.lh-row-title').setAttribute('aria-expanded', String(open));
    } else if (action === 'open' && item) {
      event.stopPropagation();
      return openTarget(item); // openTarget() tự gọi saveLichHocState()
    } else if (action === 'extra-link' && item) {
      return openExtraLink(item.extra_link_url);
    } else if (action === 'send-link') {
      return lhSendLink(target.closest('[data-lh-date]').dataset.lhDate, target.parentElement.querySelector('input'));
    } else if (action === 'add-link') {
      const date = target.closest('[data-lh-date]').dataset.lhDate;
      const drafts = lh.linkDrafts[date];
      const sent = lh.links.filter(l => l.plan_date === date).length;
      if (drafts && sent + drafts.length < LH_LINK_LIMIT) {
        drafts.push('');
        lhRender();
        lhFocusDraft(date, drafts.length - 1);
      }
    } else if (action === 'del-link') {
      const id = target.closest('[data-link-id]').dataset.linkId;
      const link = lh.links.find(l => String(l.id) === id);
      if (link) return lhDeleteLink(link.id);
    }
  }

  function lhOnInput(event) {
    const index = event.target.dataset.lhIndex;
    if (index === undefined) return;
    const drafts = lh.linkDrafts[event.target.closest('[data-lh-date]').dataset.lhDate];
    if (drafts) drafts[Number(index)] = event.target.value;
  }

  function lhOnKeydown(event) {
    if (event.key !== 'Enter' || event.isComposing || event.target.dataset.lhIndex === undefined) return;
    event.preventDefault();
    return lhSendLink(event.target.closest('[data-lh-date]').dataset.lhDate, event.target);
  }

  // Bọc handler: lỗi đồng bộ lẫn lỗi từ promise đều được ghi lại, không văng ra ngoài.
  function lhSafe(handler) {
    const report = error => console.error('Lịch học:', error);
    return (...args) => {
      try {
        const result = handler(...args);
        if (result && typeof result.catch === 'function') result.catch(report);
      } catch (error) {
        report(error);
      }
    };
  }

  function lhFocus(selector) {
    const zone = lhZone();
    const el = zone && zone.querySelector(selector);
    if (el) el.focus({ preventScroll: true });
  }

  // Tải lh.viewWeek rồi vẽ. lhLoadData() tăng loadSeq nên bấm ‹ › liên tục chỉ tuần cuối được ghi.
  async function lhLoadAndRender() {
    lh.error = null;
    lh.loading = true;
    lhRender();
    try {
      const result = await lhLoadData(lh.viewWeek);
      if (result.stale) return; // lần tải mới hơn sẽ tự vẽ
      lh.error = result.error || null;
      lhRender();
      refreshLichHocBadge();
    } catch (error) {
      console.error('lhLoadAndRender:', error);
      lh.loading = false;
      lh.error = error;
      lhRender();
    }
  }

  function lhGoWeek(weekStart) {
    lh.viewWeek = weekStart;
    lh.selectedDate = null;
    lhLoadAndRender();
  }

  // Xem chi tiết ngày khác; sang tuần khác thì tải tuần đó.
  function lhGoDay(date) {
    const weekStart = lhMondayOf(date);
    lh.selectedDate = date;
    if (weekStart === lh.viewWeek && !lh.error) return lhRender();
    lh.viewWeek = weekStart;
    lhLoadAndRender();
  }

  // Mỗi lần mở tab đều tải lại: giáo viên có thể vừa sửa lịch.
  // Đang xem chế độ tuần thì giữ nguyên tuần và ngày đang xem.
  async function lhEnter() {
    const zone = lhZone();
    if (zone && !lh.bound) {
      zone.addEventListener('click', lhSafe(lhOnClick));
      zone.addEventListener('input', lhSafe(lhOnInput));
      zone.addEventListener('keydown', lhSafe(lhOnKeydown));
      lh.bound = true;
    }
    if (lh.mode !== 'week' || !lh.viewWeek) lh.viewWeek = lhMondayOf(lhTodayVN());
    await lhLoadAndRender();
  }

  // Gọi từ onclick trên nút menu.
  const openLichHoc = lhSafe(() => {
    if (typeof stopAllAudio === 'function') stopAllAudio();
    switchMainSection('schedule');
    return lhEnter();
  });

  // ── Tick / bỏ tick ──
  function lhSetDone(itemId, done) {
    if (done) lh.progress.add(itemId);
    else lh.progress.delete(itemId);
  }

  // Vẽ lại sau khi tick và trả focus về đúng ô vừa bấm.
  function lhRenderKeepFocus(itemId) {
    lhRender();
    const zone = lhZone();
    const row = zone && Array.from(zone.querySelectorAll('[data-item-id]')).find(el => el.dataset.itemId === String(itemId));
    const box = row && row.querySelector('[data-lh-action="tick"]');
    if (box && !box.disabled) box.focus({ preventScroll: true });
  }

  async function lhToggleTick(itemId) {
    const uid = lhUserId();
    const item = lh.items.concat(lh.overdue).find(it => it.id === itemId);
    if (!uid || !item || item.target_type === 'exam' || lh.busy.has(itemId)) return;

    const done = !lh.progress.has(itemId);
    lh.busy.add(itemId);
    lhSetDone(itemId, done); // cập nhật lạc quan: đổi giao diện ngay
    lhRender();
    let saved = false;
    try {
      const table = supabaseClient.from('study_plan_progress');
      const res = done
        ? await table.insert({ item_id: itemId, user_id: uid, completed_by: 'student' })
        : await table.delete().eq('item_id', itemId).eq('user_id', uid);
      // 23505 = đã có dòng tiến độ (vd tick ở máy khác): coi như thành công.
      if (res.error && !(done && res.error.code === '23505')) throw res.error;
      saved = true;
    } catch (error) {
      console.error('lhToggleTick:', error);
      showNavNotice('Không lưu được, thử lại');
    } finally {
      lh.busy.delete(itemId);
      // Đặt lại theo kết quả, phòng khi có lần tải khác vừa ghi đè lh.progress trong lúc chờ.
      lhSetDone(itemId, saved ? done : !done);
      lhRenderKeepFocus(itemId);
    }
    if (saved) refreshLichHocBadge();
  }

  // ── Link gửi giáo viên ──
  // Trả { url } nếu hợp lệ, ngược lại { error }.
  function lhValidateUrl(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!text) return { error: 'Vui lòng dán link' };
    const bad = { error: 'Link phải bắt đầu bằng http:// hoặc https://' };
    // new URL() chấp nhận cả 'http:abc', nên đòi thêm đủ '://'.
    if (text.length > LH_LINK_MAX_LEN || !/^https?:\/\//i.test(text)) return bad;
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return bad;
    } catch (error) {
      return bad;
    }
    return { url: text.replace(/^https?/i, scheme => scheme.toLowerCase()) };
  }

  // Tải lại link của tuần đang xem.
  async function lhReloadLinks() {
    const uid = lhUserId();
    if (!uid || !lh.weekStart) return;
    const seq = lh.loadSeq;
    const weekStart = lh.weekStart;
    try {
      const rows = lhRows(await supabaseClient.from('study_plan_links').select(LH_LINK_COLUMNS)
        .eq('user_id', uid).gte('plan_date', weekStart).lte('plan_date', lhAddDays(weekStart, 6))
        .order('created_at'));
      // Bỏ kết quả nếu trong lúc chờ đã đổi tuần hoặc đang tải lại cả tuần.
      if (seq !== lh.loadSeq || weekStart !== lh.weekStart || lh.loading) return;
      lh.links = rows;
      lhRender();
    } catch (error) {
      console.error('lhReloadLinks:', error);
    }
  }

  // date = ngày đang xem (có thể là ngày đã qua), không nhất thiết là hôm nay.
  async function lhSendLink(date, inputEl) {
    const uid = lhUserId();
    if (!uid || !inputEl || lh.sendingDates.has(date)) return;
    const fullMessage = (date === lhTodayVN() ? 'Hôm nay' : 'Ngày ' + lhFmtDM(date)) + ' đã đủ ' + LH_LINK_LIMIT + ' link';
    if (lh.links.filter(l => l.plan_date === date).length >= LH_LINK_LIMIT) return showNavNotice(fullMessage);
    const checked = lhValidateUrl(inputEl.value);
    if (checked.error) return showNavNotice(checked.error);

    const index = Number(inputEl.dataset.lhIndex);
    lh.sendingDates.add(date);
    lhRender();
    let sent = false;
    let full = false;
    try {
      // Không gửi seen_by_admin_at: policy bắt cột này phải null.
      const res = await supabaseClient.from('study_plan_links')
        .insert({ user_id: uid, plan_date: date, url: checked.url })
        .select(LH_LINK_COLUMNS).single();
      if (res.error) throw res.error;
      lh.links = lh.links.filter(l => l.id !== res.data.id).concat(res.data);
      const drafts = lh.linkDrafts[date];
      if (drafts) drafts.splice(index, 1);
      sent = true;
    } catch (error) {
      console.error('lhSendLink:', error);
      full = String((error && error.message) || '').includes('study_plan_links_limit_5_per_day');
      showNavNotice(full ? fullMessage : 'Không gửi được link, thử lại');
    } finally {
      lh.sendingDates.delete(date);
      lhRender();
    }
    if (full) await lhReloadLinks();
    else if (!sent) lhFocusDraft(date, index); // giữ nguyên chữ đã dán để gửi lại
  }

  async function lhDeleteLink(id) {
    const uid = lhUserId();
    if (!uid || lh.deletingLinks.has(id) || !confirm('Xóa link này?')) return;
    lh.deletingLinks.add(id);
    lhRender();
    let blocked = false;
    try {
      const res = await supabaseClient.from('study_plan_links').delete()
        .eq('id', id).eq('user_id', uid).is('seen_by_admin_at', null)
        .select('id');
      if (res.error) throw res.error;
      blocked = !res.data || !res.data.length;
      if (blocked) showNavNotice('Giáo viên đã xem link này nên không xóa được. Cần xóa, hãy nhắn giáo viên.');
      else lh.links = lh.links.filter(l => l.id !== id);
    } catch (error) {
      console.error('lhDeleteLink:', error);
      showNavNotice('Không xóa được link, thử lại');
    } finally {
      lh.deletingLinks.delete(id);
      lhRender();
    }
    if (blocked) await lhReloadLinks();
  }

  // ── Badge trên nút "Lịch học": số mục hôm nay chưa xong ──
  function lhShowBadge(count) {
    const badge = document.getElementById('schedule-due-badge');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = count;
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  }

  async function refreshLichHocBadge() {
    if (!document.getElementById('schedule-due-badge')) return;
    const seq = ++lh.badgeSeq;
    const uid = lhUserId();
    if (!uid) return lhShowBadge(0);
    try {
      const today = lhTodayVN();
      // Đang ở màn Lịch học với tuần có hôm nay thì tính từ bộ nhớ.
      const panel = document.getElementById('section-schedule');
      if (panel && panel.classList.contains('active') && !lh.loading && !lh.error) {
        const pending = lhCountTodayPending(today);
        if (pending !== null) return lhShowBadge(pending);
      }
      const items = lhRows(await supabaseClient.from('study_plan_items')
        .select('id, target_type, target_exam_id').eq('user_id', uid).eq('plan_date', today));
      const done = await lhLoadDoneIds(uid, items);
      if (seq === lh.badgeSeq) lhShowBadge(items.filter(it => !done.has(it.id)).length);
    } catch (error) {
      console.error('refreshLichHocBadge:', error);
      if (seq === lh.badgeSeq) lhShowBadge(0);
    }
  }

  window.openLichHoc = openLichHoc;
  window.refreshLichHocBadge = refreshLichHocBadge;
})();
