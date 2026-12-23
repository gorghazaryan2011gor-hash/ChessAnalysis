// Formatting helpers + eval graph drawing.
import { CLASS_INFO, winPercentForColor } from './review.js';

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function fmt1(n) { return (Math.round(n * 10) / 10).toFixed(1); }

export function formatEval(ev) {
  if (!ev) return '…';
  if (ev.type === 'mate') {
    if (ev.value === 0) return ev.winner === 'w' ? 'Мат' : 'Мат';
    const n = Math.abs(ev.value);
    return ev.value > 0 ? `#${n}` : `−#${n}`;
  }
  const abs = Math.abs(ev.value);
  const s = (abs / 100).toFixed(1);
  if (s === '0.0') return '0.0';
  return (ev.value > 0 ? '+' : '−') + s;
}

export function formatEvalLong(ev) {
  if (!ev) return '—';
  if (ev.type === 'mate') {
    if (ev.value === 0) return ev.winner === 'w' ? 'мат, победа белых' : 'мат, победа чёрных';
    return ev.value > 0 ? `мат белым в ${Math.abs(ev.value)}` : `мат чёрным в ${Math.abs(ev.value)}`;
  }
  return formatEval(ev);
}

export function badgeHtml(cls, extra = '') {
  const info = CLASS_INFO[cls];
  if (!info) return '';
  return `<span class="badge ${extra}" style="background:${info.color};color:${info.fg}" title="${esc(info.label)}">${info.sym}</span>`;
}

export function playerCardHtml({ side, name, elo, acc, rating, count }) {
  const piece = side === 'w' ? 'wK' : 'bK';
  const sideLabel = side === 'w' ? 'Белые' : 'Чёрные';
  const sub = elo ? `${sideLabel} · рейтинг ${esc(elo)}` : sideLabel;
  const accHtml = acc === null || acc === undefined
    ? `<div class="acc-value" style="color:#8a8782">—</div>`
    : `<div class="acc-value">${fmt1(acc)}<span class="acc-pct">%</span></div>`;
  const ratingHtml = `<div class="acc-rating" title="Примерная оценка силы игры по точности">${rating ? '≈ ' + rating : ''}</div>`;
  return `
    <div class="player-avatar"><img src="pieces/${piece}.svg" alt=""></div>
    <div class="player-meta">
      <div class="player-name">${esc(name || (side === 'w' ? 'Белые' : 'Чёрные'))}</div>
      <div class="player-sub">${sub}</div>
    </div>
    <div class="player-acc">
      ${accHtml}
      <div class="acc-label">Точность</div>
      ${ratingHtml}
    </div>`;
}

// Plain-language explanations for the move categories shown in the "Статистика ходов" card.
export const CLASS_HELP = {
  brilliant: 'Лучший ход с жертвой материала (фигуры или качества), после которого перевес сохраняется. Один из самых редких и красивых ходов.',
  great: 'Единственное продолжение, удерживающее оценку: любой другой ход заметно уступал бы по шансам на победу.',
  best: 'Сильнейший ход по версии Stockfish.',
  excellent: 'Почти так же хорошо, как лучший ход: потеряно не больше 2 % шансов на победу.',
  good: 'Хороший ход, но у движка был вариант чуть сильнее: потеряно от 2 до 5 % шансов на победу.',
  book: 'Ход из дебютной теории: партия идёт по известному варианту (база дебютов ECO).',
  inaccuracy: 'Неточность: ход отнимает 5–10 % шансов на победу.',
  mistake: 'Ошибка: потеряно от 10 до 20 % шансов на победу.',
  miss: 'Упущенный шанс: до хода была выигрышная позиция или форсированный мат, но ход упустил победу.',
  blunder: 'Зевок: грубая ошибка, потеряно больше 20 % шансов на победу.',
};

export function statsTipHtml(cls) {
  const info = CLASS_INFO[cls];
  if (!info || !CLASS_HELP[cls]) return '';
  return `
    <div class="st-tip-head">
      ${badgeHtml(cls, 'badge-md')}
      <div class="st-tip-headinfo">
        <div class="st-tip-title">${esc(info.label)}</div>
        <div class="st-tip-sub">Значок в списке ходов: ${esc(info.sym)}</div>
      </div>
    </div>
    <div class="st-tip-text">${esc(CLASS_HELP[cls])}</div>`;
}

// names = { w: 'White player', b: 'Black player' } — shown as the column headers above the counts.
export function statsHtml(summary, names) {
  const order = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];
  const nm = side => {
    const raw = names && names[side] ? String(names[side]).trim() : '';
    return raw || (side === 'w' ? 'Белые' : 'Чёрные');
  };
  const headCell = side => {
    const full = nm(side);
    const sideLabel = side === 'w' ? 'Белые' : 'Чёрные';
    return `<th class="num st-name ${side}" scope="col" title="${esc(sideLabel + ': ' + full)}"><span class="st-nm-txt">${esc(full)}</span></th>`;
  };
  const cols = `<colgroup><col class="sc-badge"><col class="sc-lbl"><col class="sc-num"><col class="sc-num"></colgroup>`;
  const head = `<thead><tr class="stats-head"><td class="st-corner"></td><td class="st-corner"></td>${headCell('w')}${headCell('b')}</tr></thead>`;
  if (!summary) {
    return `<table class="stats-table">${cols}${head}</table><div class="stats-empty">Статистика появится после разбора партии.</div>`;
  }
  let rows = '';
  for (const cls of order) {
    const info = CLASS_INFO[cls];
    const wc = summary.w.counts[cls] || 0;
    const bc = summary.b.counts[cls] || 0;
    const dim = (wc + bc) === 0 ? ' dim' : '';
    rows += `<tr class="stats-row${dim}" data-cls="${cls}" tabindex="0" aria-label="${esc(info.label)}: белые — ${wc}, чёрные — ${bc}">
      <td class="st-badge">${badgeHtml(cls)}</td>
      <td class="lbl">${esc(info.short)}</td>
      <td class="num ${wc ? '' : 'zero'}">${wc}</td>
      <td class="num ${bc ? '' : 'zero'}">${bc}</td>
    </tr>`;
  }
  return `<table class="stats-table">${cols}${head}<tbody>${rows}</tbody></table>
    <div class="stats-note">Наведите курсор на категорию или нажмите на неё, чтобы прочитать пояснение.</div>`;
}

// Draws the evaluation graph. opts: { points:[{evalWhite}], markers:[{ply,cls}], currentPly, total, hoverPly, variation }
export function drawEvalGraph(canvas, opts) {
  const { points, markers, currentPly, total, hoverPly, variation } = opts;
  const cssW = Math.max(120, canvas.clientWidth || 600);
  const cssH = Math.max(40, canvas.clientHeight || 86);
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr);
  if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const padX = 7, top = 8, bottom = 8;
  const plotH = cssH - top - bottom;
  const midY = top + plotH / 2;
  const N = Math.max(1, total);
  const xFor = p => (total === 0 ? padX + (cssW - 2 * padX) / 2 : padX + (p / N) * (cssW - 2 * padX));
  const yForWin = w => top + (1 - w / 100) * plotH;

  const vals = [];
  for (let i = 0; i <= total; i++) {
    const ev = points[i] && points[i].evalWhite;
    vals.push(ev ? winPercentForColor(ev, 'w') : null);
  }

  // area fill: light where White is better, dark where Black is better
  for (let i = 0; i < total; i++) {
    const w0 = vals[i], w1 = vals[i + 1];
    if (w0 === null || w1 === null) continue;
    const xa = xFor(i), xb = xFor(i + 1);
    const x0 = Math.max(0, Math.floor(xa)), x1 = Math.min(cssW - 1, Math.ceil(xb));
    for (let x = x0; x <= x1; x++) {
      const t = xb > xa ? Math.min(1, Math.max(0, (x - xa) / (xb - xa))) : 0;
      const w = w0 + (w1 - w0) * t;
      const y = yForWin(w);
      if (y < midY) {
        ctx.fillStyle = 'rgba(236,234,228,0.94)';
        ctx.fillRect(x, y, 1, midY - y);
      } else if (y > midY) {
        ctx.fillStyle = 'rgba(10,9,8,0.62)';
        ctx.fillRect(x, midY, 1, y - midY);
      }
    }
  }
  // mid line
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.fillRect(0, midY, cssW, 1);

  // curve
  ctx.strokeStyle = '#f4f2ee';
  ctx.lineWidth = 1.6;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  let drawing = false;
  for (let i = 0; i <= total; i++) {
    if (vals[i] === null) { drawing = false; continue; }
    const x = xFor(i), y = yForWin(vals[i]);
    if (!drawing) { ctx.moveTo(x, y); drawing = true; } else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // classification markers
  for (const m of markers || []) {
    const w = vals[m.ply];
    if (w === null || w === undefined) continue;
    const x = xFor(m.ply), y = yForWin(w);
    ctx.beginPath();
    ctx.arc(x, y, 3.6, 0, Math.PI * 2);
    ctx.fillStyle = (CLASS_INFO[m.cls] && CLASS_INFO[m.cls].color) || '#fff';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = 'rgba(20,20,20,0.8)';
    ctx.stroke();
  }

  // hover line
  if (hoverPly !== null && hoverPly !== undefined && hoverPly >= 0 && hoverPly <= total) {
    const x = xFor(hoverPly);
    ctx.fillStyle = 'rgba(255,255,255,0.38)';
    ctx.fillRect(x - 0.5, 0, 1, cssH);
  }

  // current position marker
  if (!variation && currentPly !== null && currentPly !== undefined) {
    const x = xFor(currentPly);
    ctx.fillStyle = 'rgba(129,182,76,0.95)';
    ctx.fillRect(x - 1, 0, 2, cssH);
    const w = vals[currentPly];
    if (w !== null && w !== undefined) {
      const y = yForWin(w);
      ctx.beginPath();
      ctx.arc(x, y, 4.8, 0, Math.PI * 2);
      ctx.fillStyle = '#81b64c';
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
    }
  }
  return { xFor, padX, cssW };
}

export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
