// Main application: state, server API, review orchestration, rendering, events.
import {
  Chess, CLASS_INFO, ERROR_CLASSES, lineEvalWhite, terminalEvalWhite, classifyMove, summarize,
  pvToSan, uciToSan, terminalOf, winPercentForColor,
} from './review.js';
import { BoardView } from './board.js';
import { parsePgn, buildModel, DEMO_PGN, headerGet, displayResult } from './pgn.js';
import { esc, formatEval, formatEvalLong, badgeHtml, playerCardHtml, statsHtml, statsTipHtml, drawEvalGraph, fmt1 } from './ui.js';

const $ = id => document.getElementById(id);

const PRESETS = {
  fast:   { key: 'fast',   label: 'Быстро',   desc: 'глубина 14 · до 0.3 с на ход — для длинных партий', depth: 14, movetime: 300,  multipv: 2 },
  normal: { key: 'normal', label: 'Стандарт', desc: 'глубина 18 · до 0.8 с на ход — рекомендуемый баланс', depth: 18, movetime: 800,  multipv: 2 },
  deep:   { key: 'deep',   label: 'Глубоко',  desc: 'глубина 22 · до 2 с на ход — точнее, но дольше', depth: 22, movetime: 2000, multipv: 3 },
  max:    { key: 'max',    label: 'Максимум', desc: 'глубина 26 · до 5 с на ход — максимальная точность', depth: 26, movetime: 5000, multipv: 3 },
};

const LS_SETTINGS = 'chessReview.settings.v1';
const LS_LAST = 'chessReview.lastPgn.v1';

const S = {
  openings: null,
  server: null,
  statusLoaded: false,
  model: null,
  review: null,
  ply: 0,
  mode: 'game',
  variation: null,
  orientation: 'w',
  showArrows: true,
  activeTab: 'review',
  live: new Map(),
  liveStatus: 'idle',
  liveFen: null,
  liveError: null,
  reviewAbort: null,
  autoTimer: null,
  graphGeo: null,
  hoverPly: null,
  settings: { preset: 'normal', threads: null, hash: null },
  boardView: null,
  statsTipEl: null,
  statsTip: { cls: null, pinned: false },
  _statsSig: null,
  _reviewRaf: null,
  _lastBlockedToast: 0,
  _saveTimer: null,
  _fitRaf: null,
  _panelKey: null,
  _statusKey: null,
  _reviewSeq: 0,
};

// ------------------------------------------------------------------ small helpers

function toast(message, type = 'info', ms = 4200) {
  const host = $('toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 350); }, ms);
}

function humanError(msg) {
  const m = String(msg || '');
  if (/not found|не найден/i.test(m)) return 'Stockfish не найден. Проверьте путь к движку (enginePath в config.json).';
  if (/Failed to fetch|NetworkError|Load failed|fetch/i.test(m)) return 'Нет связи с локальным сервером. Перезапустите приложение (start.cmd).';
  if (/bad-fen/i.test(m)) return 'Некорректная позиция.';
  return m;
}

function pluralMoves(n) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return n + ' ходов';
  if (b === 1) return n + ' ход';
  if (b >= 2 && b <= 4) return n + ' хода';
  return n + ' ходов';
}

function getPreset() { return PRESETS[S.settings.preset] || PRESETS.normal; }

function loadSettings() {
  try {
    const raw = localStorage.getItem(LS_SETTINGS);
    if (!raw) return;
    const s = JSON.parse(raw);
    if (s && PRESETS[s.preset]) S.settings.preset = s.preset;
    // null/undefined mean "use the server default" — guard before numeric coercion
    // (+null === 0 would otherwise turn "auto" threads into 1 thread on reload).
    if (s && s.threads != null && s.threads !== '' && Number.isFinite(+s.threads)) S.settings.threads = Math.max(1, Math.min(16, Math.round(+s.threads)));
    if (s && s.hash != null && s.hash !== '' && Number.isFinite(+s.hash)) S.settings.hash = Math.round(+s.hash);
    if (s && typeof s.showArrows === 'boolean') S.showArrows = s.showArrows;
  } catch (e) { /* ignore */ }
}

function saveSettings() {
  try {
    localStorage.setItem(LS_SETTINGS, JSON.stringify({ ...S.settings, showArrows: S.showArrows }));
  } catch (e) { /* ignore */ }
}

function threadsNow() { return S.settings.threads || (S.server && S.server.settings && S.server.settings.threads) || 4; }
function hashNow() { return S.settings.hash || (S.server && S.server.settings && S.server.settings.hash) || 256; }

function normalizeLines(lines) {
  return (lines || []).map(l => ({
    ...l,
    pv: Array.isArray(l.pv) ? l.pv : (l.pv ? [l.pv] : []),
  })).sort((a, b) => (a.multipv || 0) - (b.multipv || 0));
}

// ------------------------------------------------------------------ game / display model

function findKingSquare(chess, color) {
  for (const row of chess.board()) {
    for (const cell of row) {
      if (cell && cell.type === 'k' && cell.color === color) return cell.square;
    }
  }
  return null;
}

function getDisplay() {
  const m = S.model;
  if (!m) return null;
  if (S.mode === 'variation' && S.variation) {
    const v = S.variation;
    const k = v.fens.length - 1;
    const fen = v.fens[k];
    const g = new Chess(fen);
    return {
      fen, turn: g.turn(), isVariation: true, varIndex: k, basePly: v.basePly,
      lastMove: v.moves[k - 1] ? { from: v.moves[k - 1].from, to: v.moves[k - 1].to } : null,
      terminal: terminalOf(g),
    };
  }
  const p = S.ply;
  const pos = m.positions[p];
  let lastMove = null;
  if (p > 0) { const mv = m.moves[p - 1]; lastMove = { from: mv.from, to: mv.to }; }
  return { fen: pos.fen, turn: pos.turn, isVariation: false, ply: p, lastMove, terminal: pos.terminal };
}

function evalWhiteAtPly(p) {
  const m = S.model;
  if (!m) return null;
  const pos = m.positions[p];
  if (pos.terminal) return terminalEvalWhite(pos);
  const a = S.review && S.review.analysis ? S.review.analysis[p] : null;
  if (a) {
    if (a.evalWhite) return a.evalWhite;
    if (a.lines && a.lines.length) return lineEvalWhite(a.lines[0], pos.turn);
  }
  return null;
}

function displayEval(disp) {
  if (!disp) return null;
  if (disp.terminal) return terminalEvalWhite({ terminal: disp.terminal });
  const live = S.live.get(disp.fen);
  if (disp.isVariation) {
    if (live && live.lines && live.lines.length) return lineEvalWhite(live.lines[0], disp.turn);
    return null;
  }
  const a = S.review && S.review.analysis ? S.review.analysis[disp.ply] : null;
  if (a) {
    if (a.evalWhite) return a.evalWhite;
    if (a.lines && a.lines.length) return lineEvalWhite(a.lines[0], disp.turn);
  }
  if (live && live.lines && live.lines.length) return lineEvalWhite(live.lines[0], disp.turn);
  return null;
}

function isReviewRunning() { return !!(S.review && S.review.status === 'running'); }

function getEngineArrows(disp) {
  if (!S.showArrows || !disp) return [];
  const arrows = [];
  const uciArrow = (u, color) => {
    if (u && u.length >= 4 && u !== '(none)') arrows.push({ from: u.slice(0, 2), to: u.slice(2, 4), color });
  };
  if (disp.isVariation) {
    const lv = S.live.get(disp.fen);
    const u = (lv && (lv.bestmove !== '(none)' ? lv.bestmove : (lv.lines[0] && lv.lines[0].pv[0]))) || null;
    uciArrow(u, '#81b64c');
    return arrows;
  }
  const p = disp.ply;
  const m = S.model;
  const rev = S.review;
  if (p >= 1) {
    const res = rev && rev.results ? rev.results[p - 1] : null;
    const mv = m.moves[p - 1];
    if (res) {
      if (ERROR_CLASSES.has(res.cls)) {
        if (res.bestUci && res.bestUci !== mv.uci) uciArrow(res.bestUci, '#f7c631');
      } else if (['brilliant', 'great', 'best', 'excellent'].includes(res.cls)) {
        arrows.push({ from: mv.from, to: mv.to, color: CLASS_INFO[res.cls].color });
      }
      return arrows;
    }
  }
  if (p === 0) {
    const a = rev && rev.analysis ? rev.analysis[0] : null;
    if (a) {
      const u = a.bestmove && a.bestmove !== '(none)' ? a.bestmove : (a.lines[0] && a.lines[0].pv[0]);
      uciArrow(u, '#81b64c');
      return arrows;
    }
  }
  const lv = S.live.get(disp.fen);
  if (lv) {
    const u = lv.bestmove && lv.bestmove !== '(none)' ? lv.bestmove : (lv.lines[0] && lv.lines[0].pv[0]);
    uciArrow(u, '#81b64c');
  }
  return arrows;
}

function getCurrentLines(disp) {
  const live = S.live.get(disp.fen);
  const liveLines = live && live.lines && live.lines.length ? live.lines : null;
  let revLines = null;
  if (!disp.isVariation && S.review && S.review.analysis && S.review.analysis[disp.ply]) {
    const a = S.review.analysis[disp.ply];
    if (a.lines && a.lines.length) revLines = a.lines;
  }
  if (liveLines && revLines) {
    const ld = live.depth || (liveLines[0] && liveLines[0].depth) || 0;
    const rd = (revLines[0] && revLines[0].depth) || 0;
    if (live.explicit || ld >= rd) return { lines: liveLines, source: 'live', depth: ld };
    return { lines: revLines, source: 'review', depth: rd };
  }
  if (liveLines) return { lines: liveLines, source: 'live', depth: live.depth || liveLines[0].depth };
  if (revLines) return { lines: revLines, source: 'review', depth: revLines[0].depth };
  return { lines: [], source: null, depth: null };
}

// ------------------------------------------------------------------ navigation / autoplay

function stopAutoplay() {
  if (S.autoTimer) { clearInterval(S.autoTimer); S.autoTimer = null; }
  const b = $('btnPlay');
  if (b) { b.classList.remove('playing'); b.innerHTML = '▶ Авто'; }
}

function toggleAutoplay() {
  if (S.autoTimer) { stopAutoplay(); return; }
  if (!S.model || S.mode === 'variation') return;
  const N = S.model.moves.length;
  if (N === 0) return;
  if (S.ply >= N) goToPly(0);
  S.autoTimer = setInterval(() => {
    if (!S.model || S.mode === 'variation' || S.ply >= S.model.moves.length) { stopAutoplay(); return; }
    goToPly(S.ply + 1);
    if (S.ply >= S.model.moves.length) stopAutoplay();
  }, 950);
  renderControls();
}

function goToPly(p) {
  if (!S.model) return;
  if (S.mode === 'variation') { S.mode = 'game'; S.variation = null; }
  const N = S.model.moves.length;
  S.ply = Math.max(0, Math.min(N, p));
  S.hoverPly = null;
  hideGraphTip();
  renderAll();
  ensureEngineTabAnalysis();
  maybeAutoAnalyzeLive();
}

function maybeAutoAnalyzeLive() {
  if (!S.model || S.mode === 'variation' || isReviewRunning()) return;
  const disp = getDisplay();
  if (!disp || disp.terminal) return;
  const a = S.review && S.review.analysis ? S.review.analysis[disp.ply] : null;
  if (a && a.lines && a.lines.length) return;
  if (a && a.local) return;
  if (S.live.has(disp.fen)) return;
  if (S.liveStatus === 'loading') return;
  if (!S.server || !S.server.engineFound) return;
  analyzeLive();
}

function nextPly() {
  if (!S.model || S.mode === 'variation') return;
  if (S.ply < S.model.moves.length) goToPly(S.ply + 1);
}

function prevPly() {
  if (!S.model) return;
  if (S.mode === 'variation') { undoVariationMove(); return; }
  if (S.ply > 0) goToPly(S.ply - 1);
}

// ------------------------------------------------------------------ variation mode

function exitVariation(silent = false) {
  if (S.mode !== 'variation') return;
  const base = S.variation ? S.variation.basePly : S.ply;
  S.mode = 'game';
  S.variation = null;
  if (!silent && S.model) S.ply = Math.max(0, Math.min(base, S.model.moves.length));
}

function undoVariationMove() {
  if (S.mode !== 'variation' || !S.variation) return;
  const v = S.variation;
  if (v.moves.length === 0) { exitVariation(); renderAll(); return; }
  v.moves.pop();
  v.fens.pop();
  try { v.game.undo(); } catch (e) { /* ignore */ }
  S.liveStatus = 'idle'; S.liveError = null;
  renderAll();
  if (!terminalOf(v.game)) analyzeLive();
}

// ==== PART 1 FIX: playUciAsVariation uses board-move path when already in a variation ====

function playUciAsVariation(basePly, uci) {
  if (!S.model) return;
  if (isReviewRunning()) { toast('Движок занят разбором партии. Дождитесь окончания или нажмите «Стоп».', 'info'); return; }
  if (!uci || uci.length < 4) return;
  if (S.mode === 'variation') {
    onBoardMove(uci.slice(0, 2), uci.slice(2, 4), uci.length > 4 ? uci[4] : null);
    return;
  }
  const m = S.model;
  const baseFen = m.positions[basePly].fen;
  const g = new Chess(baseFen);
  let mv = null;
  try { mv = g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.length > 4 ? uci[4] : undefined }); } catch (e) { mv = null; }
  if (!mv) { toast('Этот ход недоступен в данной позиции', 'error'); return; }
  stopAutoplay();
  S.liveStatus = 'idle'; S.liveError = null;
  S.variation = {
    basePly,
    game: g,
    moves: [{ san: mv.san, uci: mv.from + mv.to + (mv.promotion || ''), from: mv.from, to: mv.to, color: mv.color, moveNumber: parseInt(baseFen.split(' ')[5], 10) || 1 }],
    fens: [baseFen, g.fen()],
  };
  S.mode = 'variation';
  S.hoverPly = null;
  renderAll();
  if (!terminalOf(g)) analyzeLive();
}

function onBoardMove(from, to, promo) {
  const disp = getDisplay();
  if (!disp || disp.terminal) return;
  if (S.mode !== 'variation' && isReviewRunning()) { onBlocked(); return; }
  let g, movesList, fens;
  if (S.mode === 'variation' && S.variation) {
    g = S.variation.game; movesList = S.variation.moves; fens = S.variation.fens;
  } else {
    const basePly = S.ply;
    const startFen = S.model.positions[S.ply].fen;
    g = new Chess(startFen);
    movesList = [];
    fens = [startFen];
    S.variation = { basePly, game: g, moves: movesList, fens };
    S.mode = 'variation';
  }
  const moveNumber = parseInt(fens[fens.length - 1].split(' ')[5], 10) || 1;
  let mv = null;
  try { mv = g.move({ from, to, promotion: promo || undefined }); } catch (e) { mv = null; }
  if (!mv) { toast('Недопустимый ход', 'error'); return; }
  movesList.push({ san: mv.san, uci: mv.from + mv.to + (mv.promotion || ''), from: mv.from, to: mv.to, color: mv.color, moveNumber });
  fens.push(g.fen());
  stopAutoplay();
  S.liveStatus = 'idle'; S.liveError = null;
  S.hoverPly = null;
  renderAll();
  if (!terminalOf(g)) analyzeLive();
}

function onBlocked() {
  const now = Date.now();
  if (now - S._lastBlockedToast < 2600) return;
  S._lastBlockedToast = now;
  if (!S.server || !S.server.engineFound) {
    toast('Stockfish не найден — анализ недоступен.', 'error');
  } else if (isReviewRunning()) {
    toast('Идёт разбор партии. Дождитесь окончания или нажмите «Стоп», чтобы пробовать ходы на доске.', 'info');
  } else if (S.model && S.mode === 'game' && S.ply >= S.model.moves.length) {
    toast('Это конец партии. Стрелки ← → вернут к предыдущим позициям — там можно пробовать другие ходы.', 'info');
  }
}

// ------------------------------------------------------------------ live (interactive) analysis

async function analyzeLive({ force = false } = {}) {
  const disp = getDisplay();
  if (!disp) return;
  const fen = disp.fen;
  if (isReviewRunning()) { toast('Движок занят разбором партии. Дождитесь окончания или нажмите «Стоп».', 'info'); return; }
  if (disp.terminal) return;
  if (S.liveStatus === 'loading' && S.liveFen === fen && !force) return;
  if (!force && S.live.has(fen)) { refreshActiveViews(); return; }
  if (!S.server || !S.server.engineFound) { toast('Stockfish не найден — анализ позиций недоступен.', 'error'); return; }

  S.liveStatus = 'loading'; S.liveFen = fen; S.liveError = null;
  renderEvalBar();
  if (S.activeTab === 'engine') renderEnginePanel();
  if (S.activeTab === 'review') renderReviewPanel();

  const preset = getPreset();
  const params = {
    fen,
    depth: Math.max(20, preset.depth),
    movetime: Math.max(1200, preset.movetime),
    multipv: 3,
    threads: threadsNow(),
    hash: hashNow(),
  };
  try {
    const r = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Chess-Review': '1' },
      body: JSON.stringify(params),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
    const lines = normalizeLines(j.lines);
    S.live.set(fen, { lines, bestmove: j.bestmove, depth: (lines[0] && lines[0].depth) || params.depth, engine: j.engine, at: Date.now(), explicit: !!force });
    if (S.liveFen === fen) { S.liveStatus = 'idle'; S.liveError = null; }
  } catch (e) {
    if (S.liveFen === fen) { S.liveStatus = 'error'; S.liveError = humanError(e.message); }
    toast('Не удалось проанализировать позицию: ' + humanError(e.message), 'error');
  } finally {
    if (S.liveFen === fen) {
      if (S.liveStatus === 'loading') S.liveStatus = 'idle';
      refreshActiveViews();
    }
  }
}

function refreshActiveViews() {
  if (!S.model) return;
  renderBoard();
  renderEvalBar();
  renderGraph();
  if (S.activeTab === 'engine') renderEnginePanel();
  if (S.activeTab === 'review') renderReviewPanel();
}

function ensureEngineTabAnalysis() {
  if (S.activeTab !== 'engine' || !S.model || isReviewRunning()) return;
  const disp = getDisplay();
  if (!disp || disp.terminal) return;
  if (S.live.has(disp.fen)) return;
  if (!disp.isVariation && S.review && S.review.analysis && S.review.analysis[disp.ply] && S.review.analysis[disp.ply].lines && S.review.analysis[disp.ply].lines.length) return;
  analyzeLive();
}

// ------------------------------------------------------------------ review (whole game) analysis

async function refreshStatus() {
  try {
    const r = await fetch('/api/status');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    S.server = await r.json();
    if (S.server && S.server.app !== 'chess-review') throw new Error('unexpected server');
  } catch (e) {
    S.server = { ok: false, engineFound: false, engineError: humanError(e.message), engine: {} };
  }
  S.statusLoaded = true;
  updateEngineLabel();
  renderWelcome();
  renderSettingsModal();
}

function updateEngineLabel() {
  const el = $('engineLabel');
  if (!el) return;
  if (S.server && S.server.engineFound) {
    el.textContent = `${(S.server.engine && S.server.engine.name) || 'Stockfish'} · ${threadsNow()} потоков · Hash ${hashNow()} МБ`;
  } else if (S.statusLoaded) {
    el.textContent = 'Stockfish не найден';
  }
}

function handleReviewMessage(msg, review) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'engine') { review.engineName = msg.name || review.engineName; return; }
  if (msg.type === 'error') { review.error = msg.message || 'engine error'; return; }
  if (msg.type === 'pos') {
    const p = review.jobPlies[msg.index];
    if (p === undefined) return;
    review.done = Math.max(review.done, msg.index + 1);
    if (msg.error) return;
    const lines = normalizeLines(msg.lines);
    review.analysis[p] = { lines, bestmove: msg.bestmove };
    tryClassify(p - 1);
    tryClassify(p);
    scheduleReviewUI();
  }
}

function tryClassify(moveIdx) {
  const rev = S.review;
  const m = S.model;
  if (!rev || !m) return;
  if (moveIdx < 0 || moveIdx >= m.moves.length) return;
  if (rev.results[moveIdx]) return;
  const before = rev.analysis[moveIdx];
  const after = rev.analysis[moveIdx + 1];
  if (!before || !after) return;
  if (!before.lines || !before.lines.length) return;
  const mv = m.moves[moveIdx];
  const beforePos = m.positions[moveIdx];
  const afterPos = m.positions[moveIdx + 1];
  const beforeEvalWhite = before.evalWhite || lineEvalWhite(before.lines[0], beforePos.turn);
  const afterEvalWhite = after.evalWhite || lineEvalWhite(after.lines[0], afterPos.turn);
  if (!beforeEvalWhite || !afterEvalWhite) return;
  const bestUci = before.bestmove && before.bestmove !== '(none)' ? before.bestmove : ((before.lines[0].pv && before.lines[0].pv[0]) || null);
  const res = classifyMove({
    mover: mv.color,
    uciPlayed: mv.uci,
    bestUci,
    legalCountBefore: beforePos.legalCount,
    beforeEvalWhite,
    afterEvalWhite,
    beforeLines: before.lines,
    inBook: (moveIdx + 1) <= m.bookPlies,
    fenBefore: beforePos.fen,
    pv: before.lines[0].pv || [],
  });
  res.bestUci = bestUci && bestUci !== mv.uci ? bestUci : null;
  rev.results[moveIdx] = res;
  rev.summary = summarize(rev.results, m.moves);
}

function scheduleReviewUI() {
  if (S._reviewRaf) return;
  S._reviewRaf = requestAnimationFrame(() => {
    S._reviewRaf = null;
    const rev = S.review;
    if (!rev || !S.model) return;
    renderLeft();
    renderMoves();
    renderGraph();
    renderStatus();
    renderBoard();
    renderEvalBar();
    if (S.activeTab === 'review') renderReviewPanel();
    if (S.activeTab === 'engine') renderEnginePanel();
    scrollActiveMove();
  });
}

function stopReview() {
  const rev = S.review;
  if (!rev || rev.status !== 'running') return;
  rev.status = 'aborted';
  if (S.reviewAbort) { try { S.reviewAbort.abort(); } catch (e) { /* ignore */ } S.reviewAbort = null; }
  rev.summary = summarize(rev.results, S.model.moves);
  renderAll();
  toast('Разбор остановлен. Можно пробовать ходы на доске или запустить разбор заново.', 'info');
}

async function startReview() {
  const m = S.model;
  if (!m) return;
  if (isReviewRunning()) return;
  stopAutoplay();
  exitVariation(true);
  if (!S.server) await refreshStatus();
  const N = m.moves.length;
  const preset = getPreset();
  const rev = {
    id: ++S._reviewSeq,
    status: 'running', total: N + 1, done: 0,
    analysis: new Array(N + 1).fill(null),
    results: new Array(N).fill(null),
    summary: summarize(new Array(N).fill(null), m.moves),
    engineName: (S.server && S.server.engine && S.server.engine.name) || 'Stockfish',
    error: null, startedAt: Date.now(),
  };
  for (let p = 0; p <= N; p++) {
    if (m.positions[p].terminal) rev.analysis[p] = { local: true, evalWhite: terminalEvalWhite(m.positions[p]), lines: [], bestmove: null };
  }
  const jobPlies = [];
  for (let p = 0; p <= N; p++) if (!rev.analysis[p]) jobPlies.push(p);
  rev.jobPlies = jobPlies;
  rev.engineTotal = jobPlies.length;
  S.review = rev;
  S.liveStatus = 'idle'; S.liveError = null;
  S.hoverPly = null;
  if (S.ply > N) S.ply = N;

  if (!jobPlies.length) { rev.status = 'done'; renderAll(); return; }
  if (!S.server || !S.server.engineFound) {
    rev.status = 'error';
    rev.error = 'Stockfish не найден. Проверьте путь к движку (enginePath в config.json) и перезапустите приложение.';
    renderAll();
    return;
  }
  renderAll();

  const ctrl = new AbortController();
  S.reviewAbort = ctrl;
  try {
    const resp = await fetch('/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Chess-Review': '1' },
      signal: ctrl.signal,
      body: JSON.stringify({
        positions: jobPlies.map(p => m.positions[p].fen),
        depth: preset.depth,
        movetime: preset.movetime,
        multipv: Math.max(2, preset.multipv),
        threads: threadsNow(),
        hash: hashNow(),
        hardSeconds: 1800,
      }),
    });
    if (!resp.ok || !resp.body) {
      let t = '';
      try { t = await resp.text(); } catch (e) { /* ignore */ }
      throw new Error('HTTP ' + resp.status + (t ? ' ' + t.slice(0, 140) : ''));
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg = null;
        try { msg = JSON.parse(line); } catch (e) { msg = null; }
        if (msg && S.review === rev) handleReviewMessage(msg, rev);
      }
    }
    if (S.review === rev && rev.status === 'running') {
      if (rev.error) { rev.status = 'error'; rev.error = humanError(rev.error); }
      else if (rev.done >= rev.engineTotal) rev.status = 'done';
      else rev.status = 'aborted';
    }
  } catch (err) {
    if (S.review === rev) {
      if (err && err.name === 'AbortError') {
        if (rev.status === 'running') rev.status = 'aborted';
      } else {
        rev.status = 'error';
        rev.error = humanError(err && err.message);
      }
    }
  } finally {
    if (S.reviewAbort === ctrl) S.reviewAbort = null;
    if (S.review === rev) {
      rev.elapsed = (Date.now() - rev.startedAt) / 1000;
      rev.summary = summarize(rev.results, m.moves);
      renderAll();
    }
  }
}

// ------------------------------------------------------------------ loading games

function extractNamesQuick(raw) {
  const w = /\[White\s+"([^"]*)"\]/.exec(raw);
  const b = /\[Black\s+"([^"]*)"\]/.exec(raw);
  return { w: w ? w[1] : '', b: b ? b[1] : '' };
}

function loadGame(raw, { autoReview = true, remember = true } = {}) {
  let model;
  try {
    const loaded = parsePgn(raw);
    model = buildModel(loaded, S.openings || {});
  } catch (e) {
    toast('Не удалось загрузить партию: ' + (e && e.message ? e.message : 'ошибка PGN'), 'error', 6000);
    return false;
  }
  stopAutoplay();
  if (S.reviewAbort) { try { S.reviewAbort.abort(); } catch (e) { /* ignore */ } S.reviewAbort = null; }
  S.model = model;
  S.review = null;
  S.ply = 0;
  S.mode = 'game';
  S.variation = null;
  S.live = new Map();
  S.liveStatus = 'idle'; S.liveFen = null; S.liveError = null;
  S.hoverPly = null;
  S._panelKey = null;
  S._statusKey = null;
  S._statsSig = null;
  hideStatsTip();
  S.orientation = 'w';
  S.activeTab = 'review';
  syncTabs();
  if (remember) {
    try {
      if (raw.length < 250000) localStorage.setItem(LS_LAST, raw);
      else localStorage.removeItem(LS_LAST);
    } catch (e) { /* ignore */ }
  }
  $('welcome').classList.add('hidden');
  document.title = gameTitle(model) + ' — Разбор партии';
  fitBoard();
  renderAll();
  if (autoReview) startReview();
  else ensureEngineTabAnalysis();
  return true;
}

function gameTitle(model) {
  const w = headerGet(model.headers, 'White') || 'Белые';
  const b = headerGet(model.headers, 'Black') || 'Чёрные';
  return `${w} — ${b}`;
}

// ------------------------------------------------------------------ rendering: board, eval bar, controls, left column, moves, graph

function setupBoardView() {
  S.boardView = new BoardView({
    boardEl: $('board'), squaresEl: $('squares'), arrowsEl: $('arrows'), promoEl: $('promo'),
    callbacks: { onMove: onBoardMove, onBlocked },
  });
}

function renderAll() {
  if (!S.model) return;
  syncTabs();
  renderLeft();
  renderBoard();
  renderEvalBar();
  renderControls();
  renderMoves();
  renderGraph();
  renderStatus();
  if (S.activeTab === 'review') renderReviewPanel();
  else if (S.activeTab === 'engine') renderEnginePanel();
  if (S.activeTab === 'moves') scrollActiveMove();
}

function renderBoard() {
  const disp = getDisplay();
  if (!disp) return;
  const g = new Chess(disp.fen);
  const checkSquare = (!disp.terminal && g.inCheck()) ? findKingSquare(g, disp.turn) : null;
  const canMove = !disp.terminal && (S.mode === 'variation' || !isReviewRunning());
  S.boardView.update({
    fen: disp.fen, orientation: S.orientation, positionKey: disp.fen,
    lastMove: disp.lastMove, checkSquare, arrows: getEngineArrows(disp), canMove,
  });
  const el = $('boardResult');
  if (disp.terminal) {
    let text;
    if (disp.terminal.type === 'checkmate') {
      text = 'Мат! ' + (disp.terminal.winner === 'w' ? 'Победа белых' : 'Победа чёрных');
    } else {
      const reasons = { stalemate: 'пат', material: 'недостаточно материала', repetition: 'троекратное повторение', '50-move': 'правило 50 ходов' };
      text = 'Ничья' + (disp.terminal.reason ? ' · ' + (reasons[disp.terminal.reason] || '') : '');
    }
    el.textContent = text;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function renderEvalBar() {
  const disp = getDisplay();
  const fill = $('evalFill'), label = $('evalLabel');
  if (!disp || !fill || !label) return;
  const ev = displayEval(disp);
  if (!ev) {
    fill.style.height = '50%';
    label.textContent = '…';
    label.className = 'evalbar-label bottom';
    label.style.fontSize = '10.5px';
    return;
  }
  const w = winPercentForColor(ev, 'w');
  fill.style.height = Math.max(1.5, Math.min(100, w)) + '%';
  const text = formatEval(ev);
  label.textContent = text;
  label.className = 'evalbar-label ' + (w >= 50 ? 'bottom' : 'top');
  label.style.fontSize = text.length > 4 ? '8.5px' : (text.length > 3 ? '9.5px' : '10.5px');
}

function renderControls() {
  if (!S.model) return;
  const N = S.model.moves.length;
  const inVar = S.mode === 'variation';
  const first = $('btnFirst'), prev = $('btnPrev'), next = $('btnNext'), last = $('btnLast'), play = $('btnPlay');
  if (inVar) {
    first.disabled = true; last.disabled = true; next.disabled = true; prev.disabled = false; play.disabled = true;
    prev.title = 'Отменить ход варианта (←)';
  } else {
    first.disabled = S.ply === 0; prev.disabled = S.ply === 0; next.disabled = S.ply >= N; last.disabled = S.ply >= N; play.disabled = N === 0;
    prev.title = 'Назад (←)';
  }
  play.classList.toggle('playing', !!S.autoTimer);
  play.innerHTML = S.autoTimer ? '⏸ Пауза' : '▶ Авто';
  $('btnArrows').classList.toggle('active', S.showArrows);
  const banner = $('variationBanner');
  if (inVar && S.variation) {
    banner.classList.remove('hidden');
    $('variationText').textContent = variationText();
  } else {
    banner.classList.add('hidden');
  }
}

function variationText() {
  const v = S.variation;
  if (!v) return '';
  if (!v.moves.length) return 'Вариант от позиции после хода ' + v.basePly;
  const first = v.moves[0];
  const prefix = first.moveNumber + (first.color === 'w' ? '.' : '…');
  return 'Вариант: ' + prefix + ' ' + v.moves.map(m => m.san).join(' ');
}

// Player cards are updated in place (only accuracy/rating text changes while a review runs),
// so avatar images are not recreated on every progress update.
function updatePlayerCard(el, p) {
  if (!el) return;
  const sig = p.side + '|' + p.name + '|' + p.elo;
  el.className = 'card player-card side-' + p.side;
  if (el.dataset.sig !== sig) {
    el.dataset.sig = sig;
    el.innerHTML = playerCardHtml({ side: p.side, name: p.name, elo: p.elo, acc: null });
  }
  const accEl = el.querySelector('.acc-value');
  if (accEl) {
    if (p.acc === null || p.acc === undefined) {
      accEl.innerHTML = '—';
      accEl.style.color = '#8a8782';
    } else {
      accEl.innerHTML = fmt1(p.acc) + '<span class="acc-pct">%</span>';
      accEl.style.color = '';
    }
  }
  const ratingEl = el.querySelector('.acc-rating');
  if (ratingEl) ratingEl.textContent = p.rating ? ('≈ ' + p.rating) : '';
}

function renderLeft() {
  const m = S.model;
  if (!m) return;
  const summary = S.review ? S.review.summary : null;
  const mk = (side) => {
    const isW = side === 'w';
    return {
      side,
      name: headerGet(m.headers, isW ? 'White' : 'Black') || (isW ? 'Белые' : 'Чёрные'),
      elo: headerGet(m.headers, isW ? 'WhiteElo' : 'BlackElo'),
      acc: summary ? summary[side].accuracy : null,
      rating: summary ? summary[side].rating : null,
    };
  };
  const w = mk('w'), b = mk('b');
  const top = S.orientation === 'w' ? b : w;
  const bottom = S.orientation === 'w' ? w : b;
  updatePlayerCard($('cardTop'), top);
  updatePlayerCard($('cardBottom'), bottom);

  const h = m.headers;
  let openingHtml;
  if (m.opening) {
    openingHtml = `<div class="gi-opening"><span class="eco">${esc(m.opening.eco)}</span>${esc(m.opening.name)}${m.bookPlies ? ` <span class="gi-theory">· теория до хода ${Math.ceil(m.bookPlies / 2)}</span>` : ''}</div>`;
  } else {
    openingHtml = `<div class="gi-opening" style="color:var(--muted)">Дебют вне книги</div>`;
  }
  const meta = [];
  const ev = headerGet(h, 'Event'), site = headerGet(h, 'Site'), date = headerGet(h, 'Date');
  if (ev) meta.push(ev);
  if (site && site !== ev && site !== '?') meta.push(site);
  if (date && !/^\?+/.test(date)) meta.push(date.replace(/\.\?\?\.\?\?/, '').replace(/\.\?+$/, ''));
  meta.push(pluralMoves(m.moves.length));
  $('gameInfoBody').innerHTML = `
    <div class="gi-result">${esc(displayResult(m.result))}</div>
    ${openingHtml}
    <div class="gi-meta">${esc(meta.join(' · '))}</div>`;
  // Move statistics: nicknames in the column headers + counts. Re-render only when something changed,
  // so the category tooltip is not disturbed by unrelated re-renders.
  const names = { w: w.name, b: b.name };
  const statsSig = names.w + '\u0001' + names.b + '\u0001' + JSON.stringify(summary ? [summary.w.counts, summary.b.counts] : null);
  if (S._statsSig !== statsSig) {
    S._statsSig = statsSig;
    $('statsBody').innerHTML = statsHtml(summary, names);
  }
  syncStatsTip();
}

// ------------------------------------------------------------------ stats card tooltips

function hideStatsTip() {
  S.statsTip.cls = null;
  S.statsTip.pinned = false;
  if (S.statsTipEl) S.statsTipEl.classList.add('hidden');
  const host = $('statsBody');
  if (host) host.querySelectorAll('.stats-row.tip-on').forEach(r => r.classList.remove('tip-on'));
}

function positionStatsTip(row) {
  const tip = S.statsTipEl;
  if (!tip || !row) return;
  const r = row.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  const gap = 10, pad = 8;
  let left, top;
  if (r.right + gap + tw <= vw - pad) {
    left = r.right + gap;
    top = r.top + r.height / 2 - th / 2;
  } else if (r.left - gap - tw >= pad) {
    left = r.left - gap - tw;
    top = r.top + r.height / 2 - th / 2;
  } else {
    // narrow screens: below the row, or above it if there is no room below
    left = r.left + r.width / 2 - tw / 2;
    top = r.bottom + gap;
    if (top + th > vh - pad) top = r.top - th - gap;
  }
  left = Math.max(pad, Math.min(left, vw - tw - pad));
  top = Math.max(pad, Math.min(top, vh - th - pad));
  tip.style.left = Math.round(left) + 'px';
  tip.style.top = Math.round(top) + 'px';
}

function showStatsTip(row, pinned) {
  const cls = row && row.dataset ? row.dataset.cls : '';
  const tip = S.statsTipEl;
  if (!tip || !cls) return;
  const switching = S.statsTip.cls !== cls;
  S.statsTip.cls = cls;
  S.statsTip.pinned = !!pinned;
  if (switching) {
    tip.innerHTML = statsTipHtml(cls);
    const host = $('statsBody');
    if (host) host.querySelectorAll('.stats-row.tip-on').forEach(r => r.classList.remove('tip-on'));
  }
  row.classList.add('tip-on');
  tip.classList.remove('hidden');
  positionStatsTip(row);
}

// Keeps the tooltip glued to its row after the table is re-rendered or the page is scrolled/resized.
function syncStatsTip() {
  const tip = S.statsTipEl;
  if (!tip || !S.statsTip.cls || tip.classList.contains('hidden')) return;
  const row = document.querySelector('#statsBody .stats-row[data-cls="' + S.statsTip.cls + '"]');
  if (!row) { hideStatsTip(); return; }
  row.classList.add('tip-on');
  positionStatsTip(row);
}

function initStatsTip() {
  const tip = document.createElement('div');
  tip.className = 'stats-tip hidden';
  tip.id = 'statsTip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  S.statsTipEl = tip;
  const host = $('statsBody');
  if (!host) return;
  const rowOf = e => (e.target && e.target.closest ? e.target.closest('.stats-row') : null);
  // Hover (desktop): show the explanation for the hovered category; a pinned tooltip stays put.
  host.addEventListener('mouseover', e => {
    const row = rowOf(e);
    if (!row || !host.contains(row) || S.statsTip.pinned) return;
    if (S.statsTip.cls === row.dataset.cls && !tip.classList.contains('hidden')) return;
    showStatsTip(row, false);
  });
  host.addEventListener('mouseout', e => {
    const row = rowOf(e);
    if (!row || S.statsTip.pinned) return;
    const to = e.relatedTarget;
    if (to && row.contains(to)) return;
    if (S.statsTip.cls === row.dataset.cls) hideStatsTip();
  });
  // Click / tap: pin the explanation (second click hides it); clicking another row switches to it.
  host.addEventListener('click', e => {
    const row = rowOf(e);
    if (!row || !host.contains(row)) return;
    const cls = row.dataset.cls;
    if (S.statsTip.cls === cls && S.statsTip.pinned) hideStatsTip();
    else showStatsTip(row, true);
  });
  // Keyboard: Tab focuses a row and shows its explanation, Enter pins/unpins it.
  host.addEventListener('focusin', e => {
    const row = rowOf(e);
    if (!row || S.statsTip.pinned) return;
    if (S.statsTip.cls !== row.dataset.cls) showStatsTip(row, false);
  });
  host.addEventListener('focusout', e => {
    const row = rowOf(e);
    if (row && !S.statsTip.pinned && S.statsTip.cls === row.dataset.cls) hideStatsTip();
  });
  host.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const row = rowOf(e);
    if (!row) return;
    e.preventDefault();
    if (S.statsTip.cls === row.dataset.cls && S.statsTip.pinned) hideStatsTip();
    else showStatsTip(row, true);
  });
  // A press anywhere outside the stats rows closes a pinned tooltip.
  document.addEventListener('pointerdown', e => {
    if (!S.statsTip.cls) return;
    const row = rowOf(e);
    if (!row || !host.contains(row)) hideStatsTip();
  });
  const reposition = () => syncStatsTip();
  window.addEventListener('resize', reposition);
  window.addEventListener('scroll', reposition, true);
}

function moveCellHtml(mv) {
  if (!mv) return `<div class="move-cell empty"></div>`;
  const res = S.review && S.review.results ? S.review.results[mv.index] : null;
  const active = S.mode !== 'variation' && S.ply === mv.index + 1;
  const b = res ? badgeHtml(res.cls) : `<span class="badge" style="visibility:hidden"></span>`;
  const tip = res ? ` title="${esc(CLASS_INFO[res.cls].label)}"` : '';
  return `<div class="move-cell${active ? ' active' : ''}" data-ply="${mv.index + 1}"${tip}>${b}<span class="san">${esc(mv.san)}</span></div>`;
}

function renderMoves() {
  const m = S.model;
  const host = $('movesList');
  if (!m || !host) return;
  if (!m.moves.length) { host.innerHTML = '<div class="eng-empty">В партии нет ходов.</div>'; return; }
  const rows = [];
  const map = new Map();
  for (const mv of m.moves) {
    let row = map.get(mv.moveNumber);
    if (!row) { row = { num: mv.moveNumber, w: null, b: null }; map.set(mv.moveNumber, row); rows.push(row); }
    row[mv.color] = mv;
  }
  let html = '';
  for (const row of rows) {
    html += `<div class="moves-row"><div class="mn">${row.w ? row.num + '.' : row.num + '…'}</div>${moveCellHtml(row.w)}${moveCellHtml(row.b)}</div>`;
  }
  if (S.mode === 'variation' && S.variation) html += variationRowHtml();
  host.innerHTML = html;
}

function variationRowHtml() {
  const v = S.variation;
  if (!v) return '';
  const parts = v.fens[0].split(' ');
  let num = parseInt(parts[5], 10) || 1;
  let white = parts[1] === 'w';
  let items = '';
  v.moves.forEach((mv, i) => {
    const last = i === v.moves.length - 1;
    const numTxt = white ? `${num}.` : (i === 0 ? `${num}…` : '');
    items += `<span class="moves-var-item" style="${last ? 'background:#3d566b;color:#fff' : ''}"><span class="vnum">${numTxt}</span>${esc(mv.san)}</span>`;
    if (!white) num++;
    white = !white;
  });
  return `<div class="moves-var-row"><div class="moves-var-label">Вариант (ответвление от позиции после хода ${v.basePly})</div><div class="moves-var-list">${items || '<span class="moves-var-item">ходов пока нет</span>'}</div></div>`;
}

function scrollActiveMove() {
  const host = $('movesList');
  if (!host) return;
  const el = host.querySelector('.move-cell.active');
  if (!el) return;
  const r = el.getBoundingClientRect(), cr = host.getBoundingClientRect();
  if (cr.height === 0) return;
  if (r.top < cr.top + 4 || r.bottom > cr.bottom - 4) {
    host.scrollTop += (r.top - cr.top) - cr.height / 2 + r.height / 2;
  }
}

function renderGraph() {
  const canvas = $('evalGraph');
  const m = S.model;
  if (!canvas || !m) return;
  const N = m.moves.length;
  const points = [];
  for (let p = 0; p <= N; p++) points.push({ evalWhite: evalWhiteAtPly(p) });
  const markers = [];
  for (let i = 0; i < N; i++) {
    const r = S.review && S.review.results ? S.review.results[i] : null;
    if (r && ['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'].includes(r.cls)) markers.push({ ply: i + 1, cls: r.cls });
  }
  S.graphGeo = drawEvalGraph(canvas, { points, markers, currentPly: S.ply, total: N, hoverPly: S.hoverPly, variation: S.mode === 'variation' });
}

function hideGraphTip() {
  const t = $('graphTip');
  if (t) t.classList.add('hidden');
}

function updateGraphHover(e) {
  const m = S.model, geo = S.graphGeo, tip = $('graphTip'), canvas = $('evalGraph');
  if (!m || !geo || !tip || !canvas) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const N = m.moves.length;
  let p = N === 0 ? 0 : Math.round((x - geo.padX) / Math.max(1, geo.cssW - 2 * geo.padX) * N);
  p = Math.max(0, Math.min(N, p));
  if (p !== S.hoverPly) { S.hoverPly = p; renderGraph(); }
  let txt;
  if (p === 0) {
    txt = 'Начальная позиция';
  } else {
    const mv = m.moves[p - 1];
    const res = S.review && S.review.results ? S.review.results[p - 1] : null;
    txt = `${mv.moveNumber}${mv.color === 'w' ? '.' : '...'} ${mv.san} · ${formatEval(evalWhiteAtPly(p))}`;
    if (res) txt += ` · ${CLASS_INFO[res.cls].short}`;
  }
  tip.textContent = txt;
  tip.classList.remove('hidden');
  const card = canvas.parentElement;
  const cr = card.getBoundingClientRect();
  const left = Math.max(90, Math.min(cr.width - 90, e.clientX - cr.left));
  tip.style.left = left + 'px';
  tip.style.top = Math.max(18, e.clientY - cr.top - 10) + 'px';
}

function syncTabs() {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === S.activeTab));
  const map = { review: 'tab-review', engine: 'tab-engine', moves: 'tab-moves' };
  for (const k of Object.keys(map)) $(map[k]).classList.toggle('hidden', S.activeTab !== k);
}

function setTab(name) {
  S.activeTab = name;
  syncTabs();
  if (!S.model) return;
  if (name === 'review') renderReviewPanel();
  else if (name === 'moves') { renderMoves(); scrollActiveMove(); }
  else if (name === 'engine') { renderEnginePanel(); ensureEngineTabAnalysis(); }
}

// ------------------------------------------------------------------ rendering: review panel, engine panel, status card

function fmtSeconds(s) {
  if (s < 60) return Math.max(1, Math.round(s)) + ' с';
  return Math.floor(s / 60) + ' мин ' + Math.round(s % 60) + ' с';
}

function moveLabel(mv) {
  return `${mv.moveNumber}${mv.color === 'w' ? '.' : '…'} ${mv.san}`;
}

function renderStatus() {
  const st = $('reviewStatus');
  const rev = S.review;
  if (!st) return;
  if (!rev || !S.model || rev.status === 'done') { st.classList.add('hidden'); S._statusKey = null; return; }
  st.classList.remove('hidden');
  const fill = $('progressFill'), txt = $('progressText'), acts = $('reviewStatusActions'), err = $('reviewStatusError');
  const pct = rev.engineTotal ? Math.round(rev.done / rev.engineTotal * 100) : 0;
  const key = rev.id + ':' + rev.status;
  if (rev.status === 'running') {
    fill.style.width = pct + '%';
    if (S._statusKey !== key) {
      // Build the controls once per review so clicks on "Стоп" are never lost to a re-render.
      S._statusKey = key;
      txt.innerHTML = `<span class="spinner"></span>Анализ партии: <b id="stDone">${rev.done} / ${rev.engineTotal}</b> · <span id="stPct">${pct}%</span>`;
      acts.innerHTML = `<button class="btn btn-small btn-danger" data-act="stop">Стоп</button>`;
      err.classList.add('hidden');
    } else {
      const d = $('stDone'), p = $('stPct');
      if (d) d.textContent = `${rev.done} / ${rev.engineTotal}`;
      if (p) p.textContent = `${pct}%`;
    }
  } else if (rev.status === 'aborted') {
    fill.style.width = pct + '%';
    if (S._statusKey !== key) {
      S._statusKey = key;
      txt.innerHTML = `Разбор остановлен: <b>${rev.done} / ${rev.engineTotal}</b>`;
      acts.innerHTML = `<button class="btn btn-small btn-primary" data-act="restart">Разобрать заново</button>`;
      err.classList.add('hidden');
    }
  } else if (rev.status === 'error') {
    if (S._statusKey !== key) {
      S._statusKey = key;
      txt.innerHTML = `Ошибка разбора`;
      acts.innerHTML = `<button class="btn btn-small btn-primary" data-act="restart">Повторить</button>`;
      err.textContent = rev.error || 'Неизвестная ошибка';
      err.classList.remove('hidden');
    }
  } else {
    st.classList.add('hidden');
  }
}

function updateRunningProgress(rev) {
  const pct = rev.engineTotal ? Math.round(rev.done / rev.engineTotal * 100) : 0;
  const d = document.getElementById('rpDone'), f = document.getElementById('rpFill');
  if (d) d.textContent = `${rev.done} / ${rev.engineTotal}`;
  if (f) f.style.width = pct + '%';
}

function simplePanel(title, text, actionsHtml) {
  return `
    <div class="rp-head">
      <div class="badge badge-lg" style="background:#3a3733;color:#d5d2cc">♞</div>
      <div class="rp-head-info"><h3 class="rp-title">${esc(title)}</h3></div>
    </div>
    <p class="rp-text">${esc(text)}</p>
    <div class="rp-actions">${actionsHtml || ''}</div>`;
}

function runningPanelHtml(rev) {
  const pct = rev.engineTotal ? Math.round(rev.done / rev.engineTotal * 100) : 0;
  return `
    <div class="rp-head">
      <div class="badge badge-lg" style="background:#3a3733;color:#fff"><span class="spinner" style="margin:0"></span></div>
      <div class="rp-head-info">
        <h3 class="rp-title">Идёт разбор партии</h3>
        <div class="rp-sub">${esc(rev.engineName)} оценивает каждую позицию</div>
      </div>
    </div>
    <div class="big-progress">
      <div class="bp-row"><span>Проанализировано позиций</span><b id="rpDone">${rev.done} / ${rev.engineTotal}</b></div>
      <div class="progress"><div class="progress-fill" id="rpFill" style="width:${pct}%"></div></div>
    </div>
    <p class="rp-text">Обычно это занимает несколько секунд. Готовые ходы уже можно смотреть в списке «Ходы» или стрелками на клавиатуре. Разбор можно остановить в любой момент.</p>
    <div class="rp-actions">
      <button class="btn btn-small btn-danger" data-act="stop">■ Остановить</button>
      <button class="btn btn-small" data-act="openMoves">Список ходов</button>
    </div>`;
}

function summaryPanelHtml(rev) {
  const sm = rev.summary;
  const m = S.model;
  const done = rev.status === 'done';
  const analyzed = rev.results.filter(Boolean).length;
  const wAcc = sm.w.accuracy, bAcc = sm.b.accuracy;
  const title = done ? 'Разбор завершён' : 'Разбор остановлен';
  let body;
  if (rev.status === 'error') {
    body = `<p class="rp-text" style="color:#ffb4a7">${esc(rev.error || 'Ошибка анализа')}</p>
      <div class="rp-actions"><button class="btn btn-small btn-primary" data-act="restart">↻ Повторить разбор</button></div>`;
  } else {
    const opening = m.opening
      ? `<div class="rp-hint" style="margin-top:10px">Дебют: <b style="color:#d5b778">${esc(m.opening.eco)}</b> ${esc(m.opening.name)}</div>`
      : '';
    body = `
      <div class="summary-acc">
        <div class="sa-box"><div class="sa-side">♔ Белые</div><div class="sa-val">${wAcc === null ? '—' : fmt1(wAcc) + '%'}</div><div class="sa-est">${sm.w.rating ? '≈ рейтинг ' + sm.w.rating : '&nbsp;'}</div></div>
        <div class="sa-box"><div class="sa-side">♚ Чёрные</div><div class="sa-val">${bAcc === null ? '—' : fmt1(bAcc) + '%'}</div><div class="sa-est">${sm.b.rating ? '≈ рейтинг ' + sm.b.rating : '&nbsp;'}</div></div>
      </div>
      <p class="rp-text">Точность — по средней потере шансов на победу. Оценка рейтинга ориентировочная.</p>
      ${opening}
      <div class="rp-actions">
        <button class="btn btn-small btn-primary" data-act="watch">▶ Смотреть партию</button>
        <button class="btn btn-small" data-act="restart">↻ Разобрать заново</button>
      </div>
      <div class="rp-divider"></div>
      <div class="legend-list">${['brilliant', 'great', 'best', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'].map(c => `<div class="legend-item">${badgeHtml(c)}<span>${esc(CLASS_INFO[c].label)}</span></div>`).join('')}</div>`;
  }
  return `
    <div class="rp-head">
      <div class="badge badge-lg" style="background:${done ? '#81b64c' : '#55514c'};color:#fff">${done ? '✓' : '⏸'}</div>
      <div class="rp-head-info">
        <h3 class="rp-title">${title}</h3>
        <div class="rp-sub">Проанализировано ходов: <b>${analyzed}</b> из <b>${m.moves.length}</b>${rev.elapsed ? ' · ' + fmtSeconds(rev.elapsed) : ''}</div>
      </div>
    </div>
    ${body}`;
}

function pendingMoveHtml(p, rev) {
  const mv = S.model.moves[p - 1];
  if (rev && rev.status === 'running') {
    const pct = rev.engineTotal ? Math.round(rev.done / rev.engineTotal * 100) : 0;
    return `
      <div class="rp-head">
        <div class="badge badge-lg" style="background:#3a3733;color:#fff"><span class="spinner" style="margin:0"></span></div>
        <div class="rp-head-info">
          <h3 class="rp-title">Ход анализируется…</h3>
          <div class="rp-sub"><b>${esc(moveLabel(mv))}</b></div>
        </div>
      </div>
      <div class="big-progress">
        <div class="bp-row"><span>Готово позиций</span><b id="rpDone">${rev.done} / ${rev.engineTotal}</b></div>
        <div class="progress"><div class="progress-fill" id="rpFill" style="width:${pct}%"></div></div>
      </div>
      <p class="rp-text">Этот ход ещё не оценён. Можно подождать или перейти к уже разобранным ходам.</p>
      <div class="rp-actions"><button class="btn btn-small btn-danger" data-act="stop">■ Остановить разбор</button></div>`;
  }
  return `
    <div class="rp-head">
      <div class="badge badge-lg" style="background:#3a3733;color:#d5d2cc">?</div>
      <div class="rp-head-info">
        <h3 class="rp-title">Ход не проанализирован</h3>
        <div class="rp-sub"><b>${esc(moveLabel(mv))}</b></div>
      </div>
    </div>
    <p class="rp-text">${rev && rev.status === 'error' ? esc(rev.error || 'Ошибка анализа') : 'Разбор партии был остановлен до этого хода. Можно оценить текущую позицию отдельно или запустить разбор заново.'}</p>
    <div class="rp-actions">
      <button class="btn btn-small btn-primary" data-act="analyzeHere">🔍 Анализ позиции</button>
      <button class="btn btn-small" data-act="restart">↻ Разобрать заново</button>
    </div>`;
}

function explainMoveHtml(res, mv, bestSan) {
  const best = bestSan ? ` Лучше было <b>${esc(bestSan)}</b>.` : '';
  const lossTxt = `<b>${fmt1(res.loss)}%</b>`;
  switch (res.cls) {
    case 'forced': return 'В этой позиции был только один легальный ход.';
    case 'book': return 'Теоретический ход из дебютной книги.';
    case 'brilliant': return `Блестящий ход! Stockfish считает его лучшим, и это единственный ход, требующий жертвы материала, который сохраняет преимущество (запас над вторым ходом — ${fmt1(res.gap || 0)}% шансов).`;
    case 'great': return `Отличный ход! Единственное продолжение, удерживающее оценку: следующий по силе ход теряет ${fmt1(res.gap || 0)}% шансов на победу.`;
    case 'best': return 'Лучший ход по версии Stockfish.';
    case 'excellent': return 'Очень сильный ход — почти как лучший. Потеря оценки минимальна.';
    case 'good': return 'Хороший ход, но у движка был вариант чуть сильнее.';
    case 'inaccuracy': return `Неточность: вы уступили ${lossTxt} шансов на победу.${best}`;
    case 'mistake': return `Ошибка: потеряно ${lossTxt} шансов на победу.${best}`;
    case 'blunder': return `Зевок! Потеряно ${lossTxt} шансов на победу.${best}`;
    case 'miss': return `Упущенный шанс! До хода у вас было выигрышное положение${res.missedMate ? ' (форсированный мат)' : ''}, но после хода преимущество упущено.${best}`;
    default: return '';
  }
}

function moveReviewHtml(res, p) {
  const m = S.model;
  const mv = m.moves[p - 1];
  const info = CLASS_INFO[res.cls];
  const beforeEv = evalWhiteAtPly(p - 1);
  const afterEv = evalWhiteAtPly(p);
  const bestSan = res.bestUci ? uciToSan(m.positions[p - 1].fen, res.bestUci) : null;
  const colorName = mv.color === 'w' ? 'Белые' : 'Чёрные';
  const isErr = ERROR_CLASSES.has(res.cls);
  const chips = [];
  chips.push(`<span class="chip">Оценка: <b>${formatEval(beforeEv)}</b> → <b>${formatEval(afterEv)}</b></span>`);
  if (res.loss >= 0.5) chips.push(`<span class="chip loss">Потеряно <b>${fmt1(res.loss)}%</b> шансов</span>`);
  else chips.push(`<span class="chip acc">Точность хода <b>${Math.round(res.accuracy)}%</b></span>`);
  if ((res.cls === 'great' || res.cls === 'brilliant') && res.gap !== null) {
    chips.push(`<span class="chip">Запас над 2-м ходом: <b>${fmt1(res.gap)}%</b></span>`);
  }
  let bestRow = '';
  if (bestSan && res.bestUci) {
    const label = isErr || res.cls === 'excellent' || res.cls === 'good' ? 'Лучше было:' : 'Лучший ход:';
    bestRow = `<div class="best-move-row"><span class="bm-label">${label}</span>
      <button class="bm-btn" data-act="playBest" data-ply="${p - 1}" data-uci="${esc(res.bestUci)}" title="Попробовать этот ход в режиме варианта">${esc(bestSan)} <small>попробовать</small></button></div>`;
  }
  let hint = '';
  if (res.cls === 'brilliant') hint = `<p class="rp-hint">Жертва материала: ход ведёт к материальным потерям, но сохраняет или улучшает оценку позиции.</p>`;
  else if (res.cls === 'miss' && res.missedMate) hint = `<p class="rp-hint">Позиция до хода была выигрышной за счёт форсированного мата.</p>`;
  const nextBtn = p < m.moves.length ? `<button class="btn btn-small" data-act="next">Следующий ход →</button>` : '';
  return `
    <div class="rp-head">
      ${badgeHtml(res.cls, 'badge-lg')}
      <div class="rp-head-info">
        <h3 class="rp-title">${esc(info.label)}</h3>
        <div class="rp-sub"><b>${colorName}</b> · ход ${esc(moveLabel(mv))}</div>
      </div>
    </div>
    <p class="rp-text">${explainMoveHtml(res, mv, bestSan)}</p>
    <div class="rp-evalrow">${chips.join('')}</div>
    ${bestRow}
    ${hint}
    <div class="rp-actions">
      <button class="btn btn-small" data-act="analyzeHere">🔍 Анализ позиции</button>
      ${nextBtn}
    </div>
    <div class="rp-divider"></div>
    <div class="rp-hint" style="margin-top:0">${isErr ? 'Золотая стрелка на доске показывает, как надо было сыграть.' : 'Ход можно попробовать улучшить прямо на доске — начнётся режим варианта.'} Стрелки ← → листают партию.</div>`;
}

function formatNodes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' млрд узлов';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + ' млн узлов';
  if (n >= 1e3) return Math.round(n / 1e3) + ' тыс. узлов';
  return n + ' узлов';
}

function numberedSanHtml(fen, sans) {
  const parts = fen.split(' ');
  let num = parseInt(parts[5], 10) || 1;
  let white = parts[1] === 'w';
  const out = [];
  sans.forEach((san, i) => {
    const s = i === 0 ? `<b>${esc(san)}</b>` : esc(san);
    if (white) out.push(`${num}. ${s}`);
    else if (i === 0) out.push(`${num}… ${s}`);
    else out.push(s);
    if (!white) num++;
    white = !white;
  });
  return out.join(' ');
}

function engineLineHtml(disp, line, clickable = true) {
  const evW = lineEvalWhite(line, disp.turn);
  const neg = evW && (evW.value < 0);
  const sans = pvToSan(disp.fen, line.pv || [], 14);
  const firstUci = (line.pv && line.pv[0]) || '';
  const act = clickable && firstUci ? ` data-act="playLine" data-uci="${esc(firstUci)}"` : '';
  return `<div class="eng-line"${act}${clickable ? ' title="Сыграть первый ход вариантом"' : ''}>
    <span class="eval-tag${neg ? ' neg' : ''}">${esc(formatEval(evW))}</span>
    <div style="min-width:0">
      <div class="line-san">${numberedSanHtml(disp.fen, sans)}${sans.length >= 14 ? ' …' : ''}</div>
      <div class="line-meta">глубина ${line.depth}${line.nodes ? ' · ' + formatNodes(line.nodes) : ''}</div>
    </div>
  </div>`;
}

function variationPanelHtml(disp) {
  const v = S.variation;
  const live = S.live.get(disp.fen);
  const loading = S.liveStatus === 'loading' && S.liveFen === disp.fen;
  let status;
  if (disp.terminal) {
    const txt = disp.terminal.type === 'checkmate'
      ? 'Мат! ' + (disp.terminal.winner === 'w' ? 'Победа белых' : 'Победа чёрных')
      : 'Ничья';
    status = `<p class="rp-text"><b>${txt}.</b> Ходов больше нет — отмените ход или вернитесь к партии.</p>`;
  } else if (loading) {
    status = `<p class="rp-text"><span class="spinner"></span>Движок оценивает вариант…</p>`;
  } else if (live && live.lines && live.lines.length) {
    status = `<div class="eng-lines" style="margin-top:11px">${live.lines.slice(0, 2).map(l => engineLineHtml(disp, l, false)).join('')}</div>`;
  } else if (S.liveError) {
    status = `<p class="rp-text" style="color:#ffb4a7">${esc(S.liveError)}</p>`;
  } else {
    status = `<p class="rp-hint">Движок ещё не оценил эту позицию.</p>`;
  }
  return `
    <div class="rp-head">
      <div class="badge badge-lg" style="background:#2a3945;color:#cfe6f7">♞</div>
      <div class="rp-head-info">
        <h3 class="rp-title">Режим варианта</h3>
        <div class="rp-sub">Ответвление от позиции после хода <b>${v.basePly}</b> · ${v.moves.length ? 'вариант: ' + esc(v.moves.map(x => x.san).join(' ')) : 'ходов нет'}</div>
      </div>
    </div>
    <p class="rp-text">Ходы можно делать прямо на доске — движок сразу оценит вариант, а зелёная стрелка покажет лучший ход.</p>
    ${status}
    <div class="rp-actions">
      <button class="btn btn-small" data-act="undoVar" ${v.moves.length || v.basePly === 0 ? '' : ''}>↶ Отменить ход</button>
      <button class="btn btn-small btn-primary" data-act="exitVar">Вернуться к партии</button>
    </div>`;
}

function renderReviewPanel() {
  const host = $('reviewContent');
  const m = S.model;
  if (!host || !m) return;
  const disp = getDisplay();
  const rev = S.review;

  // While a review is running, progress updates must not recreate buttons inside the panel
  // (otherwise a click on "Остановить" can land on a button that is replaced mid-click).
  if (disp.isVariation) {
    const v = S.variation;
    const live = S.live.get(disp.fen);
    const loadingThis = (S.liveStatus === 'loading' && S.liveFen === disp.fen) ? '1' : '0';
    const errThis = (S.liveFen === disp.fen) ? (S.liveError || '') : '';
    const liveKey = live ? ('1' + (live.explicit ? 'e' : '') + (live.depth || '') + (live.lines ? live.lines.length : 0)) : '0';
    const key = 'v|' + disp.fen + '|' + loadingThis + '|' + liveKey + '|' + errThis + '|' + v.moves.length + '|' + (disp.terminal ? disp.terminal.type : '');
    if (key === S._panelKey) return;
    S._panelKey = key;
    host.innerHTML = variationPanelHtml(disp);
    return;
  }

  const runState = rev ? (rev.id + ':' + rev.status) : 'none';
  const p = S.ply;
  const res = (p > 0 && rev && rev.results) ? rev.results[p - 1] : null;
  const key = p === 0 ? ('s|' + runState) : ('m|' + p + '|' + runState + '|' + (res ? 'r' : 'n'));
  if (key === S._panelKey) {
    if (rev && rev.status === 'running' && (p === 0 || !res)) updateRunningProgress(rev);
    return;
  }
  S._panelKey = key;

  let html;
  if (p === 0) {
    if (!rev) html = simplePanel('Партия загружена', 'Разбор ещё не запускался.', `<button class="btn btn-small btn-primary" data-act="restart">▶ Разобрать партию</button>`);
    else if (rev.status === 'running') html = runningPanelHtml(rev);
    else html = summaryPanelHtml(rev);
  } else {
    if (!rev) html = simplePanel(moveLabel(m.moves[p - 1]), 'Партия ещё не разобрана.', `<button class="btn btn-small btn-primary" data-act="restart">▶ Разобрать партию</button>`);
    else if (res) html = moveReviewHtml(res, p);
    else html = pendingMoveHtml(p, rev);
  }
  host.innerHTML = html;
}

function renderEnginePanel() {
  const host = $('engineContent');
  if (!host) return;
  const disp = getDisplay();
  if (!disp) { host.innerHTML = ''; return; }
  const cur = getCurrentLines(disp);
  const lines = cur.lines;
  const loading = S.liveStatus === 'loading' && S.liveFen === disp.fen;
  let note;
  if (cur.source === 'live') note = `Свежий анализ движка · глубина ${cur.depth}` + (lines[0] && lines[0].nodes ? ' · ' + formatNodes(lines[0].nodes) : '');
  else if (cur.source === 'review') note = `Результат из разбора партии · глубина ${cur.depth}`;
  else note = 'Нажмите «Анализировать», чтобы получить оценку и лучшие продолжения.';

  let body;
  if (disp.terminal) {
    body = `<div class="eng-empty">Позиция терминальная: ${disp.terminal.type === 'checkmate' ? 'мат, победа ' + (disp.terminal.winner === 'w' ? 'белых' : 'чёрных') : 'ничья'}.</div>`;
  } else if (loading && !lines.length) {
    body = `<div class="eng-empty"><span class="spinner"></span>Считаю лучшие продолжения…</div>`;
  } else if (lines.length) {
    body = `<div class="eng-lines">${lines.map(l => engineLineHtml(disp, l)).join('')}</div>`;
  } else {
    body = `<div class="eng-empty">${S.liveError ? esc(S.liveError) : 'Анализ для этой позиции ещё не выполнялся.'}</div>`;
  }
  const running = isReviewRunning();
  const btnDisabled = loading || !!disp.terminal || running;
  const btnLabel = loading ? '<span class="spinner"></span>Анализирую…' : (cur.source === 'live' ? '↻ Ещё раз' : '🔍 Анализировать');
  host.innerHTML = `
    <div class="eng-head">
      <div class="eng-title">Анализ позиции</div>
      <button class="btn btn-small btn-primary" data-act="analyzeForce" ${btnDisabled ? 'disabled' : ''}>${btnLabel}</button>
    </div>
    <div class="eng-note">${esc(note)}${running ? ' · Движок сейчас занят разбором партии.' : ''}</div>
    ${body}
    <div class="rp-divider"></div>
    <div class="rp-hint" style="margin-top:0">Кликните по строке варианта, чтобы сыграть первый ход на доске и продолжить изучение. Ходы можно делать и напрямую на доске — включится режим варианта.</div>
    <div class="eng-fen">${esc(disp.fen)}</div>
    <div class="rp-actions">
      <button class="btn btn-small btn-ghost" data-act="copyFen">Скопировать FEN</button>
      ${disp.isVariation ? '<button class="btn btn-small" data-act="exitVar">Вернуться к партии</button>' : ''}
    </div>`;
}

// ------------------------------------------------------------------ welcome / settings / events / init

function engineDisplayName() {
  return (S.server && S.server.engine && S.server.engine.name) || 'Stockfish';
}

function renderWelcome() {
  const lastWrap = $('welcomeLast');
  if (lastWrap) {
    let lastRaw = null;
    try { lastRaw = localStorage.getItem(LS_LAST); } catch (e) { lastRaw = null; }
    if (lastRaw) {
      const n = extractNamesQuick(lastRaw);
      const label = (n.w || n.b) ? `${n.w || 'Белые'} — ${n.b || 'Чёрные'}` : 'предыдущую партию';
      lastWrap.innerHTML = `<button class="link-btn" id="btnWelcomeLast">↻ Продолжить: ${esc(label)}</button>`;
      lastWrap.classList.remove('hidden');
      const btn = $('btnWelcomeLast');
      if (btn) btn.addEventListener('click', () => loadGame(lastRaw));
    } else {
      lastWrap.classList.add('hidden');
      lastWrap.innerHTML = '';
    }
  }
  const setEl = $('welcomeSettings');
  if (setEl) {
    const p = getPreset();
    const eng = S.statusLoaded ? ((S.server && S.server.engineFound) ? engineDisplayName() : 'не найден') : 'проверка…';
    setEl.innerHTML = `Движок: <b>${esc(eng)}</b> · потоков: <b>${threadsNow()}</b> · Hash: <b>${hashNow()} МБ</b> · разбор: <b>${esc(p.label)}</b> (глубина ${p.depth}) · <button class="link-btn" id="btnWelcomeSettings" style="font-size:12.5px;padding:0 2px">настроить</button>`;
  }
  const warn = $('welcomeEngineWarn');
  if (warn) {
    if (S.statusLoaded && (!S.server || !S.server.engineFound)) {
      const why = (S.server && (S.server.engineError || S.server.error)) || 'файл движка не найден';
      warn.innerHTML = `<b>Stockfish не найден.</b> Без движка разбор невозможен. Укажите путь к исполняемому файлу Stockfish в поле <code>enginePath</code> файла <code>config.json</code> в папке программы и перезапустите её.<br><span style="opacity:.8">${esc(why)}</span>`;
      warn.classList.remove('hidden');
    } else {
      warn.classList.add('hidden');
    }
  }
}

function renderSettingsModal() {
  const eng = $('setEngineInfo');
  if (eng) {
    if (S.server && S.server.engineFound) {
      eng.innerHTML = `<div class="eb-name"><span class="dot"></span>${esc(engineDisplayName())}</div><div class="eb-path">${esc((S.server.engine && S.server.engine.path) || '')}</div>`;
    } else if (S.statusLoaded) {
      eng.innerHTML = `<div class="eb-name"><span class="dot red"></span>Stockfish не найден</div><div class="eb-path">${esc((S.server && (S.server.engineError || S.server.error)) || 'Проверьте параметр enginePath в config.json')}</div>`;
    } else {
      eng.innerHTML = `<div class="eb-name"><span class="spinner"></span>Проверка движка…</div>`;
    }
  }
  const list = $('presetList');
  if (list) {
    list.innerHTML = Object.values(PRESETS).map(p =>
      `<label class="preset-item${p.key === S.settings.preset ? ' active' : ''}" data-preset="${p.key}"><input type="radio" name="preset" value="${p.key}" ${p.key === S.settings.preset ? 'checked' : ''}><div><div class="pi-name">${esc(p.label)}</div><div class="pi-desc">${esc(p.desc)}</div></div></label>`
    ).join('');
  }
  const t = $('setThreads');
  if (t && document.activeElement !== t) t.value = String(threadsNow());
  const h = $('setHash');
  if (h) {
    const hv = String(hashNow());
    if (!Array.from(h.options).some(o => o.value === hv)) {
      const o = document.createElement('option');
      o.value = hv; o.textContent = hv;
      h.appendChild(o);
    }
    h.value = hv;
  }
}

function openSettings() {
  renderSettingsModal();
  openModal($('settingsModal'));
}

function saveSettingsModal() {
  const sel = document.querySelector('input[name="preset"]:checked');
  if (sel && PRESETS[sel.value]) S.settings.preset = sel.value;
  const th = parseInt($('setThreads').value, 10);
  if (Number.isFinite(th)) S.settings.threads = Math.max(1, Math.min(16, th));
  const hs = parseInt($('setHash').value, 10);
  if (Number.isFinite(hs)) S.settings.hash = hs;
  saveSettings();
  updateEngineLabel();
  renderWelcome();
  closeModal($('settingsModal'));
  toast('Настройки сохранены. Они применятся к следующему разбору и анализу позиций.', 'info', 3200);
}

function openModal(el) { if (el) el.classList.remove('hidden'); }
function closeModal(el) { if (el) el.classList.add('hidden'); }
function anyModalOpen() {
  return !$('pasteModal').classList.contains('hidden') || !$('settingsModal').classList.contains('hidden');
}

function openPaste() {
  const ta = $('pasteText');
  openModal($('pasteModal'));
  setTimeout(() => { if (ta) { ta.focus(); ta.select(); } }, 30);
}

function submitPaste() {
  const ta = $('pasteText');
  const txt = ta ? ta.value.trim() : '';
  if (!txt) { toast('Вставьте текст партии в формате PGN.', 'error'); return; }
  if (loadGame(txt)) closeModal($('pasteModal'));
}

async function readFileAsText(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    try { return new TextDecoder('windows-1251').decode(buf); } catch (e2) { return new TextDecoder('utf-8').decode(buf); }
  }
}

async function handleFileList(files) {
  const list = Array.from(files || []);
  if (!list.length) return;
  const file = list.find(f => /\.(pgn|txt)$/i.test(f.name)) || list[0];
  if (file.size > 8 * 1024 * 1024) { toast('Файл слишком большой (больше 8 МБ).', 'error'); return; }
  try {
    const text = await readFileAsText(file);
    if (loadGame(text)) toast('Загружена партия: ' + file.name, 'info', 2600);
  } catch (e) {
    toast('Не удалось прочитать файл: ' + (e && e.message ? e.message : 'ошибка'), 'error');
  }
}

function flipBoard() {
  if (!S.model) return;
  S.orientation = S.orientation === 'w' ? 'b' : 'w';
  renderLeft();
  renderBoard();
}

function graphPlyFromX(clientX) {
  const m = S.model, geo = S.graphGeo, canvas = $('evalGraph');
  if (!m || !geo || !canvas) return 0;
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const N = m.moves.length;
  const p = N === 0 ? 0 : Math.round((x - geo.padX) / Math.max(1, geo.cssW - 2 * geo.padX) * N);
  return Math.max(0, Math.min(N, p));
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      toast('FEN скопирован в буфер обмена', 'info', 2200);
      return;
    }
  } catch (e) { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('FEN скопирован в буфер обмена', 'info', 2200);
  } catch (e) {
    toast('Не удалось скопировать FEN', 'error');
  }
}

function onResize() {
  if (S._fitRaf) return;
  S._fitRaf = requestAnimationFrame(() => {
    S._fitRaf = null;
    fitBoard();
    if (S.model) { renderBoard(); renderGraph(); }
  });
}

function fitBoard() {
  const center = document.querySelector('.col-center');
  const board = $('board');
  if (!center || !board) return;
  const rect = center.getBoundingClientRect();
  const controls = document.querySelector('.board-controls');
  const graph = document.querySelector('.graph-card');
  if (rect.width < 10) return;
  const narrow = window.innerWidth <= 1020;
  const ctrlH = controls ? controls.offsetHeight : 44;
  const graphH = graph ? graph.offsetHeight : 140;
  const availW = Math.max(240, rect.width - 24 - 10);
  const availH = narrow ? Infinity : Math.max(260, rect.height - ctrlH - graphH - 2 * 10);
  let size = Math.floor(Math.min(availW, availH));
  size = Math.max(240, Math.min(size, 880));
  size = Math.floor(size / 8) * 8;
  board.style.width = size + 'px';
  board.style.height = size + 'px';
  if (S.boardView) S.boardView.refreshLayout();
}

function onKeyDown(e) {
  if (anyModalOpen()) {
    if (e.key === 'Escape') {
      closeModal($('pasteModal'));
      closeModal($('settingsModal'));
    }
    return;
  }
  const t = e.target;
  const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (!S.model) return;
  switch (e.key) {
    case 'ArrowLeft':
      e.preventDefault(); stopAutoplay(); prevPly(); break;
    case 'ArrowRight':
      e.preventDefault(); stopAutoplay(); nextPly(); break;
    case 'Home':
      e.preventDefault(); stopAutoplay(); goToPly(0); break;
    case 'End':
      e.preventDefault(); stopAutoplay(); goToPly(S.model.moves.length); break;
    case 'f': case 'F': case 'а': case 'А':
      e.preventDefault(); flipBoard(); break;
    case 'Escape':
      if (S.statsTip.cls) { hideStatsTip(); break; }
      if (S.boardView && S.boardView.pendingPromo) { S.boardView.cancelPromo(); break; }
      if (S.mode === 'variation') { exitVariation(); renderAll(); }
      break;
    case ' ':
      if (tag === 'button') break;
      e.preventDefault(); toggleAutoplay(); break;
    default: break;
  }
}

function bindDragDrop() {
  const dz = $('dropZone');
  let depth = 0;
  const hasFiles = e => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
  window.addEventListener('dragenter', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    if (dz && !$('welcome').classList.contains('hidden')) dz.classList.add('dragover');
  });
  window.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', e => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0 && dz) dz.classList.remove('dragover');
  });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    if (dz) dz.classList.remove('dragover');
    handleFileList(e.dataTransfer.files);
  });
}

function bindEvents() {
  $('btnOpenPgn').addEventListener('click', () => $('fileInput').click());
  $('btnWelcomeOpen').addEventListener('click', () => $('fileInput').click());
  $('dropZone').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', e => {
    const files = e.target.files;
    if (files && files.length) handleFileList(files);
    e.target.value = '';
  });

  $('btnPaste').addEventListener('click', openPaste);
  $('btnWelcomePaste').addEventListener('click', openPaste);
  $('btnPasteCancel').addEventListener('click', () => closeModal($('pasteModal')));
  $('btnPasteLoad').addEventListener('click', submitPaste);
  $('pasteText').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitPaste(); }
  });

  $('btnSettings').addEventListener('click', openSettings);
  $('btnSettingsCancel').addEventListener('click', () => closeModal($('settingsModal')));
  $('btnSettingsSave').addEventListener('click', saveSettingsModal);
  $('welcomeSettings').addEventListener('click', e => {
    if (e.target && e.target.id === 'btnWelcomeSettings') openSettings();
  });
  $('presetList').addEventListener('change', () => {
    document.querySelectorAll('#presetList .preset-item').forEach(it => {
      const inp = it.querySelector('input');
      it.classList.toggle('active', !!(inp && inp.checked));
    });
  });
  for (const id of ['pasteModal', 'settingsModal']) {
    $(id).addEventListener('mousedown', e => { if (e.target === $(id)) closeModal($(id)); });
  }

  $('btnWelcomeDemo').addEventListener('click', () => loadGame(DEMO_PGN));

  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));

  $('btnFirst').addEventListener('click', () => { stopAutoplay(); goToPly(0); });
  $('btnPrev').addEventListener('click', () => { stopAutoplay(); prevPly(); });
  $('btnNext').addEventListener('click', () => { stopAutoplay(); nextPly(); });
  $('btnLast').addEventListener('click', () => { stopAutoplay(); if (S.model) goToPly(S.model.moves.length); });
  $('btnFlip').addEventListener('click', flipBoard);
  $('btnArrows').addEventListener('click', () => {
    S.showArrows = !S.showArrows;
    saveSettings();
    if (S.model) { renderControls(); renderBoard(); }
  });
  $('btnPlay').addEventListener('click', toggleAutoplay);
  $('btnExitVariation').addEventListener('click', () => { exitVariation(); renderAll(); });

  $('reviewContent').addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'stop') stopReview();
    else if (act === 'restart') {
      if (S.mode === 'variation') { exitVariation(); renderAll(); }
      if (S.model) startReview();
    }
    else if (act === 'openMoves') setTab('moves');
    else if (act === 'watch') {
      if (!S.model || !S.model.moves.length) return;
      goToPly(0);
      if (!S.autoTimer) toggleAutoplay();
    }
    else if (act === 'playBest') playUciAsVariation(parseInt(el.dataset.ply, 10), el.dataset.uci);
    else if (act === 'next') { stopAutoplay(); goToPly(S.ply + 1); }
    else if (act === 'analyzeHere') {
      setTab('engine');
      const d = getDisplay();
      if (d && !d.terminal && !isReviewRunning()) analyzeLive({ force: true });
      else if (isReviewRunning()) toast('Идёт разбор партии. Анализ позиции станет доступен после его окончания или остановки.', 'info');
    }
    else if (act === 'undoVar') undoVariationMove();
    else if (act === 'exitVar') { exitVariation(); renderAll(); }
  });

  $('reviewStatus').addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'stop') stopReview();
    else if (act === 'restart') {
      if (S.mode === 'variation') { exitVariation(); renderAll(); }
      if (S.model) startReview();
    }
  });

  $('engineContent').addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const disp = getDisplay();
    if (act === 'analyzeForce') analyzeLive({ force: true });
    else if (act === 'copyFen') { if (disp) copyText(disp.fen); }
    else if (act === 'exitVar') { exitVariation(); renderAll(); }
    else if (act === 'playLine') { if (disp) playUciAsVariation(disp.isVariation ? 0 : disp.ply, el.dataset.uci); }
  });

  $('movesList').addEventListener('click', e => {
    const cell = e.target.closest('.move-cell[data-ply]');
    if (!cell) return;
    stopAutoplay();
    goToPly(parseInt(cell.dataset.ply, 10));
  });

  const canvas = $('evalGraph');
  canvas.addEventListener('pointermove', updateGraphHover);
  canvas.addEventListener('pointerleave', () => {
    if (S.hoverPly !== null) { S.hoverPly = null; renderGraph(); }
    hideGraphTip();
  });
  canvas.addEventListener('click', e => {
    if (!S.model) return;
    stopAutoplay();
    goToPly(graphPlyFromX(e.clientX));
  });

  window.addEventListener('keydown', onKeyDown);
  // Mouse clicks should not leave focus on buttons (so Space always toggles autoplay).
  document.addEventListener('click', e => {
    const b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (b && e.detail > 0) b.blur();
  });
  bindDragDrop();
}

async function init() {
  setupBoardView();
  loadSettings();
  initStatsTip();
  bindEvents();
  renderSettingsModal();
  window.addEventListener('resize', onResize);
  refreshStatus();
  try {
    const r = await fetch('data/openings.json');
    S.openings = r.ok ? await r.json() : {};
  } catch (e) {
    S.openings = {};
  }
  renderWelcome();
  window.__chessReview = { state: S, loadGame, startReview, stopReview, goToPly, toggleAutoplay, DEMO_PGN };
  // Debug / demo deep link: index.html?demo=1&ply=31&tab=review (tab: review|engine|moves)
  const q = new URLSearchParams(location.search);
  if (q.has('demo')) {
    loadGame(DEMO_PGN, { autoReview: q.get('review') !== '0' });
    const ply = parseInt(q.get('ply') || '0', 10);
    if (ply > 0 && S.model) goToPly(Math.min(ply, S.model.moves.length));
    const tab = q.get('tab');
    if (tab && ['review', 'engine', 'moves'].indexOf(tab) >= 0) setTab(tab);
    const modal = q.get('modal');
    if (modal === 'settings') openSettings();
    else if (modal === 'paste') openPaste();
    const v = q.get('var');
    if (v && S.model) {
      const tryVar = () => {
        if (isReviewRunning()) { setTimeout(tryVar, 250); return; }
        const d = getDisplay();
        if (d && !d.terminal) playUciAsVariation(d.isVariation ? 0 : d.ply, v);
      };
      setTimeout(tryVar, 100);
    }
  }
}

init();
