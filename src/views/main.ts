/**
 * Plugin entry point.
 *
 * Responsibilities:
 *   - Load settings from data.json (or defaults if first launch).
 *   - Register the `randomness` codeblock processor.
 *   - Register the inline `rdm:` post-processor.
 *   - Register the settings tab.
 *   - Register the "Lock all in note" / "Reroll all in note" commands.
 *   - Own the PreviewRegistry shared across inline processors.
 */

import { generatorsFolder } from "../paths";
import { Plugin, Notice, TFile } from "obsidian";
import { installEditorSafeGuard } from "./editorSafeControls";
import { inlineRollLivePreview } from "./livePreviewExtension";
import {
    RandomnessSettings,
    DEFAULT_SETTINGS,
    RandomnessSettingsTab,
    diceCompatEnabled,
} from "./settings";
import { installDiceRollerShim } from "./diceRollerShim";
import { buildCodeblockProcessor } from "./codeblockProcessor";
import {
    buildInlineProcessor,
    evaluateInlineExpression,
} from "./inlineProcessor";
import {
    PreviewRegistry,
    transformAllInlineCalls,
    callKey,
    evalSourceOf,
    INLINE_PREFIX,
    InlineCall,
} from "./lockingService";
import { registerIptView } from "./iptView";
import { registerBrowserView } from "./browserView";
import { HOVER_LINK_SOURCE } from "./obsidianLinks";
import { openReferenceView } from "./referenceView";
import { isGeneratorPath } from "../generatorFormat";
import {
    ensureFolder,
    FRESH_INSTALL_FOLDER,
    looksLikeFreshInstall,
} from "../folderMoves";
import { TableAutocomplete } from "./tableAutocomplete";
import { createApi, RandomnessAPI } from "../api";
import { VaultIndex } from "../resolver/vaultIndex";
import { PortraitService } from "../portrait/service";
import { buildPortraitProcessor } from "../portrait/codeblock";
import { buildPortraitInlineProcessor } from "../portrait/inline";
import { DeckService } from "../decks/deckService";
import { facingLabel } from "../decks/deckModel";
import { buildDeckInlineProcessor } from "./deckInlineProcessor";
import { FuzzySuggestModal } from "obsidian";

export default class RandomnessPlugin extends Plugin {
    settings: RandomnessSettings = DEFAULT_SETTINGS;
    /**
     * Shared preview registry. Lives for the plugin's lifetime;
     * cleared per-note when a note's source changes underneath us.
     */
    previewRegistry: PreviewRegistry = new PreviewRegistry();
    /**
     * Table-name autocomplete for inline `rdm:[@`/`[#`/`[!` calls.
     * Exposed on the plugin so settings changes can invalidate its
     * cache without having to chase the suggester reference.
     */
    tableAutocomplete: TableAutocomplete | null = null;
    /**
     * Public JS API for other plugins, Templater scripts, and
     * DataviewJS. Reachable from outside via:
     *   app.plugins.plugins["randomness"].api
     * Built once in onload. See src/api/index.ts for the surface.
     */
    api!: RandomnessAPI;
    /**
     * Vault index: maps bare filenames and table names to paths, so
     * generators can be referenced without full paths. Built on load,
     * kept fresh via vault events, rebuildable via command. See
     * src/resolver/vaultIndex.ts. Exposed for the API + autocomplete.
     */
    vaultIndex!: VaultIndex;
    /**
     * Portrait pack service: pack discovery, manifest + layer loading
     * for the ```portrait codeblock. The feature self-gates on a pack
     * being installed (see src/portrait/service.ts).
     */
    portraits!: PortraitService;
    /**
     * Persistent decks (persistent-decks design): folder decks under
     * `<Generator Root>/Decks/`, plus state for `Deck: persistent`
     * tables. Draw/shuffle/peek all route through here.
     */
    decks!: DeckService;

    async onload(): Promise<void> {
        await this.loadSettings();

        // Deck service — must exist before any processor that can
        // reference decks renders.
        this.decks = new DeckService(this);
        // Live Preview: stop a click on anything we render into a note
        // from moving the editor's caret into it and unrendering it.
        // Belt to the per-element braces in makeEditorSafe — this layer
        // is the one that survives Obsidian cloning our DOM.
        installEditorSafeGuard(this);

        this.registerMarkdownPostProcessor(buildDeckInlineProcessor(this));
        // Keep the deck cache honest when deck folders change on disk.
        this.registerEvent(
            this.app.vault.on("create", (f) => this.decks.invalidatePath(f.path))
        );
        this.registerEvent(
            this.app.vault.on("delete", (f) => this.decks.invalidatePath(f.path))
        );
        this.registerEvent(
            this.app.vault.on("rename", (f, oldPath) => {
                this.decks.invalidatePath(f.path);
                this.decks.invalidatePath(oldPath);
            })
        );
        this.registerEvent(
            this.app.vault.on("modify", (f) => this.decks.invalidatePath(f.path))
        );

        // Register the codeblock processor for ```randomness blocks.
        this.registerMarkdownCodeBlockProcessor(
            "randomness",
            buildCodeblockProcessor(this)
        );

        // Portrait compositor. Registered unconditionally; the
        // processor itself renders a settings pointer when no pack is
        // installed (gate at render time, so installing a pack doesn't
        // require a plugin reload).
        this.portraits = new PortraitService(this);
        this.registerMarkdownCodeBlockProcessor(
            "portrait",
            buildPortraitProcessor(this)
        );
        this.registerMarkdownPostProcessor(
            buildPortraitInlineProcessor(this)
        );

        // Register the inline rdm: post-processor.
        this.registerMarkdownPostProcessor(buildInlineProcessor(this));
        // ...and the other half of the same job, for Live Preview.
        // Obsidian never hands inline code spans to a post-processor,
        // so without this an inline roll is raw text in the editor —
        // which it had been for the plugin's entire history.
        this.registerEditorExtension(inlineRollLivePreview(this));

        // Register the custom view for .ipt files.
        registerIptView(this);

        // Register the right-sidebar generator browser pane.
        registerBrowserView(this);
        // Page preview: links in our own views (sidebar, .ipt reader)
        // raise `hover-link` themselves (see obsidianLinks.ts).
        // Registering the source gives the user a "Randomness" toggle
        // under Settings → Page preview, like any other view.
        this.registerHoverLinkSource(HOVER_LINK_SOURCE, {
            display: "Randomness",
            defaultMod: true,
        });

        // Register the inline rdm:[@/#/! table-name autocomplete.
        // Fires when the user is mid-keystroke inside a `rdm:`
        // inline code span and offers an Obsidian-native picker
        // of tables visible from the current note's scope.
        this.tableAutocomplete = new TableAutocomplete(this.app, this);
        this.registerEditorSuggest(this.tableAutocomplete);

        // Build the vault index (bare-filename + table-name → path).
        // Reads files lazily via the vault adapter; scoped to the
        // generator root if one is set, else the whole vault. Kept
        // fresh by invalidating on vault structure changes below.
        this.vaultIndex = new VaultIndex(
            {
                getFiles: () =>
                    this.app.vault
                        .getFiles()
                        .map((f) => ({ path: f.path })),
                read: (path: string) => {
                    const af =
                        this.app.vault.getAbstractFileByPath(path);
                    if (af instanceof TFile) {
                        return this.app.vault.cachedRead(af);
                    }
                    return Promise.reject(
                        new Error(`not a file: ${path}`)
                    );
                },
            },
            () => generatorsFolder(this.settings) || ""
        );
        // Invalidate on any structural change to an .ipt file. The
        // rescan is deferred to the next lookup (cheap invalidate now,
        // rebuild lazily). modify fires on content edits — relevant
        // because a file's *table names* can change, affecting the
        // table-name map.
        const maybeInvalidate = (path: string): void => {
            if (isGeneratorPath(path)) {
                this.vaultIndex.invalidate();
            }
        };
        this.registerEvent(
            this.app.vault.on("create", (f) => maybeInvalidate(f.path))
        );
        this.registerEvent(
            this.app.vault.on("delete", (f) => maybeInvalidate(f.path))
        );
        this.registerEvent(
            this.app.vault.on("rename", (f, oldPath) => {
                maybeInvalidate(f.path);
                maybeInvalidate(oldPath);
            })
        );
        this.registerEvent(
            this.app.vault.on("modify", (f) => maybeInvalidate(f.path))
        );

        // Build the public API. Attached as `plugin.api`; reachable
        // from other plugins, Templater scripts, and DataviewJS via
        // app.plugins.plugins["randomness"].api. See src/api/index.ts.
        this.api = createApi(this);

        // Dice Roller API shim: lets plugins that integrate through
        // window.DiceRoller (Fantasy Statblocks & co.) keep their
        // dice once the standalone plugin is retired. No-op while
        // that plugin is enabled. See src/views/diceRollerShim.ts.
        installDiceRollerShim(this);

        this.addSettingTab(new RandomnessSettingsTab(this.app, this));

        // ─── Commands ───
        this.addCommand({
            id: "lock-all-in-note",
            name: "Lock all unfilled rdm: in current note",
            callback: () => this.lockAllInActiveNote(),
        });

        this.addCommand({
            id: "reroll-all-in-note",
            name: "Reroll all rdm: in current note",
            callback: () => this.rerollAllInActiveNote(),
        });

        this.addCommand({
            id: "open-reference",
            name: "Open reference",
            callback: () => void openReferenceView(this),
        });

        // A .rdm file is just a text file, but Obsidian's own "new
        // file" UI can't create one — and manual renames trip over
        // Windows' hidden extensions. One command sidesteps all of it.
        this.addCommand({
            id: "create-generator-file",
            name: "Create new generator file",
            callback: () => void this.createGeneratorFile(),
        });

        this.addCommand({
            id: "draw-from-deck",
            name: "Draw a card from a deck",
            callback: () => {
                void (async () => {
                    const decks = await this.decks.listDecks();
                    if (decks.length === 0) {
                        new Notice(
                            `Randomness: no decks found under "${this.decks.decksFolderPath()}/".`
                        );
                        return;
                    }
                    new DeckPickerModal(this, decks.map((d) => d.name), async (name) => {
                        const r = await this.decks.draw(name);
                        if (r === null) {
                            new Notice(`"${name}" is empty — shuffle to reset.`);
                            return;
                        }
                        new Notice(
                            `${name}: ${r.card.name}` + facingLabel(r.facing)
                        );
                    }).open();
                })();
            },
        });

        this.addCommand({
            id: "shuffle-deck",
            name: "Shuffle (reset) a deck",
            callback: () => {
                void (async () => {
                    const decks = await this.decks.listDecks();
                    if (decks.length === 0) {
                        new Notice(
                            `Randomness: no decks found under "${this.decks.decksFolderPath()}/".`
                        );
                        return;
                    }
                    new DeckPickerModal(this, decks.map((d) => d.name), async (name) => {
                        await this.decks.shuffle(name);
                        new Notice(`Shuffled "${name}".`);
                    }).open();
                })();
            },
        });

        this.addCommand({
            id: "rebuild-generator-index",
            name: "Rebuild generator index",
            callback: () => {
                void (async () => {
                    this.vaultIndex.invalidate();
                    await this.vaultIndex.prewarm();
                    new Notice("Randomness: generator index rebuilt.");
                })();
            },
        });
    }

    onunload(): void {
        this.previewRegistry.clear();
        // Flush any debounced deck-state saves so draws made moments
        // before quitting aren't lost.
        void this.decks.flush();
    }

    async loadSettings(): Promise<void> {
        const stored = (await this.loadData()) as Partial<RandomnessSettings> | null;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, stored ?? {});
        // Fresh install (no data.json yet): adopt the Randomness-folder
        // layout. Existing installs keep randomnessFolder "" and with
        // it every pre-1.29 location — see src/paths.ts.
        if (stored === null || stored === undefined) {
            if (await looksLikeFreshInstall(this.app)) {
                this.settings.randomnessFolder = FRESH_INSTALL_FOLDER;
            }
            // Persist the decision either way, so this check runs once
            // and a later change to DEFAULT_SETTINGS can never flip an
            // install's layout under it.
            await this.saveSettings();
        }
        // Dice Roller compat is a LIVE decision (diceCompatEnabled),
        // never baked into saved data — 1.3.0 draft builds baked the
        // computed default under the old `diceRollerCompat` key, and
        // that snapshot then stuck forever. Drop the legacy key;
        // absence of diceRollerCompatChoice means automatic.
        delete (this.settings as unknown as Record<string, unknown>)[
            "diceRollerCompat"
        ];
    }

    async saveSettings(): Promise<void> {
        await this.saveData(this.settings);
    }

    // ────────────────────────────────────────────────────────────────
    // Command handlers
    // ────────────────────────────────────────────────────────────────

    /**
     * Lock every unfilled rdm: call in the active note. For each
     * call, use a cached preview if available; otherwise evaluate the
     * expression on the fly. The whole pass is then a single atomic
     * vault.modify write.
     *
     * Edge cases:
     *   - If evaluation throws (e.g. resolver error), that one call is
     *     skipped — the rest still get locked. The notice mentions how
     *     many failed.
     *   - Identical-expression occurrences all evaluate to the same
     *     value because the underlying call shape is identical. If
     *     that's not what the user wants — they wanted independent
     *     rolls — they should scroll the note first to populate
     *     distinct previews, then this command commits whatever's
     *     visible. Documented trade-off.
     */
    private async lockAllInActiveNote(): Promise<void> {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
            new Notice("Randomness: no active note");
            return;
        }
        if (!(file instanceof TFile)) return;

        const source = await this.app.vault.read(file);
        const notePath = file.path;

        // Step 1: collect every unfilled call IN SOURCE ORDER with
        // its per-expression occurrence index — the same indexing the
        // renderer uses for previews. Each occurrence gets its own
        // value: identical expressions roll independently, exactly
        // like they render (Dice Roller parity — inn-name sheets put
        // the same roll in every row and expect different names).
        const compatGateOk = (call: InlineCall): boolean =>
            (call.prefix ?? INLINE_PREFIX) === INLINE_PREFIX ||
            diceCompatEnabled(this);
        const occKey = (key: string, occurrence: number): string =>
            `${occurrence}\u0001${key}`;
        const pending: Array<{
            call: InlineCall;
            key: string;
            occurrence: number;
        }> = [];
        {
            const counter = new Map<string, number>();
            transformAllInlineCalls(source, (call) => {
                // Dice Roller compat spans only participate when the
                // setting is on — otherwise they belong to the other
                // plugin and we must not lock them.
                if (!compatGateOk(call)) return null;
                const key = callKey(call);
                const occurrence = counter.get(key) ?? 0;
                counter.set(key, occurrence + 1);
                if (call.locked === undefined) {
                    pending.push({ call, key, occurrence });
                }
                return null; // walk only; don't mutate
            });
        }

        // Step 2: a value per occurrence. Cached previews win —
        // they're what the user saw on screen, so they're what should
        // be committed (the lock-what-you-see invariant).
        const results = new Map<string, string>();
        const failed: string[] = [];
        for (const { call, key, occurrence } of pending) {
            const cached = this.previewRegistry.get({
                sourcePath: notePath,
                expr: key,
                occurrence,
            });
            if (cached !== undefined) {
                results.set(occKey(key, occurrence), cached);
                continue;
            }
            try {
                const value = await evaluateInlineExpression(
                    evalSourceOf(call, this.settings.diceFormulas),
                    notePath,
                    this
                );
                results.set(occKey(key, occurrence), value);
            } catch {
                failed.push(key);
            }
        }

        // Step 3: apply the locks in a single source transform,
        // re-walking occurrences with the same counter.
        let locked = 0;
        const applyCounter = new Map<string, number>();
        const newSource = transformAllInlineCalls(source, (call) => {
            if (!compatGateOk(call)) return null;
            const key = callKey(call);
            const occurrence = applyCounter.get(key) ?? 0;
            applyCounter.set(key, occurrence + 1);
            if (call.locked !== undefined) return null;
            const value = results.get(occKey(key, occurrence));
            if (value === undefined) return null;
            locked++;
            return { ...call, locked: value };
        });
        if (newSource !== source) {
            await this.app.vault.modify(file, newSource);
        }
        new Notice(
            `Randomness: locked ${locked} call${locked === 1 ? "" : "s"}` +
                (failed.length > 0
                    ? ` (${failed.length} failed to evaluate)`
                    : "")
        );
    }

    /**
     * Create a starter .rdm file (in the Generators folder — see
     * src/paths.ts — or the vault root on a legacy install) with a unique name, and open it.
     */
    private async createGeneratorFile(): Promise<void> {
        const { vault, workspace } = this.app;
        const root = generatorsFolder(this.settings);
        // Nested on fresh installs (Randomness/Generators) — make
        // every missing level. Best effort; vault.create below will
        // surface any real error.
        await ensureFolder(this.app, root);
        const dir = root === "" ? "" : root + "/";
        let path = `${dir}New Generator.rdm`;
        for (let n = 2; vault.getAbstractFileByPath(path) !== null; n++) {
            path = `${dir}New Generator ${n}.rdm`;
        }
        const starter = [
            "// This is a Randomness generator file — plain text.",
            "// Lines starting with // are comments.",
            "// The FIRST table is what rolls when the file is rolled.",
            "",
            "Table: Main",
            "Replace these lines with your own results.",
            "Each line is one possible outcome.",
            "This one rolls dice: you find {2d6} coins.",
            "This one calls another table: the [@Mood] innkeeper waves.",
            "",
            "Table: Mood",
            "cheerful",
            "grumpy",
            "half-asleep",
            "",
            "// Roll it from any note with `rdm:[@Main]`",
            "",
        ].join("\n");
        try {
            const file = await vault.create(path, starter);
            await workspace.getLeaf(true).openFile(file);
            new Notice(`Randomness: created ${path}`);
        } catch (e) {
            new Notice(
                "Randomness: couldn't create the generator file — " +
                    (e instanceof Error ? e.message : String(e))
            );
        }
    }

    // (Deck picker modal lives at the bottom of this file.)

    private async rerollAllInActiveNote(): Promise<void> {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
            new Notice("Randomness: no active note");
            return;
        }
        if (!(file instanceof TFile)) return;

        this.previewRegistry.clearNote(file.path);

        const source = await this.app.vault.read(file);
        let unlocked = 0;
        const newSource = transformAllInlineCalls(source, (call) => {
            // Same compat gate as lock-all: leave `dice:` spans alone
            // unless the compatibility setting is on.
            if (
                (call.prefix ?? INLINE_PREFIX) !== INLINE_PREFIX &&
                !diceCompatEnabled(this)
            ) {
                return null;
            }
            if (call.locked === undefined) return null;
            unlocked++;
            return { expr: call.expr, prefix: call.prefix };
        });
        if (newSource !== source) {
            await this.app.vault.modify(file, newSource);
        }
        new Notice(
            `Randomness: rerolled — unlocked ${unlocked} call${unlocked === 1 ? "" : "s"}`
        );
    }
}

/**
 * Fuzzy picker over deck names for the deck commands. Kept here (not
 * in deckService) because it's pure UI and the service stays
 * modal-free for tests.
 */
class DeckPickerModal extends FuzzySuggestModal<string> {
    constructor(
        plugin: RandomnessPlugin,
        private names: string[],
        private onPick: (name: string) => Promise<void> | void
    ) {
        super(plugin.app);
        this.setPlaceholder("Pick a deck…");
    }
    getItems(): string[] {
        return this.names;
    }
    getItemText(item: string): string {
        return item;
    }
    onChooseItem(item: string): void {
        void this.onPick(item);
    }
}
