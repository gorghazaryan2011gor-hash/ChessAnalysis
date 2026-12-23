// PGN loading + game model construction (positions, moves, opening book).
import { Chess, DEFAULT_POSITION, terminalOf } from './review.js';

export const DEMO_PGN = `[Event "Париж, Опера"]
[Site "Париж"]
[Date "1858.??.??"]
[Round "?"]
[White "Пол Морфи"]
[Black "Герцог Карл и граф Изуар"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7
8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7
14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;

export function headerGet(headers, name) {
  if (!headers) return '';
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k] == null ? '' : String(headers[k]);
  }
  return '';
}

function tryLoad(text) {
  const c = new Chess();
  c.loadPgn(text);
  const hist = c.history({ verbose: true });
  if (!hist.length) throw new Error('no moves');
  return c;
}

// Accepts a full PGN (possibly with several games); returns a Chess instance of the first parseable game.
export function parsePgn(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) throw new Error('Пустой текст PGN');
  const candidates = [];
  const parts = text.split(/(?=^\[Event\s)/m).map(s => s.trim()).filter(Boolean);
  if (parts.length > 1) candidates.push(...parts);
  candidates.push(text);
  let lastErr = null;
  for (const cand of candidates) {
    try { return tryLoad(cand); } catch (e) { lastErr = e; }
  }
  const detail = lastErr && lastErr.message ? lastErr.message : 'неизвестная ошибка';
  throw new Error('Не удалось разобрать PGN (' + detail + ')');
}

function countPieces(fen) {
  let n = 0;
  for (const ch of fen.split(' ')[0]) {
    if (/[a-zA-Z]/.test(ch)) n++;
  }
  return n;
}

function parseOpening(raw, plies) {
  const idx = raw.indexOf(' ');
  if (idx < 0) return { eco: '', name: raw, plies };
  return { eco: raw.slice(0, idx), name: raw.slice(idx + 1), plies };
}

export function buildModel(loaded, openings) {
  const headers = {};
  const h = loaded.header();
  for (const k of Object.keys(h)) headers[k] = h[k];

  const hist = loaded.history({ verbose: true });
  const startFen = headerGet(headers, 'FEN') || DEFAULT_POSITION;
  const replay = new Chess(startFen);
  const positions = [];
  const moves = [];

  for (let i = 0; i <= hist.length; i++) {
    const legal = replay.moves({ verbose: true });
    const fen = replay.fen();
    const fullmove = parseInt(fen.split(' ')[5], 10) || 1;
    const pos = {
      fen,
      turn: replay.turn(),
      legalCount: legal.length,
      check: replay.isCheck(),
      terminal: null,
      fullmove,
      pieceCount: countPieces(fen),
    };
    if (i === hist.length) pos.terminal = terminalOf(replay);
    positions.push(pos);
    if (i === hist.length) break;

    const hm = hist[i];
    let res = null;
    try { res = replay.move({ from: hm.from, to: hm.to, promotion: hm.promotion || undefined }); } catch (e) { res = null; }
    if (!res) throw new Error('Не удалось применить ход ' + (i + 1));
    moves.push({
      index: i,
      san: res.san,
      uci: res.from + res.to + (res.promotion || ''),
      from: res.from,
      to: res.to,
      promotion: res.promotion || null,
      color: res.color,
      piece: res.piece,
      captured: res.captured || null,
      flags: res.flags,
      moveNumber: fullmove,
      fenBefore: positions[i].fen,
      fenAfter: replay.fen(),
    });
  }

  // Opening book: longest prefix of played moves found in the openings map.
  const openingNames = [null];
  let opening = null;
  let bookPlies = 0;
  const seq = [];
  for (let i = 0; i < moves.length; i++) {
    seq.push(moves[i].uci);
    const raw = openings ? openings[seq.join(' ')] : null;
    if (!raw) break;
    bookPlies = i + 1;
    opening = parseOpening(raw, bookPlies);
    openingNames.push(opening);
  }

  let result = headerGet(headers, 'Result').trim();
  if (!result || result === '*') {
    const last = positions[positions.length - 1];
    if (last.terminal && last.terminal.type === 'checkmate') result = last.terminal.winner === 'w' ? '1-0' : '0-1';
    else if (last.terminal) result = '1/2-1/2';
    else result = '*';
  }

  return {
    headers,
    moves,
    positions,
    fens: positions.map(p => p.fen),
    opening,
    openingNames,
    bookPlies,
    startFen,
    result,
  };
}

export function displayResult(res, short = false) {
  if (res === '1-0') return short ? '1–0' : 'Победа белых · 1–0';
  if (res === '0-1') return short ? '0–1' : 'Победа чёрных · 0–1';
  if (res === '1/2-1/2') return short ? '½–½' : 'Ничья · ½–½';
  return short ? '*' : 'Партия не завершена';
}
