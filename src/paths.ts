/**
 * Where Randomness keeps things in the vault.
 *
 * One setting — the **Randomness folder** — anchors everything the
 * plugin creates. Sub-folders are created only when something is
 * first written into them:
 *
 *     <Randomness folder>/
 *         Generators/                 (+ Randomness Examples/, fantasy-hub/)
 *         Decks/<Name>/
 *         Portraits/                  (+ the portrait pack)
 *         Randomness Guide/
 *         Randomness Reference.md
 *
 * The older "Generator root" setting (`generatorRoot`) survives as an
 * optional override for the Generators folder only.
 *
 * Back-compat is the whole point of the two-mode design: an install
 * that predates the Randomness folder has `randomnessFolder === ""`,
 * and in that mode EVERY path below comes out exactly as it did in
 * 1.28.0 (decks under `<generatorRoot>/Decks`, the guide and the
 * reference note at the vault root, …). Nothing moves until the user
 * sets a Randomness folder. Fresh installs get `"Randomness"`
 * (see `RandomnessPlugin.loadSettings`).
 *
 * Pure functions over the two settings so they're trivially testable
 * and every caller agrees.
 */

export interface FolderSettings {
    randomnessFolder?: string;
    generatorRoot?: string;
    /** Recorded (not derived) — where the portrait pack was installed. */
    portraitPackPath?: string;
}

export const GENERATORS_SUBFOLDER = "Generators";
export const DECKS_SUBFOLDER = "Decks";
export const PORTRAITS_SUBFOLDER = "Portraits";
export const GUIDE_SUBFOLDER = "Randomness Guide";
export const EXAMPLES_SUBFOLDER = "Randomness Examples";
export const REFERENCE_FILENAME = "Randomness Reference.md";
export const PORTRAIT_PACK_SUBFOLDER = "fantasy_ink_parts_pack";

/**
 * Tidy a user-typed folder path: trim, unify separators, collapse
 * repeats, strip leading/trailing slashes. `""` means the vault root.
 * (Mirrors Obsidian's normalizePath for the cases we care about, and
 * keeps this module free of an `obsidian` import.)
 */
export function cleanFolder(path: string | undefined | null): string {
    return (path ?? "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/\/+/g, "/")
        .replace(/^\/+|\/+$/g, "");
}

export function joinFolder(parent: string, child: string): string {
    const p = cleanFolder(parent);
    return p === "" ? child : `${p}/${child}`;
}

/** The Randomness folder, cleaned. `""` = not set (legacy layout). */
export function randomnessFolder(s: FolderSettings | null | undefined): string {
    return cleanFolder(s?.randomnessFolder);
}

/** True when this install uses the Randomness-folder layout. */
export function usesRandomnessFolder(s: FolderSettings | null | undefined): boolean {
    return randomnessFolder(s) !== "";
}

/**
 * Where generators live: the browser scans here, `Use:` falls back
 * here, New Generator writes here. An explicit Generator root wins;
 * otherwise `<Randomness>/Generators`; legacy installs with neither
 * get `""` (whole vault), as before.
 */
export function generatorsFolder(s: FolderSettings | null | undefined): string {
    const override = cleanFolder(s?.generatorRoot);
    if (override !== "") return override;
    const rf = randomnessFolder(s);
    return rf === "" ? "" : joinFolder(rf, GENERATORS_SUBFOLDER);
}

/** Folder decks: `<Randomness>/Decks`, legacy `<root>/Decks` or `Decks`. */
export function decksFolder(s: FolderSettings | null | undefined): string {
    const rf = randomnessFolder(s);
    if (rf !== "") return joinFolder(rf, DECKS_SUBFOLDER);
    return joinFolder(cleanFolder(s?.generatorRoot), DECKS_SUBFOLDER);
}

/** Example generators — inside the Generators folder so the browser lists them. */
export function examplesFolder(s: FolderSettings | null | undefined): string {
    const gens = generatorsFolder(s);
    // Legacy with no root: the old UI refused to seed examples at all
    // (it needed a root). Keep a sane answer for callers anyway.
    return joinFolder(gens === "" ? GENERATORS_SUBFOLDER : gens, EXAMPLES_SUBFOLDER);
}

/** Beginner's guide notes. */
export function guideFolder(s: FolderSettings | null | undefined): string {
    return joinFolder(randomnessFolder(s), GUIDE_SUBFOLDER);
}

/** The syntax reference note. */
export function referencePath(s: FolderSettings | null | undefined): string {
    return joinFolder(randomnessFolder(s), REFERENCE_FILENAME);
}

/** PNGs saved from the browser pane's Portraits tab (and the API default). */
export function portraitsFolder(s: FolderSettings | null | undefined): string {
    return joinFolder(randomnessFolder(s), PORTRAITS_SUBFOLDER);
}

/** Where a FRESH portrait-pack install lands. */
export function portraitPackInstallFolder(s: FolderSettings | null | undefined): string {
    const rf = randomnessFolder(s);
    if (rf !== "") return joinFolder(portraitsFolder(s), PORTRAIT_PACK_SUBFOLDER);
    // Legacy: under the Generator root, or "Generators" when unset.
    const root = cleanFolder(s?.generatorRoot) || GENERATORS_SUBFOLDER;
    return joinFolder(root, PORTRAIT_PACK_SUBFOLDER);
}

/**
 * True when `path` is a place the plugin itself installed the portrait
 * pack under settings `s` — its current install folder, the pre-1.29
 * one for the same Generator root, or the very first default, the
 * vault-root `fantasy_ink_parts_pack`. A pack the user put somewhere else by
 * hand is theirs, and is never offered for a move.
 */
export function isPluginPackLocation(
    path: string | undefined,
    s: FolderSettings | null | undefined
): boolean {
    const p = cleanFolder(path);
    if (p === "") return false;
    return (
        p === portraitPackInstallFolder(s) ||
        // where the pre-1.29 layout would have put it for this root
        p === portraitPackInstallFolder({ generatorRoot: s?.generatorRoot }) ||
        p === PORTRAIT_PACK_SUBFOLDER
    );
}

/** Fantasy Hub generators (templates follow Templater's folder when set). */
export function fantasyHubFolder(s: FolderSettings | null | undefined): string {
    return joinFolder(generatorsFolder(s) || GENERATORS_SUBFOLDER, "fantasy-hub");
}

/** One relocatable item, for the "move contents" offer. */
export interface Relocation {
    /** Human label: "Decks", "Randomness Guide", … */
    label: string;
    from: string;
    to: string;
}

/**
 * What would need moving when the folder settings change from `before`
 * to `after`. Only items whose location actually changed; never the
 * vault root (`""`) as a source — that's "the whole vault", not a
 * folder we own. The caller filters to the ones that exist on disk and
 * whose destination is free.
 */
export function relocationsBetween(
    before: FolderSettings,
    after: FolderSettings
): Relocation[] {
    const pairs: Array<[string, (s: FolderSettings | null | undefined) => string]> = [
        ["Generators", generatorsFolder],
        ["Decks", decksFolder],
        ["Portraits", portraitsFolder],
        ["Randomness Guide", guideFolder],
        ["Randomness Reference", referencePath],
    ];
    const out: Relocation[] = [];
    // The portrait pack's location is recorded, not derived, so it gets
    // its own entry — but only for a pack the plugin installed.
    const pack = cleanFolder(before?.portraitPackPath);
    const packTo = portraitPackInstallFolder(after);
    const packMoves =
        isPluginPackLocation(pack, before) &&
        pack !== packTo &&
        !packTo.startsWith(pack + "/");
    for (const [label, fn] of pairs) {
        const from = fn(before);
        const to = fn(after);
        if (from === "" || from === to) continue;
        // Moving a folder into its own subtree is impossible (and
        // would be the vault-root case in disguise for Generators).
        if (to.startsWith(from + "/")) continue;
        out.push({ label, from, to });
    }
    // (A pack inside another moved folder — a legacy Generator root —
    // is still listed: nested-first ordering below moves it to its own
    // place before its parent folder goes.)
    if (packMoves) {
        out.push({ label: "Portrait pack", from: pack, to: packTo });
    }
    // Nested sources first: with a legacy Generator root, Decks lives
    // INSIDE the Generators folder (`Gens/Decks`). Moving Generators
    // first would drag the decks along to the wrong place.
    const depth = (p: string): number => p.split("/").length;
    return out
        .map((r, i) => ({ r, i }))
        .sort((a, b) => depth(b.r.from) - depth(a.r.from) || a.i - b.i)
        .map((x) => x.r);
}

/**
 * When the Randomness folder itself is renamed/relocated (both old and
 * new non-empty), moving the whole folder in one go is the natural
 * operation — it carries Generators, Decks, Portraits, the guide and
 * the reference note together, plus anything the user added. Null when
 * that doesn't apply (legacy → new layout, or no change).
 */
export function wholeFolderMove(
    before: FolderSettings,
    after: FolderSettings
): Relocation | null {
    const from = randomnessFolder(before);
    const to = randomnessFolder(after);
    if (from === "" || to === "" || from === to) return null;
    if (to.startsWith(from + "/")) return null;
    return { label: "Randomness folder", from, to };
}

/** Rewrite `path` if it sat inside a moved folder. */
export function rebasePath(path: string, moves: Relocation[]): string {
    const p = cleanFolder(path);
    for (const m of moves) {
        if (p === m.from) return m.to;
        if (p.startsWith(m.from + "/")) return m.to + p.slice(m.from.length);
    }
    return path;
}
