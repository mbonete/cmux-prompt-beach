import type { Actions } from '../app/actions';
import { morph } from './morph';
import { esc, refreshTimes } from '../app/format';
import type { AppState } from '../app/state';
import { askBlock, bindAgentActions, btn, stateLine, whereLine, type AgentHooks } from './agentView';
import { icon } from './icons';

// The anchored agent card: a compact read of the selected agent next to them in
// the world, with that state's main action and Open in cmux. It follows the
// person on screen, flips sides near an edge, and docks to the right edge when
// they are off screen. Expand hands over to the side panel.
//
// It never jumps: while the camera flies to someone the card waits unseen and
// appears once the camera has nearly landed, and a change of place (docking,
// undocking, changing sides) glides instead of snapping.

/** Clear space between the person and the card: about a metre (a waving arm) on screen, plus a margin. */
const REACH_M = 1.1;
const GAP_MIN = 56;
const GAP_MAX = 170;

/** Space between a person and their card, from how many pixels a metre spans at them. */
export function cardGap(pxPerM: number): number {
  return Math.round(Math.min(GAP_MAX, Math.max(GAP_MIN, pxPerM * REACH_M + 18)));
}
const MARGIN = 14;
/** How fast the leftover of a change of place fades (per second): about 0.3 s to settle. */
const GLIDE_RATE = 10;

export interface Insets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export class AgentCard {
  readonly el: HTMLElement;
  private html = '';
  private id: string | null = null;
  private side: 'right' | 'left' = 'right';
  /** Hidden until the camera lands (see hold). */
  private held = false;
  /** Where the card was last drawn, which kind of place that was, and what's left of a glide. */
  private drawn: { x: number; y: number } | null = null;
  private mode: 'docked' | 'right' | 'left' | null = null;
  private drift = { x: 0, y: 0 };
  private lastPlaced = 0;
  /** Reduced motion: changes of place cut instead of gliding. */
  reducedMotion = false;

  constructor(
    parent: HTMLElement,
    private readonly state: AppState,
    actions: Actions,
    hooks: AgentHooks,
  ) {
    this.el = document.createElement('article');
    this.el.className = 'card';
    this.el.hidden = true;
    this.el.setAttribute('aria-live', 'polite');
    parent.appendChild(this.el);
    bindAgentActions(this.el, state, actions, hooks);
  }

  /** Repaints from state (only when the markup actually changed). */
  render() {
    const row = this.state.selectedRow;
    const show = Boolean(row) && !this.state.expanded;
    if (!show || !row) {
      this.el.hidden = true;
      this.id = null;
      this.html = '';
      this.setHeld(false);
      return;
    }
    const it = row.item;
    const html = `<header class="card__head"><div class="card__titles"><h2 class="card__title">${esc(it.title)}</h2>${whereLine(it)}</div>${
      '<button type="button" class="icon-btn" data-act="close" aria-label="Close" title="Close (Esc)">' + icon('close', 'i') + '</button>'
    }</header>${stateLine(row)}<div class="card__body">${askBlock(row, this.state, false)}</div><footer class="card__foot">${btn('jump', 'Open in cmux', {
      icon: 'open',
      cls: 'btn--quiet',
    })}${btn('expand', 'Expand', { icon: 'expand', cls: 'btn--quiet', title: 'Conversation, reply and details' })}</footer>`;
    const entering = this.id !== it.surfaceId;
    this.el.dataset.id = it.surfaceId;
    this.el.dataset.lane = row.lane;
    if (html !== this.html) {
      // Another agent: start fresh. The same one: patch, so scroll, a chosen
      // option, typed text and focus survive the update.
      if (entering) this.el.innerHTML = html;
      else morph(this.el, html);
      this.html = html;
    }
    if (entering) {
      this.id = it.surfaceId;
      this.el.hidden = false;
      this.setHeld(false);
      this.enter();
    }
    refreshTimes(this.el);
  }

  /**
   * Keeps a card that just opened out of sight while the camera flies to its
   * person: on the way it would sit docked, then jump beside them as they come
   * into view, then maybe change sides as the camera settles. It still takes its
   * space, so the camera frames the person with room for it. `reveal` shows it.
   */
  hold() {
    if (this.el.hidden) return;
    this.setHeld(true);
    this.el.classList.remove('card--in');
  }

  get waiting() {
    return this.held;
  }

  /** At the last placement, the person was out of reach and the card sat docked at the edge. */
  get docked() {
    return this.mode === 'docked';
  }

  /** Shows a held card where it belongs now, with its usual entrance. */
  reveal() {
    if (!this.held) return;
    this.setHeld(false);
    this.enter();
  }

  private setHeld(on: boolean) {
    this.held = on;
    this.el.classList.toggle('card--held', on);
  }

  /**
   * Starts fresh at its place (no glide from the previous one) and plays the
   * entrance. The right side first: the camera frames the person with room there.
   */
  private enter() {
    this.side = 'right';
    this.drawn = null;
    this.mode = null;
    this.drift = { x: 0, y: 0 };
    this.el.classList.remove('card--in');
    void this.el.offsetWidth;
    this.el.classList.add('card--in');
  }

  /**
   * Places the card beside a screen point (the person's head), or docks it when
   * the point is off screen. Called every frame while a card is open.
   */
  /** The gap used at the last placement (the camera framing makes room for it). */
  gap = 72;

  place(anchor: { x: number; y: number; pxPerM?: number } | null, view: { w: number; h: number }, insets: Insets) {
    if (this.el.hidden) return;
    const GAP = anchor?.pxPerM ? cardGap(anchor.pxPerM) : this.gap;
    this.gap = GAP;
    const w = this.el.offsetWidth;
    const h = this.el.offsetHeight;
    const minX = insets.left + MARGIN;
    const maxX = view.w - insets.right - MARGIN - w;
    const minY = insets.top + MARGIN;
    const maxY = view.h - insets.bottom - MARGIN - h;
    const now = performance.now();
    const dt = this.lastPlaced ? Math.min(0.1, (now - this.lastPlaced) / 1000) : 0;
    this.lastPlaced = now;
    let x: number;
    let y: number;
    const docked = !anchor || anchor.x < insets.left || anchor.x > view.w - insets.right || anchor.y < insets.top || anchor.y > view.h - insets.bottom;
    if (docked || !anchor) {
      x = maxX;
      y = Math.max(minY, Math.min(maxY, (view.h - h) / 2));
    } else {
      // Keep the side it's on unless it no longer fits there.
      const fitsRight = anchor.x + GAP + w <= view.w - insets.right - MARGIN;
      const fitsLeft = anchor.x - GAP - w >= minX;
      if (this.side === 'right' && !fitsRight && fitsLeft) this.side = 'left';
      else if (this.side === 'left' && !fitsLeft && fitsRight) this.side = 'right';
      x = this.side === 'right' ? anchor.x + GAP : anchor.x - GAP - w;
      y = anchor.y - Math.min(64, h * 0.3);
      x = Math.max(minX, Math.min(maxX, x));
      y = Math.max(minY, Math.min(maxY, y));
    }
    // A change of place (docking, undocking, changing sides) would move the card
    // hundreds of pixels in one frame. Start the new place from where the card is
    // drawn and let the difference fade, so it glides there; while it stays in one
    // kind of place it follows the person directly, with no added lag.
    const mode = docked ? 'docked' : this.side;
    if (this.drawn && this.mode !== null && mode !== this.mode && !this.reducedMotion && !this.held) {
      this.drift = { x: this.drawn.x - x, y: this.drawn.y - y };
    }
    this.mode = mode;
    if (this.held || this.reducedMotion) this.drift = { x: 0, y: 0 };
    else {
      const k = Math.exp(-dt * GLIDE_RATE);
      this.drift.x = Math.abs(this.drift.x * k) < 0.5 ? 0 : this.drift.x * k;
      this.drift.y = Math.abs(this.drift.y * k) < 0.5 ? 0 : this.drift.y * k;
    }
    x += this.drift.x;
    y += this.drift.y;
    this.drawn = { x, y };
    this.el.classList.toggle('card--docked', docked);
    this.el.classList.toggle('card--left', !docked && this.side === 'left');
    this.el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  get open() {
    return !this.el.hidden;
  }
}

