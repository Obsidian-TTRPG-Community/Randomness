/**
 * Persistent decks — pure model (design: docs/persistent-decks-design.md).
 *
 * A folder deck is `<Decks folder>/<Name>/` (src/paths.ts): card images
 * (one image = one card), an optional `.rdm` file (textual cards,
 * `Type: Dictionary` recommended), and a `deck.json` holding the
 * deck's settings + drawn/remaining state so the folder is fully
 * self-contained and syncs with the vault.
 *
 * Unlike IPP3-style deck picks (per-run, reshuffled every invocation),
 * a folder deck's `remaining` array IS the shuffled order: shuffling
 * produces a random permutation once, drawing takes from the front.
 * That is what makes "peek at the next card" meaningful and keeps
 * draws honest across sessions — the order was fixed when the deck
 * was shuffled, exactly like a physical deck.
 *
 * Everything here is pure and Obsidian-free (unit-testable): the
 * vault-facing loader/saver lives in deckService.ts.
 */

/**
 * Card orientation. `upright`/`reversed` are the tarot pair (half
 * turn); `right`/`left` are the quarter turns — `right` is 90°
 * clockwise (the card's left edge ends up on top), `left` is 90°
 * anticlockwise. Square cards with a reading on each edge (Story
 * Engine, map tiles) use all four.
 */
export type Facing = "upright" | "right" | "reversed" | "left";

/** All facings in clockwise order; index = quarter turns clockwise. */
export const FACINGS: readonly Facing[] = ["upright", "right", "reversed", "left"];

/** Clockwise quarter-turn count (0–3) for a facing. */
export function facingTurns(f: Facing): number {
    const i = FACINGS.indexOf(f);
    return i < 0 ? 0 : i;
}

/** Human suffix for a non-upright card, e.g. " (reversed)"; "" when upright. */
export function facingLabel(f: Facing): string {
    return f === "upright" ? "" : ` (${f})`;
}

/**
 * CSS class for a facing on a card image (rotation is done in CSS so
 * a non-upright card is the same file, just turned). "" for upright.
 */
export function facingClass(f: Facing): string {
    switch (f) {
        case "reversed": return "is-reversed";
        case "right": return "is-turned-right";
        case "left": return "is-turned-left";
        default: return "";
    }
}

/** Add the facing's CSS class to an image element (no-op when upright). */
export function applyFacingClass(img: HTMLElement, f: Facing): void {
    const c = facingClass(f);
    if (c !== "") img.classList.add(c);
}

/**
 * How a deck's cards may turn: `half` — upright or reversed (tarot);
 * `quarter` — any of the four orientations (square cards / tiles).
 */
export type TurnMode = "half" | "quarter";

export interface DeckCard {
    /** Display name: image basename or dictionary key. */
    name: string;
    /** Vault path of the card's image, when it has one. */
    imagePath?: string;
    /** Dictionary key into the deck's .rdm table, when it has text. */
    textKey?: string;
    /**
     * For decks whose .rdm table is weighted (not a dictionary):
     * the raw item content, evaluated at render time.
     */
    rawText?: string;
}

export interface DeckSettings {
    /**
     * Percent chance (0–100) that a draw comes up reversed. 0 (the
     * default) disables orientation entirely — decks are tarot-ish
     * only when the user opts in.
     */
    flip: number;
    /**
     * Which orientations a turned card can land in. Absent in
     * deck.json files written before quarter turns existed → `half`.
     */
    turn?: TurnMode;
}

export const DEFAULT_DECK_SETTINGS: DeckSettings = { flip: 0, turn: "half" };

/** Settings shape accepted by the draw helpers (a bare number = flip %). */
export type FacingRoll = number | Pick<DeckSettings, "flip" | "turn">;

/**
 * Roll a facing: with probability `flip`% the card is turned; a turned
 * card is `reversed` in half mode, or uniformly one of right /
 * reversed / left in quarter mode.
 */
export function rollFacing(opts: FacingRoll, rand: Rand): Facing {
    const flip = typeof opts === "number" ? opts : opts.flip;
    const turn = typeof opts === "number" ? "half" : (opts.turn ?? "half");
    if (!(flip > 0) || rand() * 100 >= flip) return "upright";
    if (turn !== "quarter") return "reversed";
    const turned: Facing[] = ["right", "reversed", "left"];
    return turned[Math.min(2, Math.floor(rand() * 3))];
}

/**
 * Uniform facing roll for grid deals (`deck:Name|2x2` dungeon
 * grids). A map tile should land in each of its allowed orientations
 * with EQUAL chance, so the deck's flip chance acts as an on/off
 * switch here rather than a probability: 0 keeps every tile upright
 * (rectangular cards that only read lengthways); anything above 0
 * rolls uniformly over the turn mode's facings — `quarter`: all
 * four, `half`: upright or reversed.
 */
export function rollGridFacing(opts: FacingRoll, rand: Rand): Facing {
    const flip = typeof opts === "number" ? opts : opts.flip;
    const turn = typeof opts === "number" ? "half" : (opts.turn ?? "half");
    if (!(flip > 0)) return "upright";
    if (turn === "quarter") {
        return FACINGS[Math.min(3, Math.floor(rand() * 4))];
    }
    return rand() < 0.5 ? "upright" : "reversed";
}

/**
 * The facing a manual rotate lands on next: quarter mode steps 90°
 * clockwise; half mode toggles upright/reversed (a quarter facing —
 * possible after the deck's turn mode was narrowed — normalises to
 * upright first).
 */
export function nextFacing(f: Facing, turn: TurnMode): Facing {
    if (turn === "quarter") return FACINGS[(facingTurns(f) + 1) % 4];
    return f === "upright" ? "reversed" : "upright";
}

export interface DrawnRecord {
    /** Index into the deck's card list. */
    index: number;
    facing: Facing;
    /** Epoch ms of the draw. */
    ts: number;
}

export interface DeckState {
    /** Card count when this state was created — staleness check. */
    total: number;
    /**
     * Indices still in the deck, IN DRAW ORDER (front = top). Set at
     * shuffle time; draws shift from the front.
     */
    remaining: number[];
    /** Draw history, oldest first. */
    drawn: DrawnRecord[];
    /** Reserved: cards removed from the game (survive shuffles). v2. */
    removed: number[];
}

/** The serialised shape of a deck folder's deck.json. */
export interface DeckFileJson {
    settings?: Partial<DeckSettings>;
    state?: DeckState;
}

/** RNG signature: returns [0, 1). Injectable for tests. */
export type Rand = () => number;

// ────────────────────────────────────────────────────────────────────
// Card-list construction: pair images with text entries by slug.
// ────────────────────────────────────────────────────────────────────

/**
 * Normalise a card name for image↔key pairing: lowercase, `-`/`_`
 * treated as spaces, whitespace collapsed. `the-tower` ⇔ `The Tower`.
 */
export function cardSlug(s: string): string {
    return s
        .toLowerCase()
        .replace(/[-_]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

export interface ImageEntry {
    /** Vault path. */
    path: string;
    /** Filename without extension. */
    basename: string;
}

export interface TextEntry {
    /** Dictionary key (display name). */
    key: string;
    /** Raw content for weighted (non-dictionary) tables. */
    rawText?: string;
}

/**
 * Build the deck's card list from its folder contents.
 *
 * Text entries come first in their declared order (the .rdm author's
 * order), each picking up a matching image by slug. Images that match
 * no text entry follow, sorted by name, as image-only cards. Order
 * only matters for stable indices — play order comes from shuffling.
 */
export function buildCards(
    images: ImageEntry[],
    texts: TextEntry[]
): DeckCard[] {
    const bySlug = new Map<string, ImageEntry>();
    for (const img of images) {
        const slug = cardSlug(img.basename);
        // First image wins on a slug collision; later dupes become
        // their own image-only cards below rather than vanishing.
        if (!bySlug.has(slug)) bySlug.set(slug, img);
    }
    const used = new Set<ImageEntry>();
    const cards: DeckCard[] = [];
    for (const t of texts) {
        const img = bySlug.get(cardSlug(t.key));
        if (img && !used.has(img)) {
            used.add(img);
            cards.push({
                name: t.key,
                imagePath: img.path,
                ...(t.rawText !== undefined
                    ? { rawText: t.rawText }
                    : { textKey: t.key }),
            });
        } else {
            cards.push({
                name: t.key,
                ...(t.rawText !== undefined
                    ? { rawText: t.rawText }
                    : { textKey: t.key }),
            });
        }
    }
    const leftovers = images
        .filter((i) => !used.has(i))
        .sort((a, b) => a.basename.localeCompare(b.basename));
    for (const img of leftovers) {
        cards.push({ name: img.basename, imagePath: img.path });
    }
    return cards;
}

// ────────────────────────────────────────────────────────────────────
// State operations. All mutate the passed state in place and return
// what the caller needs; persistence is the service's problem.
// ────────────────────────────────────────────────────────────────────

/** A full deck: every index present, freshly shuffled. */
export function freshState(cardCount: number, rand: Rand): DeckState {
    return {
        total: cardCount,
        remaining: shuffledIndices(cardCount, rand),
        drawn: [],
        removed: [],
    };
}

function shuffledIndices(n: number, rand: Rand): number[] {
    const idx = Array.from({ length: n }, (_, i) => i);
    // Fisher–Yates.
    for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    return idx;
}

/**
 * Check a loaded state against the current card list. If the deck
 * changed since the state was saved (cards added/removed → count
 * mismatch, or indices out of range), the state is stale: return a
 * fresh shuffle instead of half-valid history.
 */
export function validateState(
    state: DeckState | undefined,
    cardCount: number,
    rand: Rand
): { state: DeckState; wasStale: boolean } {
    if (
        !state ||
        state.total !== cardCount ||
        !Array.isArray(state.remaining) ||
        !Array.isArray(state.drawn) ||
        hasBadIndex(state, cardCount)
    ) {
        return { state: freshState(cardCount, rand), wasStale: state !== undefined };
    }
    if (!Array.isArray(state.removed)) state.removed = [];
    return { state, wasStale: false };
}

function hasBadIndex(state: DeckState, cardCount: number): boolean {
    const bad = (i: number): boolean =>
        !Number.isInteger(i) || i < 0 || i >= cardCount;
    return (
        state.remaining.some(bad) ||
        state.drawn.some((d) => bad(d.index)) ||
        (Array.isArray(state.removed) && state.removed.some(bad))
    );
}

/**
 * Draw the top card. Returns the record (also appended to `drawn`),
 * or null when the deck is empty. Facing rolls against `flip`.
 */
export function drawTop(
    state: DeckState,
    flip: FacingRoll,
    rand: Rand,
    now: () => number = Date.now,
    roll: (opts: FacingRoll, rand: Rand) => Facing = rollFacing
): DrawnRecord | null {
    const index = state.remaining.shift();
    if (index === undefined) return null;
    const facing = roll(flip, rand);
    const rec: DrawnRecord = { index, facing, ts: now() };
    state.drawn.push(rec);
    return rec;
}

/**
 * Return the last `n` draws to the deck, burying each at a random
 * position — NOT back on top like `undoDraw`, because a grid reroll
 * that stacked its tiles back on top would deal the same cards into
 * the same cells again. Returns how many actually went back.
 */
export function returnLastDrawn(
    state: DeckState,
    n: number,
    rand: Rand
): number {
    let returned = 0;
    for (let i = 0; i < n; i++) {
        const rec = state.drawn.pop();
        if (!rec) break;
        const pos = Math.floor(rand() * (state.remaining.length + 1));
        state.remaining.splice(pos, 0, rec.index);
        returned++;
    }
    return returned;
}

/**
 * Reroll ONE draw in place (a single grid tile): the record at `pos`
 * in the draw history goes back into the deck at a random position
 * and the new top card takes over its history slot, so every other
 * tile keeps its cell. On an otherwise-empty deck the buried card is
 * immediately redrawn — the tile rerolls its orientation only.
 */
export function rerollDrawnAt(
    state: DeckState,
    pos: number,
    facingOpts: FacingRoll,
    rand: Rand,
    now: () => number = Date.now
): DrawnRecord | null {
    if (pos < 0 || pos >= state.drawn.length) return null;
    const [old] = state.drawn.splice(pos, 1);
    const bury = Math.floor(rand() * (state.remaining.length + 1));
    state.remaining.splice(bury, 0, old.index);
    // Burial guarantees at least one card remains, so this draw
    // cannot come up empty.
    const index = state.remaining.shift() as number;
    const rec: DrawnRecord = {
        index,
        facing: rollGridFacing(facingOpts, rand),
        ts: now(),
    };
    state.drawn.splice(pos, 0, rec);
    return rec;
}

/** Manually turn one drawn record to its next facing (grid ↻). */
export function rotateDrawnAt(
    state: DeckState,
    pos: number,
    turn: TurnMode
): DrawnRecord | null {
    const rec = state.drawn[pos];
    if (!rec) return null;
    rec.facing = nextFacing(rec.facing, turn);
    return rec;
}

/** Look at the next n cards without drawing them. */
export function peekTop(state: DeckState, n: number): number[] {
    return state.remaining.slice(0, Math.max(0, n));
}

/**
 * Draw-and-replace: reveal the top card, then slide it back into the
 * deck at a random position. No history entry — the deck is unchanged
 * except that its order shifted, like showing a card and burying it.
 */
export function drawAndReplace(
    state: DeckState,
    flip: FacingRoll,
    rand: Rand
): { index: number; facing: Facing } | null {
    const index = state.remaining.shift();
    if (index === undefined) return null;
    const facing = rollFacing(flip, rand);
    const pos = Math.floor(rand() * (state.remaining.length + 1));
    state.remaining.splice(pos, 0, index);
    return { index, facing };
}

/**
 * Undo the most recent draw: the card goes back on TOP (as if the
 * draw never happened). Returns the undone record or null.
 */
export function undoDraw(state: DeckState): DrawnRecord | null {
    const rec = state.drawn.pop();
    if (!rec) return null;
    state.remaining.unshift(rec.index);
    return rec;
}

/** Shuffle: everything (except `removed`) back in, history cleared. */
export function reshuffle(state: DeckState, rand: Rand): void {
    const removed = new Set(state.removed);
    const all = Array.from({ length: state.total }, (_, i) => i).filter(
        (i) => !removed.has(i)
    );
    // Fisher–Yates over the kept indices.
    for (let i = all.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [all[i], all[j]] = [all[j], all[i]];
    }
    state.remaining = all;
    state.drawn = [];
}

// ────────────────────────────────────────────────────────────────────
// In-generator persistent table decks (`Deck: persistent`). These
// keep IPP3's weighted-random draw (weights are meaningful on tables,
// unlike physical decks), so `remaining` is a pool, not an order.
// ────────────────────────────────────────────────────────────────────

/**
 * Weighted draw from a persistent table-deck state. `weights[i]` is
 * the weight of card/item i. Returns the drawn index or null.
 */
export function drawWeighted(
    state: DeckState,
    weights: number[],
    rand: Rand,
    now: () => number = Date.now
): number | null {
    if (state.remaining.length === 0) return null;
    let totalWeight = 0;
    for (const i of state.remaining) totalWeight += weights[i] ?? 1;
    let r = rand() * totalWeight;
    let pickPos = state.remaining.length - 1;
    for (let p = 0; p < state.remaining.length; p++) {
        const w = weights[state.remaining[p]] ?? 1;
        if (r < w) {
            pickPos = p;
            break;
        }
        r -= w;
    }
    const [index] = state.remaining.splice(pickPos, 1);
    state.drawn.push({ index, facing: "upright", ts: now() });
    return index;
}
