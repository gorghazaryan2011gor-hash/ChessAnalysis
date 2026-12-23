// Chessboard rendering + click/drag input + best-move arrows. No game/review state here.
import { Chess } from './review.js';

const FILES = 'abcdefgh';
const SVG_NS = 'http://www.w3.org/2000/svg';

export class BoardView {
  constructor({ boardEl, squaresEl, arrowsEl, promoEl, callbacks = {} }) {
    this.boardEl = boardEl;
    this.squaresEl = squaresEl;
    this.arrowsEl = arrowsEl;
    this.promoEl = promoEl;
    this.cb = callbacks;

    this.model = null;
    this.positionKey = null;
    this.renderKey = null;
    this.chess = null;
    this.selection = null;
    this.userArrows = [];
    this.drag = null;
    this.arrowStart = null;
    this.arrowCurrent = null;
    this.hoverSquare = null;
    this.pendingPromo = null;
    this.squareEls = new Map();

    this._bind();
  }

  // model: { fen, orientation, positionKey, lastMove:{from,to}|null, checkSquare, arrows:[{from,to,color}], canMove }
  update(model) {
    const key = model.fen + '|' + model.orientation;
    const posKey = model.positionKey || model.fen;
    if (posKey !== this.positionKey) {
      this.userArrows = [];
      this.selection = null;
      this.hoverSquare = null;
      this.pendingPromo = null;
      this.hidePromo();
    }
    this.positionKey = posKey;
    this.model = model;
    if (key !== this.renderKey) {
      this.chess = null;
      this.renderSquares();
      this.renderKey = key;
    }
    this.boardEl.style.setProperty('--bs', this.boardEl.clientWidth + 'px');
    this.boardEl.classList.toggle('can-move', !!model.canMove);
    this.renderOverlays();
    this.renderArrows();
  }

  refreshLayout() {
    if (!this.model) return;
    this.boardEl.style.setProperty('--bs', this.boardEl.clientWidth + 'px');
  }

  getChess() {
    if (!this.chess || this.chessFen !== this.model.fen) {
      this.chess = new Chess(this.model.fen);
      this.chessFen = this.model.fen;
    }
    return this.chess;
  }

  renderSquares() {
    const chess = new Chess(this.model.fen);
    const board = chess.board();
    const flipped = this.model.orientation === 'b';
    const rows = flipped ? [...board].reverse() : board;
    const frag = document.createDocumentFragment();
    this.squareEls.clear();
    for (let r = 0; r < 8; r++) {
      const cells = flipped ? [...rows[r]].reverse() : rows[r];
      for (let c = 0; c < 8; c++) {
        const cell = cells[c];
        const fileIdx = flipped ? 7 - c : c;
        const rank = flipped ? r + 1 : 8 - r;
        const sq = FILES[fileIdx] + rank;
        const light = (fileIdx + rank) % 2 === 0;
        const el = document.createElement('div');
        el.className = 'square ' + (light ? 'light' : 'dark');
        el.dataset.square = sq;
        if (cell) {
          const img = document.createElement('img');
          img.className = 'piece';
          img.draggable = false;
          img.alt = '';
          img.src = 'pieces/' + cell.color + cell.type.toUpperCase() + '.svg';
          el.appendChild(img);
        }
        if (r === 7) {
          const f = document.createElement('span');
          f.className = 'coord coord-file';
          f.textContent = FILES[fileIdx];
          el.appendChild(f);
        }
        if (c === 0) {
          const rk = document.createElement('span');
          rk.className = 'coord coord-rank';
          rk.textContent = String(rank);
          el.appendChild(rk);
        }
        this.squareEls.set(sq, el);
        frag.appendChild(el);
      }
    }
    this.squaresEl.replaceChildren(frag);
  }

  targetsFor(from) {
    const map = new Map();
    if (!from) return map;
    let moves = [];
    try { moves = this.getChess().moves({ square: from, verbose: true }); } catch (e) { moves = []; }
    for (const mv of moves) {
      if (!map.has(mv.to)) map.set(mv.to, { promo: false });
      if (mv.promotion) map.get(mv.to).promo = true;
    }
    return map;
  }

  renderOverlays() {
    if (!this.model) return;
    for (const el of this.squareEls.values()) {
      el.classList.remove('last', 'selected', 'check', 'hover-target');
      const h = el.querySelectorAll('.hint, .hint-cap');
      for (const x of h) x.remove();
    }
    const lm = this.model.lastMove;
    if (lm) {
      const a = this.squareEls.get(lm.from);
      const b = this.squareEls.get(lm.to);
      if (a) a.classList.add('last');
      if (b) b.classList.add('last');
    }
    if (this.model.checkSquare) {
      const c = this.squareEls.get(this.model.checkSquare);
      if (c) c.classList.add('check');
    }
    if (this.selection) {
      const sel = this.squareEls.get(this.selection);
      if (sel) sel.classList.add('selected');
      const targets = this.targetsFor(this.selection);
      for (const [to, info] of targets) {
        const el = this.squareEls.get(to);
        if (!el) continue;
        const span = document.createElement('span');
        if (info.promo || el.querySelector('.piece')) {
          span.className = 'hint-cap';
          span.style.borderWidth = Math.max(4, Math.round(this.boardEl.clientWidth / 8 * 0.085)) + 'px';
        } else {
          span.className = 'hint';
        }
        el.appendChild(span);
      }
    }
    if (this.hoverSquare && this.selection && this.drag && this.drag.active) {
      const targets = this.targetsFor(this.selection);
      if (targets.has(this.hoverSquare)) {
        const el = this.squareEls.get(this.hoverSquare);
        if (el) el.classList.add('hover-target');
      }
    }
  }

  sqToCenter(sq) {
    const fileIdx = FILES.indexOf(sq[0]);
    const rank = parseInt(sq[1], 10);
    const flipped = this.model && this.model.orientation === 'b';
    const x = flipped ? 7 - fileIdx : fileIdx;
    const y = flipped ? rank - 1 : 8 - rank;
    return [x + 0.5, y + 0.5];
  }

  appendArrow(svg, { from, to, color }) {
    const [x1, y1] = this.sqToCenter(from);
    const [x2, y2] = this.sqToCenter(to);
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 0.2) return;
    const ux = dx / len, uy = dy / len;
    const headLen = Math.min(0.46, len * 0.5);
    const headHalfW = 0.19;
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('opacity', '0.86');
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', x1.toFixed(3));
    line.setAttribute('y1', y1.toFixed(3));
    const shaftX = x2 - ux * headLen * 0.9;
    const shaftY = y2 - uy * headLen * 0.9;
    line.setAttribute('x2', shaftX.toFixed(3));
    line.setAttribute('y2', shaftY.toFixed(3));
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', '0.155');
    line.setAttribute('stroke-linecap', 'round');
    g.appendChild(line);
    const bx = x2 - ux * headLen, by = y2 - uy * headLen;
    const poly = document.createElementNS(SVG_NS, 'polygon');
    const pts = [
      [x2, y2],
      [bx - uy * headHalfW, by + ux * headHalfW],
      [bx + uy * headHalfW, by - ux * headHalfW],
    ].map(p => p[0].toFixed(3) + ',' + p[1].toFixed(3)).join(' ');
    poly.setAttribute('points', pts);
    poly.setAttribute('fill', color);
    g.appendChild(poly);
    svg.appendChild(g);
  }

  renderArrows() {
    const svg = this.arrowsEl;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!this.model) return;
    const list = [];
    for (const a of (this.model.arrows || [])) list.push(a);
    for (const a of this.userArrows) list.push(a);
    if (this.arrowStart && this.arrowStart.moved && this.arrowCurrent && this.arrowCurrent !== this.arrowStart.sq) {
      list.push({ from: this.arrowStart.sq, to: this.arrowCurrent, color: '#ff9f1c' });
    }
    for (const a of list) this.appendArrow(svg, a);
  }

  squareFromPoint(x, y) {
    const rect = this.boardEl.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return null;
    const col = Math.floor((x - rect.left) / (rect.width / 8));
    const row = Math.floor((y - rect.top) / (rect.height / 8));
    const flipped = this.model && this.model.orientation === 'b';
    const fileIdx = flipped ? 7 - col : col;
    const rank = flipped ? row + 1 : 8 - row;
    return FILES[fileIdx] + rank;
  }

  _bind() {
    this.boardEl.addEventListener('contextmenu', e => e.preventDefault());
    this.boardEl.addEventListener('pointerdown', e => this._onPointerDown(e));
    window.addEventListener('pointermove', e => this._onPointerMove(e));
    window.addEventListener('pointerup', e => this._onPointerUp(e));
    window.addEventListener('pointercancel', () => this._cancelDrag());
    this.promoEl.addEventListener('pointerdown', e => {
      e.stopPropagation();
      if (e.target === this.promoEl) this.cancelPromo();
    });
    this.promoEl.addEventListener('contextmenu', e => e.preventDefault());
  }

  _onPointerDown(e) {
    if (!this.model) return;
    if (e.target.closest && e.target.closest('.promo')) return;
    const sq = this.squareFromPoint(e.clientX, e.clientY);
    if (!sq) return;
    e.preventDefault();

    if (e.button === 2 || (e.button === 0 && e.shiftKey)) {
      this.arrowStart = { sq, x: e.clientX, y: e.clientY, moved: false };
      this.arrowCurrent = sq;
      return;
    }
    if (e.button !== 0) return;
    if (this.pendingPromo) { this.cancelPromo(); return; }

    const chess = this.getChess();
    const piece = chess.get(sq);
    const canMove = !!this.model.canMove;

    if (this.selection) {
      const targets = this.targetsFor(this.selection);
      if (targets.has(sq)) {
        this._tryMove(this.selection, sq, targets.get(sq));
        return;
      }
    }

    if (piece && piece.color === chess.turn()) {
      if (!canMove) {
        if (this.cb.onBlocked) this.cb.onBlocked();
        return;
      }
      this.selection = sq;
      const pieceEl = this.squareEls.get(sq) ? this.squareEls.get(sq).querySelector('.piece') : null;
      this.drag = { from: sq, pieceEl, startX: e.clientX, startY: e.clientY, active: false, ghost: null };
      this.renderOverlays();
      return;
    }

    if (this.selection) {
      this.selection = null;
      this.renderOverlays();
    }
  }

  _onPointerMove(e) {
    if (this.arrowStart) {
      this.arrowStart.moved = this.arrowStart.moved || Math.hypot(e.clientX - this.arrowStart.x, e.clientY - this.arrowStart.y) > 5;
      this.arrowCurrent = this.squareFromPoint(e.clientX, e.clientY);
      this.renderArrows();
      return;
    }
    const d = this.drag;
    if (!d) return;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 5) return;
      d.active = true;
      if (d.pieceEl) {
        const ghost = d.pieceEl.cloneNode(true);
        ghost.classList.add('drag-ghost');
        ghost.classList.remove('dragging-src');
        const size = this.boardEl.getBoundingClientRect().width / 8;
        ghost.style.width = size + 'px';
        ghost.style.height = size + 'px';
        document.body.appendChild(ghost);
        d.ghost = ghost;
        d.pieceEl.classList.add('dragging-src');
      }
    }
    if (d.ghost) {
      d.ghost.style.left = e.clientX + 'px';
      d.ghost.style.top = e.clientY + 'px';
    }
    const hover = this.squareFromPoint(e.clientX, e.clientY);
    if (hover !== this.hoverSquare) {
      this.hoverSquare = hover;
      this.renderOverlays();
    }
  }

  _onPointerUp(e) {
    if (this.arrowStart) {
      const st = this.arrowStart;
      this.arrowStart = null;
      this.arrowCurrent = null;
      const to = this.squareFromPoint(e.clientX, e.clientY);
      if (st.moved && to && to !== st.sq) {
        const idx = this.userArrows.findIndex(a => a.from === st.sq && a.to === to);
        if (idx >= 0) this.userArrows.splice(idx, 1);
        else {
          this.userArrows = this.userArrows.filter(a => !(a.from === st.sq && a.to === to));
          this.userArrows.push({ from: st.sq, to, color: '#ff9f1c' });
        }
      } else if (!st.moved) {
        this.userArrows = [];
      }
      this.renderArrows();
      return;
    }
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.ghost) d.ghost.remove();
    if (d.pieceEl) d.pieceEl.classList.remove('dragging-src');
    const prevHover = this.hoverSquare;
    this.hoverSquare = null;
    if (d.active) {
      const to = this.squareFromPoint(e.clientX, e.clientY);
      if (to && to !== d.from) {
        const targets = this.targetsFor(d.from);
        if (targets.has(to)) {
          this._tryMove(d.from, to, targets.get(to));
          return;
        }
        this.selection = null;
      }
    }
    if (prevHover !== null) this.renderOverlays();
  }

  _cancelDrag() {
    if (this.drag) {
      if (this.drag.ghost) this.drag.ghost.remove();
      if (this.drag.pieceEl) this.drag.pieceEl.classList.remove('dragging-src');
      this.drag = null;
    }
    if (this.arrowStart) { this.arrowStart = null; this.arrowCurrent = null; this.renderArrows(); }
    this.hoverSquare = null;
    this.renderOverlays();
  }

  _tryMove(from, to, info) {
    this.selection = null;
    this.hoverSquare = null;
    if (info && info.promo) {
      this.pendingPromo = { from, to, color: this.getChess().turn() };
      this.renderPromo();
      this.renderOverlays();
      return;
    }
    this.userArrows = [];
    this.renderOverlays();
    if (this.cb.onMove) this.cb.onMove(from, to, null);
  }

  renderPromo() {
    const p = this.pendingPromo;
    if (!p) return;
    const box = document.createElement('div');
    box.className = 'promo-box';
    for (const t of ['q', 'r', 'b', 'n']) {
      const btn = document.createElement('button');
      btn.className = 'promo-btn';
      btn.type = 'button';
      const img = document.createElement('img');
      img.src = 'pieces/' + p.color + t.toUpperCase() + '.svg';
      img.alt = t.toUpperCase();
      img.draggable = false;
      btn.appendChild(img);
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        const cur = this.pendingPromo;
        this.pendingPromo = null;
        this.hidePromo();
        if (cur && this.cb.onMove) {
          this.selection = null;
          this.userArrows = [];
          this.renderOverlays();
          this.cb.onMove(cur.from, cur.to, t);
        }
      });
      box.appendChild(btn);
    }
    this.promoEl.replaceChildren(box);
    this.promoEl.classList.remove('hidden');
  }

  hidePromo() {
    this.promoEl.classList.add('hidden');
    this.promoEl.replaceChildren();
  }

  cancelPromo() {
    this.pendingPromo = null;
    this.hidePromo();
    this.renderOverlays();
  }
}
