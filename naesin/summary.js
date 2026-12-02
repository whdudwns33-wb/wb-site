'use strict';
/* WB 내신브레인(영어) — 단원 「내용정리」 읽기 (순수 로직, 브라우저/Node 공용)
   pack.summary(SPEC: sections → blocks → parts) 를 목차·절 HTML 로 바꾼다.
   모든 글은 이스케이프한다 — 팩은 HWP 변환 결과라 '<' 가 그대로 들어올 수 있다.
   빈칸은 <button class="sb"> 로 가려 두고, 누르면 data-a(정답)를 보인다(화면 쪽 index.html 이 연결).
   check(summary) 는 형식이 어긋나면 그 자리를 글로 돌려준다 — 빈 배열이면 통과. */
var WBSUMMARY = (function () {
  var BLOCKS = { h: 1, p: 1, list: 1, table: 1, qa: 1 };
  var ANSWER_TITLE = /정답|answer\s*key/i;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ── 형식 검사 ── */
  function checkParts(parts, where, out) {
    if (!Array.isArray(parts) || !parts.length) { out.push(where + ': 조각 없음'); return; }
    parts.forEach(function (x, i) {
      var w = where + '[' + i + ']';
      if (!x || typeof x !== 'object') { out.push(w + ': 조각이 객체가 아님'); return; }
      var keys = ['s', 'blank', 'u'].filter(function (k) { return k in x; });
      if (keys.length !== 1) { out.push(w + ': s · blank · u 중 하나만 있어야 함'); return; }
      /* 보통 글은 공백·줄바꿈 한 칸도 뜻이 있다(굵게·밑줄 사이 띄어쓰기). 빈칸 · 밑줄은 글자가 있어야 한다 */
      var v = x[keys[0]];
      if (typeof v !== 'string' || !v || (keys[0] !== 's' && !v.trim())) out.push(w + ': 글자가 비었음');
    });
  }
  function checkBlock(b, where, out) {
    /* 종류는 문자열이고 BLOCKS 자기 키여야 한다 — 객체를 키로 쓰면 변환하다 던지고, 'constructor' 같은 상속 키가 통과한다 */
    var t = b && typeof b === 'object' ? b.t : undefined;
    if (typeof t !== 'string' || !Object.prototype.hasOwnProperty.call(BLOCKS, t)) { out.push(where + ': 모르는 블록 ' + (typeof t === 'string' ? t : typeof t)); return; }
    if (b.t === 'h') {
      if (b.level !== 2 && b.level !== 3) out.push(where + ': h level 은 2 또는 3');
      if (typeof b.text !== 'string' || !b.text.trim()) out.push(where + ': h 글자가 비었음');
    } else if (b.t === 'p') checkParts(b.parts, where + '.parts', out);
    else if (b.t === 'list') {
      if (!Array.isArray(b.items) || !b.items.length) out.push(where + ': 목록이 비었음');
      else b.items.forEach(function (it, i) { checkParts(it, where + '.items[' + i + ']', out); });
    } else if (b.t === 'table') {
      if (!Array.isArray(b.rows) || !b.rows.length) out.push(where + ': 표가 비었음');
      else b.rows.forEach(function (r, i) {
        if (!Array.isArray(r) || !r.length) { out.push(where + '.rows[' + i + ']: 행이 비었음'); return; }
        /* 표 칸은 비어 있을 수 있다(병합·빈 머리칸) — 배열이기만 하면 된다 */
        r.forEach(function (c, j) {
          if (!Array.isArray(c)) out.push(where + '.rows[' + i + '][' + j + ']: 칸이 배열이 아님');
          else if (c.length) checkParts(c, where + '.rows[' + i + '][' + j + ']', out);
        });
      });
      if (b.head != null && b.head !== 0 && b.head !== 1) out.push(where + ': head 는 0 또는 1');
    } else if (b.t === 'qa') {
      checkParts(b.q, where + '.q', out);
      checkParts(b.a, where + '.a', out);
    }
  }
  /* 팩은 바깥에서 온 자료라 어떤 모양이든 던지지 않고 오류 목록을 돌려준다(던지면 학생 앱이 교재 불러오기 오류로 멈춘다) */
  function check(summary) {
    try { return checkInner(summary); } catch (e) { return ['형식 검사 중 오류: ' + (e && e.message)]; }
  }
  function checkInner(summary) {
    var out = [];
    if (!summary || typeof summary !== 'object') return ['summary 가 객체가 아님'];
    if (summary.version !== 1) out.push('version 은 1');
    if (summary.title != null && typeof summary.title !== 'string') out.push('title 은 글자');   // Codex 3차: 글자가 아닌 제목이 화면에서 멈추지 않게
    if (!Array.isArray(summary.sections) || !summary.sections.length) { out.push('sections 가 비었음'); return out; }
    var ids = Object.create(null);
    summary.sections.forEach(function (s, i) {
      var w = 'sections[' + i + ']';
      if (!s || typeof s !== 'object') { out.push(w + ': 객체가 아님'); return; }
      if (typeof s.id !== 'string' || !s.id) out.push(w + ': id 없음');
      else if (ids[s.id]) out.push(w + ': id 겹침 ' + s.id);
      else ids[s.id] = 1;
      if (typeof s.title !== 'string' || !s.title.trim()) out.push(w + ': 제목 없음');
      else if (ANSWER_TITLE.test(s.title)) out.push(w + ': 정답 모음 쪽은 넣지 않음');
      if (!Array.isArray(s.blocks) || !s.blocks.length) out.push(w + ': 블록 없음');
      else s.blocks.forEach(function (b, j) { checkBlock(b, w + '.blocks[' + j + ']', out); });
    });
    return out;
  }
  /* 화면이 쓸 수 있는가 — 형식이 어긋난 팩에서는 입구를 숨긴다(깨진 화면을 학생에게 보이지 않는다) */
  function usable(summary) { return !!summary && check(summary).length === 0; }

  /* ── HTML ── */
  function partsHtml(parts) {
    return (parts || []).map(function (x) {
      if ('blank' in x) return '<button type="button" class="sb" data-a="' + esc(x.blank) + '" aria-label="빈칸 — 눌러서 정답 보기" aria-pressed="false">' +
        '<span class="sbq" aria-hidden="true">' + '　'.repeat(Math.min(Math.max(String(x.blank).length, 2), 8)) + '</span></button>';
      if ('u' in x) return '<u>' + esc(x.u) + '</u>';
      return x.b ? '<b>' + esc(x.s) + '</b>' : esc(x.s);
    }).join('');
  }
  function blockHtml(b) {
    if (b.t === 'h') return b.level === 2 ? '<h3 class="sh2">' + esc(b.text) + '</h3>' : '<h4 class="sh3">' + esc(b.text) + '</h4>';
    if (b.t === 'p') return '<p>' + partsHtml(b.parts) + '</p>';
    if (b.t === 'list') return '<ul>' + b.items.map(function (it) { return '<li>' + partsHtml(it) + '</li>'; }).join('') + '</ul>';
    if (b.t === 'table') {
      return '<div class="stw"><table>' + b.rows.map(function (r, i) {
        var tag = b.head === 1 && i === 0 ? 'th' : 'td';
        return '<tr>' + r.map(function (c) { return '<' + tag + '>' + partsHtml(c) + '</' + tag + '>'; }).join('') + '</tr>';
      }).join('') + '</table></div>';
    }
    if (b.t === 'qa') {
      return '<div class="sqa"><p>' + partsHtml(b.q) + '</p>' +
        '<button type="button" class="btn sqb" aria-expanded="false">정답 보기</button>' +
        '<p class="sqaa" hidden><b>정답</b> ' + partsHtml(b.a) + '</p></div>';
    }
    return '';
  }
  function tocHtml(summary) {
    return '<ol class="stoc">' + summary.sections.map(function (s, i) {
      return '<li><button type="button" data-si="' + i + '">' + esc(s.title) + '</button></li>';
    }).join('') + '</ol>';
  }
  function sectionHtml(summary, i) {
    var s = summary.sections[i];
    if (!s) return '';
    return '<h2 class="stt">' + esc(s.title) + '</h2>' + s.blocks.map(blockHtml).join('');
  }
  /* 숫자 — 목차 머리와 「빈칸 모두 보기」 단추가 쓴다 */
  function counts(summary) {
    var c = { sections: 0, blanks: 0, qa: 0, tables: 0 };
    function walk(parts) { (parts || []).forEach(function (x) { if (x && 'blank' in x) c.blanks++; }); }
    (summary.sections || []).forEach(function (s) {
      c.sections++;
      (s.blocks || []).forEach(function (b) {
        if (b.t === 'p') walk(b.parts);
        else if (b.t === 'list') (b.items || []).forEach(walk);
        else if (b.t === 'table') { c.tables++; (b.rows || []).forEach(function (r) { r.forEach(walk); }); }
        else if (b.t === 'qa') { c.qa++; walk(b.q); }
      });
    });
    return c;
  }

  return { check: check, usable: usable, esc: esc, partsHtml: partsHtml, blockHtml: blockHtml, tocHtml: tocHtml, sectionHtml: sectionHtml, counts: counts };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = WBSUMMARY;
