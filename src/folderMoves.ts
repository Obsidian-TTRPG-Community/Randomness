/**
 * The vault-touching half of the Randomness-folder feature (the pure
 * path rules are in ./paths.ts):
 *
 *   - fresh-install detection, so only brand-new installs adopt the
 *     Randomness-folder layout by default;
 *   - creating nested folders on first use;
 *   - moving plugin-owned content when the folder settings change,
 *     always via `fileManager.renameFile` so Obsidian rewrites links
 *     (`![[card.png]]`, `[[Start Here]]`, …) to the moved files.
 *
 * Nothing here moves anything on its own initiative except
 * `adoptLegacy`, which relocates the plugin's OWN generated notes
 * (guide, reference) the next time the user asks for them — those are
 * overwritten on every refresh anyway, and leaving the old copy behind
 * would strand a note that's never refreshed again.
 */
import { TFolder } from "obsidian";
import type { App, TAbstractFile } from "obsidian";
import {
    cleanFolder,
    FolderSettings,
    GUIDE_SUBFOLDER,
    REFERENCE_FILENAME,
    DECKS_SUBFOLDER,
    Relocation,
    relocationsBetween,
    wholeFolderMove,
} from "./paths";
import { isGeneratorPath } from "./generatorFormat";

/** Randomness folder a brand-new install starts with. */
export const FRESH_INSTALL_FOLDER = "Randomness";

/** Where the pre-1.29 layout put the plugin's generated notes. */
export const LEGACY_GUIDE_FOLDER = GUIDE_SUBFOLDER;
export const LEGACY_REFERENCE_PATH = REFERENCE_FILENAME;

async function exists(app: App, path: string): Promise<boolean> {
    if (path === "") return true;
    if (app.vault.getAbstractFileByPath(path) !== null) return true;
    try {
        return await app.vault.adapter.exists(path);
    } catch {
        return false;
    }
}

/**
 * No data.json AND nothing in the vault that an earlier Randomness
 * (or IPP3) left behind. A user who installed long ago but never
 * triggered a settings save also has no data.json — those vaults show
 * generator files, a Decks folder or the guide/reference, and keep the
 * legacy layout so none of it goes missing from the browser.
 */
export async function looksLikeFreshInstall(app: App): Promise<boolean> {
    try {
        if (app.vault.getFiles().some((f) => isGeneratorPath(f.path))) {
            return false;
        }
        for (const p of [
            DECKS_SUBFOLDER,
            LEGACY_GUIDE_FOLDER,
            LEGACY_REFERENCE_PATH,
        ]) {
            if (await exists(app, p)) return false;
        }
        return true;
    } catch {
        // Can't tell — the conservative answer keeps the old layout.
        return false;
    }
}

/** Create `path` and any missing parents. `""` (vault root) is a no-op. */
export async function ensureFolder(app: App, path: string): Promise<void> {
    const clean = cleanFolder(path);
    if (clean === "") return;
    const parts = clean.split("/");
    let cur = "";
    for (const part of parts) {
        cur = cur === "" ? part : `${cur}/${part}`;
        if (await exists(app, cur)) continue;
        try {
            await app.vault.createFolder(cur);
        } catch {
            // Raced into existence, or a real failure the caller's
            // write will surface with a better message.
        }
    }
}

function parentOf(path: string): string {
    const i = path.lastIndexOf("/");
    return i < 0 ? "" : path.slice(0, i);
}

export type MoveOutcome = "moved" | "missing" | "blocked" | "failed";

/** Move one file/folder, creating the destination's parents first. */
export async function moveItem(app: App, m: Relocation): Promise<MoveOutcome> {
    const src: TAbstractFile | null = app.vault.getAbstractFileByPath(m.from);
    if (src === null) return "missing";
    if (await exists(app, m.to)) return "blocked";
    try {
        await ensureFolder(app, parentOf(m.to));
        await app.fileManager.renameFile(src, m.to);
        return "moved";
    } catch {
        return "failed";
    }
}

/** A relocation worth offering: source exists; destination free (or not). */
export interface PendingMove extends Relocation {
    /** Destination already exists — can't move without merging. */
    blocked: boolean;
}

function hasContent(af: TAbstractFile | null): boolean {
    if (af === null) return false;
    if (af instanceof TFolder) return (af.children?.length ?? 0) > 0;
    return true;
}

/**
 * What the user could move after changing folder settings from
 * `before` to `after`. Renaming the Randomness folder itself is offered
 * as ONE move when the new location is free; otherwise item by item.
 * Empty folders aren't offered (nothing to lose by leaving them).
 */
export async function pendingMoves(
    app: App,
    before: FolderSettings,
    after: FolderSettings
): Promise<PendingMove[]> {
    const whole = wholeFolderMove(before, after);
    if (
        whole !== null &&
        hasContent(app.vault.getAbstractFileByPath(whole.from)) &&
        !(await exists(app, whole.to))
    ) {
        // Anything that lives OUTSIDE the old Randomness folder but still
        // changes location (a portrait pack installed before the folder
        // existed) is offered alongside.
        const extra: PendingMove[] = [];
        for (const r of relocationsBetween(before, after)) {
            if (r.from === whole.from || r.from.startsWith(whole.from + "/")) continue;
            if (!hasContent(app.vault.getAbstractFileByPath(r.from))) continue;
            extra.push({ ...r, blocked: await exists(app, r.to) });
        }
        return [{ ...whole, blocked: false }, ...extra];
    }
    const out: PendingMove[] = [];
    for (const r of relocationsBetween(before, after)) {
        if (!hasContent(app.vault.getAbstractFileByPath(r.from))) continue;
        out.push({ ...r, blocked: await exists(app, r.to) });
    }
    return out;
}

/**
 * Guide/reference notes written by the pre-1.29 layout sit at the vault
 * root. Once a Randomness folder is set, move the old copy to its new
 * home (instead of writing a second one beside it) the next time it's
 * needed. Returns true when a move happened.
 */
export async function adoptLegacy(
    app: App,
    legacyPath: string,
    newPath: string
): Promise<boolean> {
    if (legacyPath === newPath) return false;
    if (app.vault.getAbstractFileByPath(legacyPath) === null) return false;
    const outcome = await moveItem(app, {
        label: legacyPath,
        from: legacyPath,
        to: newPath,
    });
    return outcome === "moved";
}
