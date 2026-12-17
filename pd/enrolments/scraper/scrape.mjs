// Collects class enrolment numbers from the university's course pages and saves them to
// pd/enrolments/data/enrolments.json. Runs on GitHub (see .github/workflows/enrolments.yml).
//   COURSE=MATHX206   refresh just that course (several codes can be separated by spaces or commas)
//   YEAR=2027         which year's pages to read
//   SITE_ROOT=...     the repository root (default: the current folder)
//   FIXTURE_DIR=...   read saved pages (CODE.html) instead of the website, for testing
//   MODE=lastyear     one-off: read last year's pages (set YEAR) and save each course's final numbers
//                     in pd/enrolments/data/last-year.json (enrolments.json and history.json are not touched)
// Besides enrolments.json (the latest numbers) every normal run adds to pd/enrolments/data/history.json:
// for each class, a record [time, enrolled, size] is added whenever its enrolled number or size changes.
import * as cheerio from 'cheerio';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const YEAR = process.env.YEAR || '2027';
const ROOT = process.env.SITE_ROOT || process.cwd();
const DATA = path.join(ROOT, 'pd/enrolments/data/enrolments.json');
const HIST = path.join(ROOT, 'pd/enrolments/data/history.json');
const LAST = path.join(ROOT, 'pd/enrolments/data/last-year.json');
const UA = 'Mozilla/5.0 (compatible; SchoolMathsEnrolmentsBot/1.0)';
const slug = c => c.toLowerCase().replace(/^([a-z]+)(\d+)$/, '$1-$2');
const pageUrl = c => `https://adelaide.edu.au/study/courses/${YEAR}/${slug(c)}/`;
const DATE = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2}\/\d{1,2}\/\d{4}\b/g;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Reads the "Availability" section of a course page: terms > campuses > groups > classes > meeting times.
function parseLegacy(html) {
  const $ = cheerio.load(html);
  const t = el => $(el).text().replace(/\s+/g, ' ').trim();
  const all = $('body *').toArray();
  const isHead = el => /^h[1-6]$/.test(el.tagName);
  const start = all.findIndex(el => isHead(el) && /^availability$/i.test(t(el)));
  if (start < 0) return { status: 'no-availability', terms: [], headings: $('h2').toArray().map(t).slice(0, 12) };
  const level = +all[start].tagName[1];
  const terms = [];
  let term, campus, group, cls, mode = '';
  const need = () => {
    if (!term) terms.push(term = { name: 'Unknown term', campuses: [], _text: '' });
    if (!campus) term.campuses.push(campus = { name: 'Unknown campus', groups: [] });
    if (!group) campus.groups.push(group = { name: 'Group', classes: [] });
  };
  for (let i = start + 1; i < all.length; i++) {
    const el = all[i];
    if (isHead(el)) {
      const n = +el.tagName[1], s = t(el);
      if (n <= level) break;                                  // the next section (e.g. Fee calculator)
      if (n === level + 1 && !/^class details$/i.test(s)) {   // a new term, e.g. "Semester 2"
        terms.push(term = { name: s, campuses: [], _text: '' });
        campus = group = cls = null; mode = '';
      } else if (/^class details$/i.test(s)) { mode = 'classes'; campus = group = cls = null; }
      else if (mode === 'classes') {
        let m;
        if (/^group\b/i.test(s)) {
          if (!term) need();
          if (!campus) term.campuses.push(campus = { name: 'Unknown campus', groups: [] });
          campus.groups.push(group = { name: s, classes: [] }); cls = null;
        } else if ((m = s.match(/^(Enrolment class|Related class)\s*:\s*(.*)$/i))) {
          need(); group.classes.push(cls = { type: /^enrol/i.test(m[1]) ? 'Enrolment class' : 'Related class', kind: m[2], number: '', section: '', size: null, available: null, meetings: [] });
        } else if (cls && (m = s.match(/^Class number\s+(.+)$/i))) {
          // Several classes can sit under one "Related class: Workshop" heading, each with its own
          // "Class number". Start a new class when this one already has a number.
          if (cls.number) group.classes.push(cls = { type: cls.type, kind: cls.kind, number: '', section: '', size: null, available: null, meetings: [] });
          cls.number = m[1];
        }
        else if (cls && (m = s.match(/^Section\s+(.+)$/i))) {
          if (cls.section) group.classes.push(cls = { type: cls.type, kind: cls.kind, number: '', section: '', size: null, available: null, meetings: [] });
          cls.section = m[1];
        }
        else if (cls && (m = s.match(/^Size\s+(\d+)/i))) cls.size = +m[1];
        else if (cls && (m = s.match(/^Available\s+(\d+)/i))) cls.available = +m[1];
        else if (!/^(class number|section|size|available)\b/i.test(s)) {   // a campus heading
          if (!term) need();
          term.campuses.push(campus = { name: s, groups: [] }); group = cls = null;
        }
      }
    } else if (el.tagName === 'table' && cls) {
      const rows = $(el).find('tr').toArray().map(tr => $(tr).children('th,td').toArray().map(t));
      const head = (rows.shift() || []).map(h => h.toLowerCase());
      cls.meetings = rows.filter(r => r.some(Boolean)).map(r => Object.fromEntries(head.map((h, j) => [h, r[j] || ''])));
    } else if (term && mode !== 'classes' && !$(el).children().length) {
      term._text = (term._text || '') + ' ' + t(el);          // key dates are plain text before "Class details"
    }
  }
  for (const tm of terms) {                                    // the four key dates appear in this order on the page
    const found = [...new Set((tm._text || '').match(DATE) || [])];
    tm.keyDates = Object.fromEntries(['enrol', 'census', 'lastW', 'lastWF'].map((k, i) => [k, found[i] || '']).filter(([, v]) => v));
    delete tm._text;
  }
  const n = terms.reduce((a, tm) => a + tm.campuses.reduce((b, c) => b + c.groups.reduce((d, g) => d + g.classes.length, 0), 0), 0);
  return { status: n ? 'ok' : 'no-classes', terms };
}

// ---- The layout the university introduced in late 2026: a "Timetable" section with one panel per term ----
// <div class="cmp-course-timetable__panel" data-timetable-panel="0" data-anchor-title="Semester 1">
//   campus: .cmp-course-timetable__campus (h4 = name) > .cmp-course-timetable__option (data-anchor-title="Group 1")
//   > .cmp-course-accordion--container (h5 "Enrolment class: Forum") > .cmp-course-timetable__section (one class)
// Key dates sit in <dl class="cmp-course-timetable__key-dates" data-timetable-dates="0"> (same number as the panel).
const WEEKDAY = /^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b\s*/i;
function parseTimetable(html) {
  const $ = cheerio.load(html);
  const t = el => $(el).text().replace(/\s+/g, ' ').trim();
  const terms = $('.cmp-course-timetable__panel').toArray().map((p, pi) => {
    const $p = $(p), idx = $p.attr('data-timetable-panel');
    const name = $p.attr('data-anchor-title') || t($('.cmp-course-timetable__period').get(pi)) || 'Unknown term';
    const dl = idx != null ? $(`.cmp-course-timetable__key-dates[data-timetable-dates="${idx}"]`) : $('.cmp-course-timetable__key-dates').eq(pi);
    const keyDates = {};
    dl.find('.cmp-course-timetable__key-date').each((_, k) => {
      const label = t($(k).find('dt .tooltip > span').first()) || t($(k).find('dt').first()), v = t($(k).find('dd').first());
      const key = /^enrol/i.test(label) ? 'enrol' : /^census/i.test(label) ? 'census'
        : /withdraw.*not fail/i.test(label) ? 'lastWF' : /withdraw/i.test(label) ? 'lastW' : '';
      if (key && v) keyDates[key] = v;
    });
    const campuses = $p.find('.cmp-course-timetable__campus').toArray().map(c => {
      const $c = $(c);
      const groups = $c.find('.cmp-course-timetable__option').toArray().map((o, oi) => {
        const classes = [];
        $(o).find('.cmp-course-accordion--container').each((_, box) => {
          const head = t($(box).find('h5').first()) || $(box).attr('data-anchor-title') || '';
          const m = head.match(/^(Enrolment class|Related class)\s*:\s*(.*)$/i);
          $(box).find('.cmp-course-timetable__section').each((_, sec) => {
            const $s = $(sec), f = n => t($s.find(`.cmp-course-timetable__summary-field--${n} dd`).first());
            const num = s => { const x = /\d+/.exec(s || ''); return x ? +x[0] : null; };
            const size = num(f('size')), enrolled = num(f('enrolled'));
            let available = num(f('available'));
            if (available == null && size != null && enrolled != null) available = size - enrolled;
            const meetings = $s.find('table.cmp-course-timetable__sessions tbody tr').toArray().map(tr => {
              const row = {};
              $(tr).children('td').each((_, td) => {
                const key = t($(td).find('.table-header-content').first()).toLowerCase();
                const cell = $(td).find('.table-content').first().clone();
                cell.find('.visually-hidden').remove();
                row[key] = cell.text().replace(/\s+/g, ' ').trim().replace(/^[—–-]$/, '');
              });
              const d = (row.dates || '').match(WEEKDAY);          // "Monday 2 Aug - 20 Sep"
              return { days: d ? d[1].slice(0, 3) : '', dates: (row.dates || '').replace(WEEKDAY, ''), time: row.time || '', location: row.location || '', instructor: row.instructor || '' };
            }).filter(r => r.days || r.dates || r.time || r.location);
            classes.push({ type: m ? (/^enrol/i.test(m[1]) ? 'Enrolment class' : 'Related class') : 'Related class',
              kind: f('component') || (m ? m[2] : head), number: f('class'), section: f('section'), size, available, meetings });
          });
        });
        return { name: $(o).attr('data-anchor-title') || 'Group ' + (oi + 1), classes };
      });
      return { name: t($c.find('.cmp-course-timetable__campus-title span').first()) || t($c.find('h4').first()) || 'Unknown campus', groups };
    });
    return { name, campuses, keyDates };
  });
  const n = terms.reduce((a, tm) => a + tm.campuses.reduce((b, c) => b + c.groups.reduce((d, g) => d + g.classes.length, 0), 0), 0);
  return { status: n ? 'ok' : 'no-classes', terms };
}
// Reads a course page in either layout: the current "Timetable" panels, or the older "Availability" headings.
export function parseCourse(html) {
  return html.includes('cmp-course-timetable__panel') ? parseTimetable(html) : parseLegacy(html);
}

// Adds a record [seconds, enrolled, size] for each class of a course when its numbers differ from the last record.
export function updateHistory(classes, code, course, nowSec) {
  let added = 0;
  for (const t of course.terms || []) for (const cp of t.campuses) for (const g of cp.groups) for (const k of g.classes) {
    if (!k.number || k.size == null || k.available == null) continue;
    const key = code + '|' + k.number, taken = k.size - k.available, arr = classes[key] || (classes[key] = []), last = arr[arr.length - 1];
    if (!last || last[1] !== taken || last[2] !== k.size) { arr.push([nowSec, taken, k.size]); added++; }
  }
  return added;
}
// Final totals of the enrolment classes (e.g. forums) for each semester and campus of a course.
export function segmentTotals(course) {
  const out = {};
  for (const t of course.terms || []) for (const cp of t.campuses) {
    let size = 0, taken = 0, n = 0;
    for (const g of cp.groups) for (const k of g.classes) if (k.type === 'Enrolment class' && k.size != null && k.available != null) { size += k.size; taken += k.size - k.available; n++; }
    if (n) out[t.name + '|' + cp.name] = { taken, size };
  }
  return out;
}
const writeHistory = (h) => fs.writeFileSync(HIST, '{"v":1,"classes":{\n' + Object.keys(h).sort().map(k => JSON.stringify(k) + ':' + JSON.stringify(h[k])).join(',\n') + '\n}}\n');

async function getHtml(code) {
  if (process.env.FIXTURE_DIR) {
    const f = path.join(process.env.FIXTURE_DIR, code + '.html');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
  }
  for (let a = 1; a <= 3; a++) {
    try {
      const r = await fetch(pageUrl(code), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (a === 3) throw e; await sleep(2000 * a); }
  }
}

async function main() {
  const readCodes = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).slice(1).map(l => l.split(',')[0].trim().toUpperCase()).filter(Boolean) : [];
  // the course list, plus any extra courses listed only for this page (pd/enrolments/extra-courses.csv)
  const codes = [...new Set([...readCodes(path.join(ROOT, 'prereqs/courses.csv')), ...readCodes(path.join(ROOT, 'pd/enrolments/extra-courses.csv'))])];
  const lastYear = process.env.MODE === 'lastyear';
  const prev = fs.existsSync(DATA) ? JSON.parse(fs.readFileSync(DATA, 'utf8')) : { meta: {}, courses: {} };
  const hist = !lastYear && fs.existsSync(HIST) ? (JSON.parse(fs.readFileSync(HIST, 'utf8')).classes || {}) : {};
  const ly = lastYear && fs.existsSync(LAST) ? JSON.parse(fs.readFileSync(LAST, 'utf8')) : { year: YEAR, courses: {} };
  let histAdded = 0;
  const want = (process.env.COURSE || '').split(/[\s,]+/).filter(Boolean).map(s => s.toUpperCase());
  const targets = want.length ? want : codes;
  const out = prev.courses || {};
  let failed = 0, shown = false;
  for (const code of targets) {
    const now = new Date().toISOString();
    try {
      const html = await getHtml(code);
      if (html === null) out[code] = { code, url: pageUrl(code), fetched: now, status: 'no-page', terms: [] };
      else {
        const p = parseCourse(html);
        if (lastYear) { const st = segmentTotals(p); if (Object.keys(st).length) ly.courses[code] = st; }
        else if (p.status === 'ok') histAdded += updateHistory(hist, code, p, Math.floor(Date.now() / 1000));
        out[code] = { code, url: pageUrl(code), fetched: now, status: p.status, terms: p.terms };
        if (p.status === 'no-availability' && !shown) { shown = true; console.log(`${code}: no "Availability" heading found. Headings seen:`, p.headings); }
      }
    } catch (e) {
      failed++; console.error(`${code} FAILED: ${e.message}`);
      out[code] = { ...(out[code] || { code, url: pageUrl(code), terms: [], status: 'error' }), error: e.message, errorAt: now };
    }
    if (!process.env.FIXTURE_DIR) await sleep(1000);
  }
  if (lastYear) {
    ly.year = YEAR; ly.generated = new Date().toISOString();
    fs.mkdirSync(path.dirname(LAST), { recursive: true });
    fs.writeFileSync(LAST, JSON.stringify(ly, null, 1) + '\n');
    console.log(`Saved last year's (${YEAR}) final numbers for ${Object.keys(ly.courses).length} course(s).`);
    if (failed && failed === targets.length) process.exit(1);
    return;
  }
  const now = new Date().toISOString();
  const meta = { year: YEAR, generated: now, fullRun: want.length ? prev.meta?.fullRun || null : now };
  const sorted = Object.fromEntries(Object.keys(out).sort().map(k => [k, out[k]]));
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  fs.writeFileSync(DATA, JSON.stringify({ meta, courses: sorted }, null, 1) + '\n');
  writeHistory(hist);
  const c = s => targets.filter(k => out[k].status === s).length;
  console.log(`Checked ${targets.length} course(s): ${c('ok')} with classes, ${c('no-classes')} with no classes listed, ${c('no-page')} with no page, ${c('no-availability')} without an Availability section, ${failed} failed. History: ${histAdded} new record(s).`);
  if (failed && failed === targets.length) process.exit(1);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
