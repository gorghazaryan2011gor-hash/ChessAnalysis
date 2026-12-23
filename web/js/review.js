// Pure evaluation / move-classification logic (no DOM). Shared by the app and tests.
import { Chess, DEFAULT_POSITION } from '../vendor/chess.js';

export { Chess, DEFAULT_POSITION };

export const CLASS_INFO = {
  brilliant:  { label: 'Блестящий ход',    short: 'Блестящий',     sym: '!!',  color: '#1baca6', fg: '#ffffff', stat: true },
  great:      { label: 'Отличный ход',     short: 'Отличный',      sym: '!',   color: '#4a8fd6', fg: '#ffffff', stat: true },
  best:       { label: 'Лучший ход',       short: 'Лучший',        sym: '★',   color: '#81b64c', fg: '#ffffff', stat: true },
  excellent:  { label: 'Превосходный ход', short: 'Превосходный',  sym: '✓',   color: '#95bb4a', fg: '#ffffff', stat: true },
  good:       { label: 'Хороший ход',      short: 'Хороший',       sym: '✓',   color: '#6c8a52', fg: '#ffffff', stat: true },
  book:       { label: 'Теория дебюта',    short: 'Теория',        sym: '📖',  color: '#c9a37c', fg: '#2b2926', stat: true },
  inaccuracy: { label: 'Неточность',       short: 'Неточность',    sym: '?!',  color: '#f7c631', fg: '#2b2926', stat: true },
  mistake:    { label: 'Ошибка',           short: 'Ошибка',        sym: '?',   color: '#ffa459', fg: '#2b2926', stat: true },
  miss:       { label: 'Упущенный шанс',   short: 'Упущенный шанс',sym: '✗',   color: '#ff7769', fg: '#2b2926', stat: true },
  blunder:    { label: 'Зевок',            short: 'Зевок',         sym: '??',  color: '#fa412d', fg: '#ffffff', stat: true },
  forced:     { label: 'Вынужденный ход',  short: 'Вынужденный',   sym: '→',   color: '#8d9196', fg: '#ffffff', stat: false },
};

export const STATS_ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];
export const ERROR_CLASSES = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);
export const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

export function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

// Lichess-style win probability (percent) from a centipawn eval.
export function winPercentCp(cp) {
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

// score: {type:'cp'|'mate', value} relative to the side to move -> eval in White's perspective.
export function scoreToEvalWhite(score, turn) {
  if (!score) return null;
  const v = Number(score.value) || 0;
  const value = turn === 'w' ? v : -v;
  return { type: score.type, value };
}

export function isMateEval(ev) { return !!ev && ev.type === 'mate'; }

// Signed White-perspective mate distance: >0 White mates, <0 Black mates, 0 = already mated.
export function mateForColor(ev, color) {
  if (!ev || ev.type !== 'mate') return false;
  if (ev.value === 0) return ev.winner === color;
  return (ev.value > 0) === (color === 'w');
}

// Win probability (0..100) for `color` given a White-perspective eval.
export function winPercentForColor(ev, color) {
  if (!ev) return null;
  if (ev.type === 'mate') {
    if (ev.value === 0) return ev.winner === color ? 100 : 0;
    if (ev.value > 0) return color === 'w' ? 100 : 0;
    return color === 'b' ? 100 : 0;
  }
  const cp = color === 'w' ? ev.value : -ev.value;
  return winPercentCp(cp);
}

export function lineEvalWhite(line, turn) {
  if (!line || !line.score) return null;
  return scoreToEvalWhite(line.score, turn);
}

export function terminalEvalWhite(pos) {
  if (!pos || !pos.terminal) return null;
  if (pos.terminal.type === 'checkmate') return { type: 'mate', value: 0, winner: pos.terminal.winner };
  return { type: 'cp', value: 0 };
}

// Per-move accuracy from win-percent loss.
export function accuracyFromLoss(loss) {
  return clamp(103.1668 * Math.exp(-0.04354 * loss) - 3.1669, 0, 100);
}

// Material balance from `color`'s point of view (positive = color is up material).
export function materialForColor(fen, color) {
  let diff = 0;
  const placement = fen.split(' ')[0];
  for (const ch of placement) {
    const low = ch.toLowerCase();
    const v = PIECE_VALUES[low];
    if (!v) continue;
    const whitePiece = ch !== low;
    diff += (whitePiece ? v : -v) * (color === 'w' ? 1 : -1);
  }
  return diff;
}

// True if the PV (starting with the played, best move) leaves the mover materially down by
// at least an exchange-ish amount at some point within `maxPlies` plies, yet the move is best.
export function detectSacrifice(fenBefore, mover, pv, maxPlies = 6) {
  if (!pv || !pv.length) return false;
  const base = materialForColor(fenBefore, mover);
  const g = new Chess(fenBefore);
  let played = 0;
  for (let i = 0; i < pv.length && played < maxPlies; i++) {
    const u = pv[i];
    let mv = null;
    try {
      mv = g.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
    } catch (e) { mv = null; }
    if (!mv) break;
    played++;
    const mat = materialForColor(g.fen(), mover);
    if (mat <= base - 1.8 + 1e-9) return true;
  }
  return false;
}

/**
 * ctx = {
 *   mover: 'w'|'b', uciPlayed, bestUci, legalCountBefore,
 *   beforeEvalWhite, afterEvalWhite, beforeLines, inBook, fenBefore, pv
 * }
 */
export function classifyMove(ctx) {
  const mover = ctx.mover;
  const winBefore = winPercentForColor(ctx.beforeEvalWhite, mover);
  const winAfter = winPercentForColor(ctx.afterEvalWhite, mover);
  const loss = Math.max(0, winBefore - winAfter);
  const accuracy = accuracyFromLoss(loss);

  let winSecond = null;
  if (ctx.beforeLines && ctx.beforeLines.length > 1) {
    const ev2 = lineEvalWhite(ctx.beforeLines[1], mover);
    winSecond = winPercentForColor(ev2, mover);
  }
  const gap = winSecond === null ? null : Math.max(0, winBefore - winSecond);
  const isBest = !!ctx.bestUci && ctx.bestUci === ctx.uciPlayed;

  const beforeMate = mateForColor(ctx.beforeEvalWhite, mover) && !(ctx.beforeEvalWhite.type === 'mate' && ctx.beforeEvalWhite.value === 0);
  const afterMate = ctx.afterEvalWhite.type === 'mate' && ctx.afterEvalWhite.value !== 0 && mateForColor(ctx.afterEvalWhite, mover);
  const mateDelivered = ctx.afterEvalWhite.type === 'mate' && ctx.afterEvalWhite.value === 0 && ctx.afterEvalWhite.winner === mover;
  const beforeWinning = beforeMate || winBefore >= 75;
  const afterWinning = afterMate || winAfter >= 65;

  let cls;
  let sacrifice = false;
  let missedMate = false;
  // Book moves stay "book" up to the inaccuracy boundary: a few centipawns of
  // multi-threaded eval jitter must not turn known theory (e.g. 2.Qh5) into "inaccuracy".
  const bookOk = !!ctx.inBook && loss <= 10;

  if (ctx.legalCountBefore === 1) {
    cls = 'forced';
  } else if (bookOk) {
    cls = 'book';
  } else if (isBest) {
    sacrifice = detectSacrifice(ctx.fenBefore, mover, ctx.pv, 6);
    const onlyMoveStrong = gap !== null && gap >= 12 && winSecond <= 70;
    if (sacrifice && loss <= 2.5 && winAfter >= 45 && (onlyMoveStrong || afterMate || mateDelivered)) cls = 'brilliant';
    else if (gap !== null && gap >= 15 && winBefore >= 30 && winSecond <= 62) cls = 'great';
    else cls = 'best';
  } else if (loss <= 2.0) {
    cls = 'excellent';
  } else if ((beforeMate && !afterMate) || (beforeWinning && !afterWinning && loss >= 8)) {
    cls = 'miss';
    missedMate = beforeMate && !afterMate;
  } else if (loss <= 5) {
    cls = 'good';
  } else if (loss <= 10) {
    cls = 'inaccuracy';
  } else if (loss <= 20) {
    cls = 'mistake';
  } else {
    cls = 'blunder';
  }

  return {
    cls, loss, accuracy, winBefore, winAfter, winSecond, gap, isBest, sacrifice, missedMate, isBook: cls === 'book',
  };
}

const RATING_TABLE = [
  [0, 100], [30, 180], [40, 300], [50, 480], [55, 600], [60, 750], [65, 900], [70, 1070],
  [75, 1250], [80, 1450], [85, 1650], [90, 1900], [94, 2150], [97, 2400], [100, 2700],
];

export function ratingFromAccuracy(acc) {
  if (acc === null || acc === undefined) return null;
  const a = clamp(acc, 0, 100);
  for (let i = 1; i < RATING_TABLE.length; i++) {
    const [x1, y1] = RATING_TABLE[i];
    const [x0, y0] = RATING_TABLE[i - 1];
    if (a <= x1) {
      const t = (a - x0) / (x1 - x0);
      return Math.round((y0 + t * (y1 - y0)) / 10) * 10;
    }
  }
  return 2700;
}

export function emptyCounts() {
  const c = {};
  for (const k of Object.keys(CLASS_INFO)) c[k] = 0;
  return c;
}

export function summarize(moveResults, moves) {
  const blank = () => ({ accuracy: null, rating: null, avgLoss: null, count: 0, accuracySum: 0, lossSum: 0, counts: emptyCounts() });
  const w = blank();
  const b = blank();
  for (let i = 0; i < moves.length; i++) {
    const res = moveResults[i];
    if (!res) continue;
    const side = moves[i].color === 'w' ? w : b;
    side.accuracySum += res.accuracy;
    side.lossSum += res.loss;
    side.count++;
    side.counts[res.cls] = (side.counts[res.cls] || 0) + 1;
  }
  for (const s of [w, b]) {
    if (s.count > 0) {
      s.accuracy = s.accuracySum / s.count;
      s.rating = ratingFromAccuracy(s.accuracy);
      s.avgLoss = s.lossSum / s.count;
    }
  }
  return { w, b };
}

// Convert a UCI move list starting from `fen` into SAN tokens (stops at an illegal move).
export function pvToSan(fen, pv, maxMoves = 16) {
  const out = [];
  if (!pv) return out;
  const g = new Chess(fen);
  for (let i = 0; i < pv.length && i < maxMoves; i++) {
    const u = pv[i];
    try {
      const mv = g.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
      if (!mv) break;
      out.push(mv.san);
    } catch (e) { break; }
  }
  return out;
}

export function uciToSan(fen, uci) {
  const arr = pvToSan(fen, [uci], 1);
  return arr.length ? arr[0] : null;
}

// Terminal state for a chess.js instance.
export function terminalOf(chess) {
  if (chess.isCheckmate()) return { type: 'checkmate', winner: chess.turn() === 'w' ? 'b' : 'w' };
  if (chess.isStalemate()) return { type: 'draw', reason: 'stalemate' };
  if (chess.isInsufficientMaterial()) return { type: 'draw', reason: 'material' };
  if (chess.isThreefoldRepetition()) return { type: 'draw', reason: 'repetition' };
  if (chess.isDraw()) return { type: 'draw', reason: '50-move' };
  return null;
}
