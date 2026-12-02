/**
 * 주야비휴 캘린더 (Google Apps Script)
 * - 근무 시작일 + 주/야 → 전역일까지 주·야·비·휴 4일 주기 일정 생성
 * - 매월 1일에 "대휴 N일" 메모 생성 (대휴 = 일근 인원 휴일(토·일·공휴일) 수 - 주야비휴 '휴' 수)
 * - 만든 일정은 묶음(batch) 단위로 기록해 두었다가 한 번에 삭제 가능
 */
const SEQ = ['주', '야', '비', '휴'];
const DOW = '일월화수목금토';
const TZ = Session.getScriptTimeZone();
const HOLIDAY_CAL = 'ko.south_korea#holiday@group.v.calendar.google.com';
const COLOR = {
  '주': CalendarApp.EventColor.YELLOW,
  '야': CalendarApp.EventColor.BLUE,
  '비': CalendarApp.EventColor.GREEN,
  '휴': CalendarApp.EventColor.GRAY,
  '대휴': CalendarApp.EventColor.RED,
};

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('주야비휴 캘린더')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/* ---------- 날짜 유틸 ---------- */
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmt = (d, f) => Utilities.formatDate(d, TZ, f || 'yyyy-MM-dd');
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const diffDays = (a, b) => Math.round((b - a) / 86400000);

/* ---------- 화면 초기 데이터 ---------- */
function getInit() {
  const def = CalendarApp.getDefaultCalendar().getId();
  const cals = CalendarApp.getAllOwnedCalendars().map(c => ({ id: c.getId(), name: c.getName() }));
  return { def: def, cals: cals, batches: listBatches() };
}

/* ---------- 계산 (생성 없이 결과만) ---------- */
// 구글 '대한민국 공휴일' 캘린더에는 국군의 날·어버이날 같은 기념일도 섞여 있어서 걸러낸다.
const OBSERVANCE = /국군의 ?날|식목일|어버이날|스승의 ?날|제헌절|Armed Forces|Arbor|Parents|Teachers|Constitution/i;
function isPublicHoliday_(e) {
  const desc = e.getDescription() || '';
  if (/공휴일|Public holiday/i.test(desc)) return true;
  if (/기념일|Observance/i.test(desc)) return false;
  return !OBSERVANCE.test(e.getTitle());
}

function holidaySet(start, end) {
  const set = {};
  try {
    const c = CalendarApp.getCalendarById(HOLIDAY_CAL) || CalendarApp.subscribeToCalendar(HOLIDAY_CAL);
    c.getEvents(start, addDays(end, 1)).forEach(e => {
      if (e.isAllDayEvent() && isPublicHoliday_(e)) set[fmt(e.getAllDayStartDate())] = e.getTitle();
    });
    return { set: set, ok: true };
  } catch (err) {
    return { set: set, ok: false };
  }
}

function plan(p) {
  if (!p.start) throw new Error('근무 시작일을 입력해 주세요.');
  const start = parse(p.start);
  const end = p.end ? parse(p.end) : new Date(start.getFullYear(), start.getMonth() + 1, 0);
  if (end < start) throw new Error('전역일이 근무 시작일보다 빠릅니다.');
  const total = diffDays(start, end) + 1;
  if (total > 1500) throw new Error('기간이 너무 깁니다. 최대 약 4년까지 가능해요.');
  const s0 = p.type === '야' ? 1 : 0;

  let hol = { set: {}, ok: true };
  if (p.holiday) hol = holidaySet(start, end);

  // 월별: 휴 개수 / 일근 인원의 휴일(토·일·공휴일) 개수 → 대휴 = 일근 휴일 - 휴
  const months = {};
  for (let i = 0; i < total; i++) {
    const d = addDays(start, i);
    const t = SEQ[(s0 + i) % 4];
    const key = fmt(d, 'yyyy-MM');
    const m = months[key] = months[key] || { key: key, work: 0, rest: 0, off: 0, hols: [] };
    if (t === '주' || t === '야') m.work++;
    if (t === '휴') m.rest++;
    const dow = d.getDay();
    const hn = hol.set[fmt(d)];
    if (dow === 0 || dow === 6 || hn) m.off++;
    if (hn && dow > 0 && dow < 6) m.hols.push((d.getMonth() + 1) + '/' + d.getDate() + '(' + DOW[dow] + ') ' + hn);
  }
  Object.keys(months).forEach(k => {
    months[k].leave = Math.max(0, months[k].off - months[k].rest);
  });
  return {
    start: start, end: end, total: total, s0: s0,
    months: Object.keys(months).sort().map(k => months[k]),
    warn: (p.holiday && !hol.ok) ? '공휴일 달력을 불러오지 못해 토·일만 반영했어요.' : '',
  };
}

function preview(p) {
  const pl = plan(p);
  return {
    start: fmt(pl.start), end: fmt(pl.end), total: pl.total, warn: pl.warn,
    months: pl.months.map(m => ({ key: m.key, work: m.work, rest: m.rest, off: m.off, leave: m.leave, hols: m.hols })),
  };
}

/* ---------- 생성 ---------- */
function createSchedule(p) {
  const pl = plan(p);
  const name = (p.name || '주야비휴').trim().slice(0, 40);
  const cal = CalendarApp.getCalendarById(p.calId) || CalendarApp.getDefaultCalendar();
  const batch = {
    id: Utilities.getUuid().slice(0, 8), name: name,
    calId: cal.getId(), calName: cal.getName(),
    start: fmt(pl.start), end: fmt(pl.end),
    series: [], memos: [], created: Date.now(),
  };
  const save = () => PropertiesService.getUserProperties()
    .setProperty('B_' + batch.id, JSON.stringify(batch));

  // 1) 주·야·비·휴 각각 4일 간격 반복 일정 (횟수를 정확히 계산해 전역일까지만)
  SEQ.forEach((t, j) => {
    if (!p.showOff && (t === '비' || t === '휴')) return;
    const k = (j - pl.s0 + 4) % 4;               // 시작일로부터 첫 등장까지 일수
    if (k >= pl.total) return;
    const n = Math.floor((pl.total - 1 - k) / 4) + 1;
    const rec = CalendarApp.newRecurrence().addDailyRule().interval(4).times(n);
    const s = cal.createAllDayEventSeries(name + ' ' + t, addDays(pl.start, k), rec);
    s.setColor(COLOR[t]);
    batch.series.push(s.getId());
    save();
  });

  // 2) 매월 1일 대휴 메모
  if (p.memo) {
    pl.months.forEach(m => {
      const ym = m.key.split('-').map(Number);
      const first = new Date(ym[0], ym[1] - 1, 1);
      const body = '대휴 = 일근 인원 휴일(토·일' + (p.holiday ? '·공휴일' : '') + ') ' + m.off +
        '일 - 주야비휴 휴 ' + m.rest + '일 = ' + (m.off - m.rest) + '일\n' +
        (ym[0] === pl.start.getFullYear() && ym[1] === pl.start.getMonth() + 1
          ? '(근무 시작일 이후만 집계)\n' : '') +
        (m.hols.length ? '평일 공휴일: ' + m.hols.join(', ') + '\n' : '') +
        (m.leave === 0 && m.off - m.rest < 0 ? '(음수는 0일로 표시)\n' : '');
      const e = cal.createAllDayEvent(name + ' 대휴 ' + m.leave + '일', first, { description: body });
      e.setColor(COLOR['대휴']);
      batch.memos.push(e.getId());
    });
    save();
  }
  save();
  return { series: batch.series.length, memos: batch.memos.length, batches: listBatches() };
}

/* ---------- 목록 / 삭제 ---------- */
function listBatches() {
  const o = PropertiesService.getUserProperties().getProperties();
  return Object.keys(o).filter(k => k.indexOf('B_') === 0)
    .map(k => JSON.parse(o[k]))
    .sort((a, b) => b.created - a.created)
    .map(b => ({
      id: b.id, name: b.name, calName: b.calName, start: b.start, end: b.end,
      series: b.series.length, memos: b.memos.length,
    }));
}

function removeBatch_(id) {
  const up = PropertiesService.getUserProperties();
  const raw = up.getProperty('B_' + id);
  if (!raw) return;
  const b = JSON.parse(raw);
  const cal = CalendarApp.getCalendarById(b.calId);
  if (cal) {
    b.series.forEach(i => { try { cal.getEventSeriesById(i).deleteEventSeries(); } catch (e) {} });
    b.memos.forEach(i => { try { cal.getEventById(i).deleteEvent(); } catch (e) {} });
  }
  up.deleteProperty('B_' + id);
}

function deleteBatch(id) {
  removeBatch_(id);
  return listBatches();
}

function deleteAll() {
  listBatches().forEach(b => removeBatch_(b.id));
  return listBatches();
}
