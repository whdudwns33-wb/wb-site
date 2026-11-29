'use strict';
/* WB 국어브레인 — 학생 화면·강사 지문 보드 공용 렌더러 (순수 로직) */
var WBKORENDER = (function () {
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function markUp(line, marks) {
    var starts = new Map();
    (marks || []).forEach(function (mk) {
      if (!mk.anchorText) return;
      var at = line.indexOf(mk.anchorText);
      if (at < 0) return;
      /* 발췌에는 기호가 인쇄돼 있을 수 있고, 다른 회차는 같은 자리의 기호를 다시 넘긴다. */
      var printed = line.slice(0, at).match(/(?:[㉠-㉭]\s*)+$/);
      var start = starts.get(at) || { end: at, symbols: new Set() };
      start.end = Math.max(start.end, at + mk.anchorText.length);
      if (!printed || !printed[0].includes(mk.symbol)) start.symbols.add(mk.symbol);
      starts.set(at, start);
    });
    if (!starts.size) return esc(line);

    /* 겹치는 구절도 원문 위치를 기준으로 그려야 앞서 넣은 태그에 다음 기호가 걸리지 않는다. */
    var html = '', cursor = 0, end = 0;
    Array.from(starts.keys()).sort(function (a, b) { return a - b; }).forEach(function (at) {
      if (end > cursor && end <= at) {
        html += esc(line.slice(cursor, end)) + '</mark>';
        cursor = end;
      }
      html += esc(line.slice(cursor, at));
      var start = starts.get(at);
      start.symbols.forEach(function (symbol) { html += '<span class="sym">' + esc(symbol) + '</span>'; });
      if (end <= at) html += '<mark>';
      cursor = at;
      end = Math.max(end, start.end);
    });
    if (end > cursor) html += esc(line.slice(cursor, end)) + '</mark>';
    return html + esc(line.slice(end));
  }

  /* 날개풀이 기본값은 꺼짐 — 구절 적용·주석 복원에서 정답이 보이면 인출이 성립하지 않는다. */
  function poemHtml(w, showNotes, overrideMarks) {
    w = w || {};
    var text = w.text || {}, marks = overrideMarks || w.marks || [], notes = showNotes ? (w.lineNotes || []) : [];
    function lineHtml(line) {
      var html = markUp(line, marks);
      notes.forEach(function (nt) {
        if (line.indexOf(nt.anchor) >= 0) html += '<span class="note">↳ ' + esc(nt.note) + '</span>';
      });
      return html;
    }
    if (text.paragraphs) return text.paragraphs.map(function (para) { return '<p>' + lineHtml(para) + '</p>'; }).join('');
    return (text.stanzas || []).map(function (stz) {
      return '<div class="st">' + (stz.lines || []).map(function (ln) {
        return '<div class="ln">' + lineHtml(ln) + '</div>';
      }).join('') + '</div>';
    }).join('');
  }

  function passageHtml(pack, question) {
    pack = pack || {}; question = question || {};
    function work(id) { return (pack.works || []).filter(function (w) { return w.workId === id; })[0] || {}; }
    var set = (pack.sets || []).filter(function (s) { return s.setId === question.setId; })[0];
    if (set) {
      return (set.works || []).map(function (ref) {
        var wk = work(ref.workId);
        /* ㉠ 기호는 세트마다 다른 구절을 가리킨다 — 세트에 없을 때만 정본 것을 쓴다. */
        var sm = (set.marks || []).filter(function (mk) { return !mk.workId || mk.workId === ref.workId; });
        var source = ref.text ? { text: ref.text, marks: wk.marks } : wk;
        var body = poemHtml(source, false, sm.length ? sm : null);
        return '<div class="poem" style="margin-bottom:10px">' +
          '<div class="small muted">' + esc(ref.label || '') + ' ' + esc(wk.title || '') + ' · ' + esc(wk.author || '') + '</div>' +
          (ref.prefaceSummary ? '<div class="small muted" style="margin:6px 0">' + esc(ref.prefaceSummary) + '</div>' : '') +
          body + '</div>';
      }).join('');
    }
    var w = work(question.workId);
    return w.text ? '<div class="poem">' + poemHtml(w) + '</div>' : '';
  }

  function structureHtml(structureMap) {
    return ((structureMap && structureMap.branches) || []).map(function (b) {
      return '<div style="margin-bottom:6px"><b>' + esc(b.category) + '</b> — ' + esc((b.children || []).join(', ')) + '</div>';
    }).join('');
  }

  return { markUp: markUp, poemHtml: poemHtml, passageHtml: passageHtml, structureHtml: structureHtml };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = WBKORENDER;
