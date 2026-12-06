/**
 * Plugin settings.
 *
 * Kept small on purpose: the engine and resolver are configurable
 * through their own options objects, and the plugin layer just maps
 * settings into those. Adding a setting means adding a field here, a
 * default, a UI control, and a wiring point in the consumer.
 *
 * The shape is plain data — no methods, no derived state — so it
 * survives loadData / saveData round-trips cleanly.
 */

import {
    App,
    Modal,
    Notice,
    PluginSettingTab,
    Setting,
    TFile,
    normalizePath,
} from "obsidian";
import type RandomnessPlugin from "./main";
import { EXAMPLE_FILES, EXAMPLES_README } from "../examples";
import { GUIDE_FILES } from "./guideContent";
import {
    examplesFolder,
    fantasyHubFolder,
    FolderSettings,
    generatorsFolder,
    guideFolder,
    portraitPackInstallFolder,
    randomnessFolder,
    rebasePath,
    Relocation,
    portraitsFolder,
} from "../paths";
import {
    adoptLegacy,
    ensureFolder,
    LEGACY_GUIDE_FOLDER,
    moveItem,
    pendingMoves,
    PendingMove,
} from "../folderMoves";
import { BROWSER_TABS, BROWSER_TAB_LABELS } from "./browserTabs";
import type { FavouritesSort } from "./pinnedTables";

/**
 * Extract a readable message from a caught value. `catch` clauses
 * give us `unknown`; we want to surface a string in Notices without
 * sprinkling `(e as any).message` everywhere. Falls back to
 * `String(e)` for non-Error throws.
 */
function errorMessage(e: unknown): string {
    if (e instanceof Error) return e.message;
    if (typeof e === "string") return e;
    return String(e);
}

export interface RandomnessSettings {
    /**
     * The Randomness folder: everything the plugin creates lives under
     * it (Generators/, Decks/, Portraits/, Randomness Guide/, the
     * reference note), sub-folders made on first use. See src/paths.ts.
     *
     * `""` = the pre-1.29 layout (vault root / Generator root), which is
     * what every existing install keeps until the user sets one —
     * `Object.assign(DEFAULT_SETTINGS, stored)` fills this missing key
     * with `""`, so the default here MUST stay empty. Fresh installs
     * (no data.json at all) get "Randomness" in loadSettings instead.
     */
    randomnessFolder: string;
    /**
     * Optional override for the Generators folder. When blank, the
     * Generators folder is `<Randomness folder>/Generators` (or, on a
     * legacy install with no Randomness folder, the whole vault).
     * Read it through `generatorsFolder(settings)`, never directly.
     *
     * Original meaning (still true): vault-relative folder where shared generators live. `Use:` paths
     * that don't resolve against the current note's directory fall back
     * to here.
     *
     * Default empty — when empty, only relative-to-caller resolution
     * is attempted. Users with a shared `Generators/` folder will set
     * this once.
     */
    generatorRoot: string;
    /**
     * Default formatting mode for generators that don't specify one.
     * "html" lets bold/italic/underline filters emit HTML tags.
     * "text" makes them use plain-text approximations.
     * Per-file `Formatting:` directives override this.
     */
    defaultFormatting: "html" | "text";
    /**
     * Whether to use a stable seed (derived from codeblock position +
     * source hash) when rendering codeblocks. Off by default — each
     * render is independent. On is useful when you want a codeblock to
     * stay consistent across re-renders of the same note.
     *
     * The "Lock" action (next session) is a stronger guarantee; this
     * setting is for the in-between feel of "this codeblock shouldn't
     * shuffle every time I scroll past it".
     */
    stableCodeblockSeeds: boolean;
    /**
     * Paths (folders and files) the user has expanded in the generator
     * browser pane. Persisted so the tree remembers its shape across
     * Obsidian reloads — start collapsed, expand what you use, the
     * choice survives.
     *
     * Plain array (not Set) so it round-trips cleanly through
     * loadData/saveData JSON. We treat it as a set in memory by
     * checking includes() / filter().
     */
    browserExpandedPaths: string[];
    /**
     * Tables the user has pinned as favourites. Each entry is a
     * stable identifier of the form `{filePath}::{tableName}` —
     * `::` chosen because vault paths can't contain it (`:` is
     * forbidden on Windows paths, but more importantly the double
     * colon is conspicuous enough that nobody would name a table
     * "x::y" by accident).
     *
     * Pinned tables appear in a "Favourites" section at the top of
     * the browser tree above all real folders. Order is insertion
     * order (oldest pinned at top) for stable mental model — users
     * pin things to find them later, and shuffling on every pin
     * would be disorienting.
     *
     * Array (not Set) for clean JSON round-tripping, same pattern
     * as `browserExpandedPaths`.
     */
    pinnedTables: string[];
    /**
     * How the Favourites section orders its rows (issue #15).
     * `pinned` = the persisted pin order above (user-arrangeable
     * with the ▲▼ buttons); `name` = table name A→Z; `file` = file
     * title, then table name. Cycled by the ⇅ button on the section
     * header. Sorting is a view over `pinnedTables` — it never
     * rewrites the stored order, so switching back to `pinned`
     * restores the user's arrangement.
     */
    favouritesSort: FavouritesSort;
    /**
     * Vault-relative folder holding a portrait pack (manifest.json +
     * layer images). Portrait features gate on a valid pack existing
     * here. Default points at the standard pack folder name so an
     * installed pack lights up with zero configuration.
     */
    portraitPackPath: string;
    /**
     * Base URL the "Install portrait pack" button downloads from; it
     * must serve manifest.json at its root (e.g. a raw GitHub folder
     * or unpacked release). Empty hides the install button — packs can
     * always be installed by copying the folder into the vault.
     */
    portraitPackUrl: string;
    /**
     * Dice Roller compatibility (merge Phase 3): when on, inline
     * `dice:` code spans (plus `dice+:`, `dice-:`, `dice-mod:`) are
     * processed by the Randomness engine — full modifier grammar,
     * table rollers via ^block-ids, and lock/re-roll buttons.
     *
     * This key stores the EXPLICIT user choice — written only by
     * the settings toggle. When absent the mode is automatic:
     * compat follows the environment live (on exactly when the
     * standalone Dice Roller plugin is disabled), so turning that
     * plugin off lights `dice:` spans up with zero configuration.
     * See diceCompatEnabled().
     */
    diceRollerCompatChoice?: boolean;
    /**
     * Formula aliases (from Dice Roller): alias → formula. When an
     * inline dice: expression is exactly an alias, the formula is
     * rolled instead. E.g. `sneak` → `4d6dl1`, so `dice: sneak`
     * rolls 4d6-drop-lowest.
     */
    diceFormulas: Record<string, string>;
    /**
     * Graphical dice (merge Phase 6): animate rolls with the CSS-3D
     * dice overlay — in the dice tray, and for inline rolls carrying
     * the `|render` flag. Animation only; results always come from
     * the engine.
     */
    graphicalDice: boolean;
    /**
     * Show the per-die breakdown next to inline roll results —
     * `13 (7, 6)` instead of just `13`. Hovering a roll always shows
     * the breakdown regardless of this setting; compat spans can also
     * opt in per-roll with the `|dice` flag. Locks commit the face
     * list when it's visible.
     */
    showDiceBreakdown: boolean;
    /**
     * Show the formula that produced an inline roll — `2d6+3 → 11`
     * instead of just `11`. Only applies to calls that actually
     * rolled dice, so table rolls are unaffected. Compat spans
     * override per-roll with `|form` / `|noform`; the formula is
     * display only and never committed by a lock.
     */
    showDiceFormula: boolean;
    /**
     * Deck names collapsed to their title row in the Decks tab.
     * Toggled by clicking a deck's title; persists across reloads.
     */
    collapsedDecks: string[];
    /**
     * Sidebar tabs the user has switched off (issue #14) — ids from
     * BROWSER_TABS. Someone who only rolls tables has no use for
     * Portraits or Builder; hiding them keeps the tab bar to what
     * they actually click. Hiding every tab is not honoured: the
     * Generators tab comes back so the view is never empty. A
     * command that opens a hidden tab ("Open dice tray") reveals it
     * for the session without changing this list.
     */
    hiddenBrowserTabs: string[];
    /**
     * Height in pixels of the sidebar's result panel, set by dragging
     * the grip above it. Absent/undefined means the default (a cap at
     * 40% of the pane, growing with content). Double-clicking the
     * grip clears it. Asked for on Discord after 1.25.0.
     */
    browserResultHeight?: number;
}

export const DEFAULT_SETTINGS: RandomnessSettings = {
    randomnessFolder: "",
    generatorRoot: "",
    defaultFormatting: "html",
    stableCodeblockSeeds: false,
    browserExpandedPaths: [],
    pinnedTables: [],
    favouritesSort: "pinned",
    portraitPackPath: "fantasy_ink_parts_pack",
    portraitPackUrl: "",
    diceFormulas: {},
    graphicalDice: true,
    showDiceBreakdown: false,
    showDiceFormula: false,
    collapsedDecks: [],
    hiddenBrowserTabs: [],
};

/**
 * Settings tab UI. The tab is registered by main.ts via
 * `addSettingTab`. When the user opens Settings → Randomness, Obsidian
 * calls `display()` to populate `containerEl`.
 *
 * Each setting writes through to plugin.settings and persists via
 * plugin.saveSettings(). No debouncing — the saveData backend already
 * coalesces writes, and these are settings the user changes rarely.
 */
export class RandomnessSettingsTab extends PluginSettingTab {
    plugin: RandomnessPlugin;

    constructor(app: App, plugin: RandomnessPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;
        // Clear with standard DOM methods so jsdom tests pass; Obsidian
        // augments HTMLElement with .empty(), but we don't need it.
        while (containerEl.firstChild) {
            containerEl.removeChild(containerEl.firstChild);
        }

        // Help & reference section, at the top so it's the first
        // thing users see when they open settings. The reference
        // covers all the table-authoring syntax — without
        // discoverability here, new users have to know about the
        // command palette entry to find it.
        new Setting(containerEl)
            .setName("Beginner's guide")
            .setDesc(
                "Install a small folder of guide notes — one per " +
                    "feature, every example live and rollable. The " +
                    "friendliest way to learn the plugin. Re-running " +
                    "refreshes the notes."
            )
            .addButton((btn) =>
                btn
                    .setButtonText("Install the guide")
                    .setCta()
                    .onClick(() => void this.seedGuide())
            );

        new Setting(containerEl)
            .setName("Help & reference")
            .setDesc(
                "Open the in-app reference covering table syntax, " +
                    "filters, dice, conditionals, wiki-link rendering, " +
                    "and the codeblock/inline scoping rules."
            )
            .addButton((btn) =>
                btn
                    .setButtonText("Open reference")
                    .setCta()
                    .onClick(() => {
                        // Lazy import to avoid pulling the view module
                        // into the settings module's load graph — the
                        // view drags in MarkdownRenderer and the full
                        // reference text constant, which we don't need
                        // until the user actually clicks the button.
                        void import("./referenceView").then(
                            ({ openReferenceView }) =>
                                openReferenceView(this.plugin)
                        );
                    })
            );

        this.renderFolderSettings(containerEl);

        // ─── Starter content ───────────────────────────────────
        //
        // One simple flow, in order: portraits first (a single click
        // — official pack URL is built in; data.json's portraitPackUrl
        // silently overrides it for self-hosted packs), then the
        // Fantasy Hub generators + templates which use them.

        // Everything the plugin installs lives under the Randomness
        // folder (legacy installs: the Generator root) — see
        // src/paths.ts. A pack that's ALREADY installed keeps working
        // wherever its configured path points (e.g. older root-level
        // installs); fresh installs land at portraitPackInstallFolder
        // and the setting records the location.
        const freshPackPath = portraitPackInstallFolder(this.plugin.settings);
        let packPath = freshPackPath;

        const packSetting = new Setting(containerEl)
            .setName("Install Fantasy Portrait Pack")
            .setDesc("Checking…");
        void (async () => {
            if (!this.plugin.portraits) return;
            let installed = false;
            let detail = "";
            try {
                const configured = this.plugin.settings.portraitPackPath;
                if (
                    configured &&
                    (await this.plugin.portraits.available(configured))
                ) {
                    packPath = configured;
                }
                installed = await this.plugin.portraits.available(packPath);
                if (installed) {
                    const raw = await this.plugin.portraits.manifest(packPath);
                    const assets = (raw.assets ?? raw.layers ?? {}) as Record<
                        string,
                        unknown[]
                    >;
                    const total = Object.values(assets).reduce(
                        (a, v) => a + (Array.isArray(v) ? v.length : 0),
                        0
                    );
                    detail = `${Object.keys(assets).length} categories, ${total} parts`;
                }
            } catch {
                installed = false;
            }
            // Installed before the Randomness folder was set (or by hand
            // somewhere else): offer to bring it in. Reinstall does the
            // same move first, so it never leaves a 7 MB duplicate behind.
            const rf = randomnessFolder(this.plugin.settings);
            const misplaced =
                installed &&
                rf !== "" &&
                packPath !== freshPackPath &&
                !packPath.startsWith(rf + "/");
            const bringIn = async (): Promise<void> => {
                const outcome = await moveItem(this.plugin.app, {
                    label: "Portrait pack",
                    from: packPath,
                    to: freshPackPath,
                });
                if (outcome === "moved") {
                    this.plugin.settings.portraitPackPath = freshPackPath;
                    await this.plugin.saveSettings();
                    this.plugin.portraits.invalidate();
                }
                return void outcome;
            };
            packSetting.setDesc(
                installed
                    ? `Installed ✓ (${detail}, in "${packPath}") — portrait ` +
                          "codeblocks, inline portraits, the roller and the " +
                          "builder are active." +
                          (misplaced
                              ? ` It's outside your Randomness folder — Move ` +
                                `puts it in "${freshPackPath}" (Reinstall ` +
                                "does too)."
                              : "")
                    : "Rollable character portraits: seeded faces with names, " +
                          "used by codeblocks, inline spans, the roller pane " +
                          "and templates. One click — downloads the art " +
                          `(~7 MB) into "${packPath}" and switches the ` +
                          "portrait features on."
            );
            if (misplaced) {
                packSetting.addButton((btn) =>
                    btn.setButtonText("Move").onClick(async () => {
                        btn.setDisabled(true);
                        await bringIn();
                        const ok =
                            this.plugin.settings.portraitPackPath === freshPackPath;
                        new Notice(
                            ok
                                ? `Portrait pack moved to "${freshPackPath}".`
                                : `Couldn't move the pack — "${freshPackPath}" ` +
                                      "may already exist.",
                            8000
                        );
                        this.display();
                    })
                );
            }
            packSetting.addButton((btn) =>
                btn
                    .setButtonText(installed ? "Reinstall" : "Install")
                    .setCta()
                    .onClick(async () => {
                        btn.setDisabled(true);
                        btn.setButtonText("Installing…");
                        try {
                            const { installPackFromUrl, OFFICIAL_PACK_URL } =
                                await import("../portrait/service");
                            const url =
                                this.plugin.settings.portraitPackUrl ||
                                OFFICIAL_PACK_URL;
                            if (misplaced) {
                                // Move what's there first (links follow),
                                // then refresh it in its new home.
                                await bringIn();
                                packPath = freshPackPath;
                                await ensureFolder(this.plugin.app, packPath);
                            }
                            const n = await installPackFromUrl(
                                this.plugin,
                                url,
                                packPath
                            );
                            // Record where the pack actually lives so
                            // detection/loading follow it from now on.
                            this.plugin.settings.portraitPackPath = packPath;
                            await this.plugin.saveSettings();
                            new Notice(
                                `Portrait pack installed: ${n} files. ` +
                                    "Portraits are now active.",
                                8000
                            );
                            this.display();
                        } catch (e: unknown) {
                            new Notice(
                                "Pack install failed: " + errorMessage(e),
                                8000
                            );
                            btn.setDisabled(false);
                            btn.setButtonText(installed ? "Reinstall" : "Install");
                        }
                    })
            );
        })();

        const FANTASY_HUB_URL =
            "https://raw.githubusercontent.com/Obsidian-TTRPG-Community/" +
            "Randomness/main/community-generators/fantasy-hub";

        const hubSetting = new Setting(containerEl)
            .setName("Install Fantasy Hub content")
            .setDesc("Checking…");
        hubSetting
            .addExtraButton((b) =>
                b
                    .setIcon("scroll")
                    .setTooltip(
                        "Get Templater (required for the templates)"
                    )
                    .onClick(() => {
                        window.open(
                            "obsidian://show-plugin?id=templater-obsidian"
                        );
                    })
            )
            .addExtraButton((b) =>
                b
                    .setIcon("castle")
                    .setTooltip("Get Town Forge (community plugins)")
                    .onClick(() => {
                        window.open("obsidian://show-plugin?id=town-forge");
                    })
            )
            ;
        void (async () => {
            if (!this.plugin.portraits) return;
            const packReady = await this.plugin.portraits
                .available()
                .catch(() => false);

            // Templates belong in the user's Templater folder when one
            // is configured; generators go under the generator root.
            // Detection reads the live plugin OR its data.json — the
            // live path silently fails when Templater is disabled at
            // install time (seen in clean-vault testing).
            const { readPluginSetting } = await import("../contentInstaller");
            const templaterFolder = (await readPluginSetting(
                this.plugin,
                "templater-obsidian",
                "templates_folder"
            )) as string | undefined;
            const generatorsDest = fantasyHubFolder(this.plugin.settings);
            const templatesDest = templaterFolder
                ? `${templaterFolder}/Fantasy Hub`
                : `${generatorsDest}/templates`;

            hubSetting.setDesc(
                (packReady
                    ? ""
                    : "Install the Fantasy Portrait Pack above first. ") +
                    "A town's worth of generators (five stocked shop types, " +
                    "tavern, inn, temple, castle, guild and more) plus " +
                    "one-click Templater templates that build whole " +
                    `location notes with portrait NPCs. Generators install ` +
                    `to "${generatorsDest}", templates to "${templatesDest}". ` +
                    "Templates require the Templater plugin. Stamping " +
                    "whole towns wants Town Forge — its settings carry the " +
                    "same template set plus links to the rest of the " +
                    "ecosystem (Heraldry Weaver, ITS theme)."
            );
            hubSetting.addButton((btn) =>
                btn
                    .setButtonText("Install")
                    .setCta()
                    .setDisabled(!packReady)
                    .onClick(async () => {
                        btn.setDisabled(true);
                        btn.setButtonText("Installing…");
                        try {
                            const { installContentBundle } = await import(
                                "../contentInstaller"
                            );
                            const n = await installContentBundle(
                                this.plugin,
                                FANTASY_HUB_URL,
                                { generatorsDest, templatesDest }
                            );
                            const { finishFantasyHubSetup } = await import(
                                "../contentInstaller"
                            );
                            await finishFantasyHubSetup(this.plugin, {
                                generatorsDest,
                                templatesDest,
                            });
                            new Notice(
                                `Fantasy Hub installed: ${n} files. ` +
                                    "The Start Here note has the rest.",
                                10000
                            );
                            this.display();
                        } catch (e: unknown) {
                            new Notice(
                                "Fantasy Hub install failed: " +
                                    errorMessage(e),
                                8000
                            );
                            btn.setDisabled(false);
                            btn.setButtonText("Install");
                        }
                    })
            );
        })();


        // ─── Example decks (persistent-decks design) ───────────
        //
        // Downloaded on demand — NOT shipped in the plugin — so the
        // base install stays small. Both bundles are public domain:
        // the Rider–Waite–Smith tarot (1909; Waite's divinatory
        // meanings from The Pictorial Key to the Tarot, 1911) and a
        // plain 54-card playing deck. Consent model matches the
        // other installers: network only on click.
        const DECK_BUNDLE_BASE =
            "https://raw.githubusercontent.com/Obsidian-TTRPG-Community/" +
            "Randomness/main/content/decks";
        // One compact row for all example decks: name buttons side by
        // side instead of a settings entry per deck.
        const deckRow = new Setting(containerEl)
            .setName("Example decks")
            .setDesc(
                "Playing cards — 52 cards plus two jokers. " +
                    "Tarot — all 78 Rider–Waite–Smith cards with Waite's " +
                    "public-domain meanings, reversals preset to 50%. " +
                    "Weather — one card per day; upright passes by " +
                    "nightfall, reversed settles in. Each downloads from " +
                    `GitHub into "${
                        // Optional-chained for partial plugin
                        // fixtures in tests.
                        this.plugin.decks?.decksFolderPath() ?? "Decks"
                    }/" only when clicked — nothing is fetched otherwise.`
            );
        const deckBundle = (label: string, url: string): void => {
            deckRow.addButton((btn) =>
                btn.setButtonText(label).onClick(async () => {
                    btn.setDisabled(true);
                    btn.setButtonText("Downloading…");
                    try {
                        const { installDeckBundle } = await import(
                            "../contentInstaller"
                        );
                        const r = await installDeckBundle(this.plugin, url);
                        new Notice(
                            `Deck installed: ${r.deckFolder} (${r.written} files). ` +
                                `Draw it from the Decks tab or with \`deck:\` in a note.`,
                            8000
                        );
                    } catch (e: unknown) {
                        new Notice(
                            "Deck download failed: " + errorMessage(e),
                            8000
                        );
                    }
                    btn.setDisabled(false);
                    btn.setButtonText(label);
                })
            );
        };
        deckBundle("Playing cards", `${DECK_BUNDLE_BASE}/playing-cards`);
        deckBundle("Tarot", `${DECK_BUNDLE_BASE}/tarot-rws`);
        deckBundle("Weather", `${DECK_BUNDLE_BASE}/weather`);

        // ─── Community generators ──────────────────────────────
        //
        // Two paths into the same GitHub folder:
        //   - Browse takes the user to the live community-
        //     generators/ tree on GitHub, where each contribution
        //     sits in its own folder with a README and the .ipt
        //     files. Users download the files they want and drop
        //     them into their vault.
        //   - Submit opens a pre-filled GitHub issue with a
        //     template asking for the generator file content,
        //     attribution, and a short description. A maintainer
        //     reviews the issue and adds the contribution to the
        //     repo. Issues are easier than PRs for casual
        //     contributors who don't know git.
        //
        // We deliberately don't try to download or install
        // contributions inside the plugin — that introduces a
        // trust boundary (writing arbitrary files to user vaults)
        // and a maintenance burden (categorisation, search,
        // updates, conflict resolution) that aren't justified
        // until the community-generators/ folder has substantial
        // content. If/when it does, build the in-plugin browser
        // then; for now, GitHub's own tree view is fine.

        const COMMUNITY_BROWSE_URL =
            "https://github.com/Obsidian-TTRPG-Community/Randomness/" +
            "tree/main/community-generators";


        new Setting(containerEl)
            .setName("Browse community generators")
            .setDesc(
                "Open the community-generators folder on GitHub. " +
                    "Each contribution sits in its own subfolder with a " +
                    "README, sample output, and the .ipt files you'd drop " +
                    "into your vault."
            )
            .addButton((btn) =>
                btn
                    .setButtonText("Open on GitHub")
                    .setCta()
                    .onClick(() => {
                        window.open(COMMUNITY_BROWSE_URL, "_blank");
                    })
            );

        // Pre-filled issue URL. The body is a checklist + paste-zone
        // template; GitHub fills the textarea with it on open. We
        // hard-wrap roughly at 70 cols inside the body so the
        // rendered issue isn't a single long line on narrow
        // screens.
        const SUBMIT_BODY = [
            "## What is this generator?",
            "",
            "<!-- One or two sentences: what it's for, what system " +
                "(if any), what it produces. -->",
            "",
            "## File(s)",
            "",
            "<!-- Paste the contents of your .rdm (or .ipt) file(s) below," +
                " each in its own code block. If you have several" +
                " files that work together, paste them all and " +
                "explain how they relate. -->",
            "",
            "````",
            "Paste your .rdm content here",
            "````",
            "",
            "## Attribution",
            "",
            "- Author / handle: ",
            "- License: ",
            "  <!-- e.g. CC0, CC-BY, MIT — pick something that " +
                "allows others to use and adapt it. If your content " +
                "draws on someone else's IP, name the source and " +
                "their license. -->",
            "- Sources / credits: ",
            "  <!-- If you built on top of another generator or " +
                "drew tables from a published source, credit them " +
                "here. -->",
            "",
            "## Anything maintainers should know",
            "",
            "<!-- Special syntax used, dependencies on other files," +
                " known limitations, version of Randomness you " +
                "developed against, etc. -->",
            "",
            "---",
            "",
            "<!-- By submitting, you confirm you have the right to " +
                "share this content under the license you named. -->",
        ].join("\n");

        const submitUrl = (() => {
            const base =
                "https://github.com/Obsidian-TTRPG-Community/" +
                "Randomness/issues/new";
            const params = new URLSearchParams({
                labels: "community-generator",
                title: "[Community generator] ",
                body: SUBMIT_BODY,
            });
            return `${base}?${params.toString()}`;
        })();

        new Setting(containerEl)
            .setName("Share your own generators")
            .setDesc(
                "Opens a pre-filled GitHub issue. Paste your .ipt " +
                    "content, add attribution, and submit — a maintainer " +
                    "reviews and adds it to the community folder. " +
                    "Requires a free GitHub account. If you'd rather open " +
                    "a pull request directly, see the contributing notes " +
                    "linked from the browse page above."
            )
            .addButton((btn) =>
                btn
                    .setButtonText("Open submission form")
                    .onClick(() => {
                        window.open(submitUrl, "_blank");
                    })
            );

        // ─── Sidebar tabs ───────────────────────────────────────

        new Setting(containerEl)
            .setName("Sidebar tabs")
            .setDesc(
                "Choose which tabs the Randomness sidebar shows. Switch " +
                    "off what you don't use — open sidebars update " +
                    "straight away. At least one tab always stays; " +
                    "commands that open a hidden tab still work and " +
                    "reveal it until the sidebar is closed."
            );
        for (const id of BROWSER_TABS) {
            new Setting(containerEl)
                .setName(`Show ${BROWSER_TAB_LABELS[id]} tab`)
                .setClass("randomness-setting-indent")
                .addToggle((toggle) =>
                    toggle
                        .setValue(
                            !(this.plugin.settings.hiddenBrowserTabs ?? []).includes(
                                id
                            )
                        )
                        .onChange(async (shown) => {
                            const hidden = new Set(
                                this.plugin.settings.hiddenBrowserTabs ?? []
                            );
                            if (shown) hidden.delete(id);
                            else hidden.add(id);
                            this.plugin.settings.hiddenBrowserTabs =
                                BROWSER_TABS.filter((t) => hidden.has(t));
                            await this.plugin.saveSettings();
                            this.refreshBrowserTabs();
                        })
                );
        }

        // ─── Behaviour ──────────────────────────────────────────

        new Setting(containerEl)
            .setName("Default formatting")
            .setDesc(
                "How bold/italic/underline filters render when a generator " +
                    "doesn't specify a Formatting: directive."
            )
            .addDropdown((dd) =>
                dd
                    .addOption("html", "HTML (rich)")
                    .addOption("text", "Plain text")
                    .setValue(this.plugin.settings.defaultFormatting)
                    .onChange(async (value) => {
                        this.plugin.settings.defaultFormatting =
                            value === "text" ? "text" : "html";
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("Stable codeblock seeds")
            .setDesc(
                "When on, codeblocks render the same result across reloads " +
                    "until you reroll. When off, every render is independent. " +
                    "The Lock action (when available) is the stronger choice " +
                    "for preserving a specific result."
            )
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.settings.stableCodeblockSeeds)
                    .onChange(async (value) => {
                        this.plugin.settings.stableCodeblockSeeds = value;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("Dice Roller compatibility")
            .setDesc(
                "Process inline dice: code spans (plus dice+:, dice-:, " +
                    "dice-mod:) with the Randomness engine — Dice Roller " +
                    "syntax, full modifier grammar, table rolls via " +
                    "^block-ids, and lock/re-roll buttons. Automatic " +
                    "until you touch it: ON whenever the separate Dice " +
                    "Roller plugin is disabled, OFF while it's enabled " +
                    "(or both would process the same spans). Toggling " +
                    "stores your explicit choice."
            )
            .addToggle((toggle) =>
                toggle
                    .setValue(diceCompatEnabled(this.plugin))
                    .onChange(async (value) => {
                        this.plugin.settings.diceRollerCompatChoice = value;
                        await this.plugin.saveSettings();
                        // Re-render open notes so the change takes
                        // effect immediately — post-processors don't
                        // re-run on their own, and "toggle did
                        // nothing" is exactly the confusion this
                        // setting doesn't need.
                        rerenderMarkdownViews(this.app);
                        // The window.DiceRoller shim (Fantasy
                        // Statblocks / Initiative Tracker) follows
                        // the same switch — install it now rather
                        // than on the next app restart.
                        const { tryInstallDiceRollerShim } = await import(
                            "./diceRollerShim"
                        );
                        tryInstallDiceRollerShim(this.plugin);
                        if (value && isDiceRollerPluginEnabled(this.app)) {
                            new Notice(
                                "Randomness: the Dice Roller plugin is " +
                                    "still enabled — both plugins will " +
                                    "now try to render dice: spans. " +
                                    "Disable Dice Roller (or this " +
                                    "toggle) to avoid double handling.",
                                10000
                            );
                        }
                    })
            );

        new Setting(containerEl)
            .setName("Graphical dice")
            .setDesc(
                "Animate rolls with tumbling dice — in the dice tray, " +
                    "and for inline rolls that carry the |render flag. " +
                    "Cosmetic only: results always come from the engine, " +
                    "so seeds and locks are unaffected."
            )
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.settings.graphicalDice)
                    .onChange(async (value) => {
                        this.plugin.settings.graphicalDice = value;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("Show dice breakdown")
            .setDesc(
                "Append what each die rolled to inline results — " +
                    "'13 (7, 6)' instead of just '13'. Handy for games " +
                    "like Ironsworn where individual dice matter. " +
                    "Hovering a roll always shows the breakdown; with " +
                    "this off, dice: spans can still opt in per-roll " +
                    "with the |dice flag. Locking commits the faces " +
                    "when they're visible."
            )
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.settings.showDiceBreakdown)
                    .onChange(async (value) => {
                        this.plugin.settings.showDiceBreakdown = value;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("Show dice formula")
            .setDesc(
                "Show what was rolled next to the result — " +
                    "'2d6+3 → 11' instead of just '11'. Applies to " +
                    "inline rolls that actually rolled dice; table " +
                    "rolls are unaffected. dice: spans override this " +
                    "per-roll with the |form and |noform flags. " +
                    "Display only — locking still commits just the " +
                    "result."
            )
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.settings.showDiceFormula)
                    .onChange(async (value) => {
                        this.plugin.settings.showDiceFormula = value;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName("Dice formula aliases")
            .setDesc(
                "One 'alias = formula' per line. When an inline dice: " +
                    "expression is exactly an alias, its formula rolls " +
                    "instead — e.g. 'sneak = 4d6dl1' makes dice: sneak " +
                    "roll 4d6-drop-lowest. (Dice Roller's saved " +
                    "formulas; paste them straight in.)"
            )
            .addTextArea((text) => {
                text.setPlaceholder("sneak = 4d6dl1" + String.fromCharCode(10) + "adv = 2d20kh")
                    .setValue(
                        Object.entries(this.plugin.settings.diceFormulas)
                            .map(([k, v]) => `${k} = ${v}`)
                            .join(String.fromCharCode(10))
                    )
                    .onChange(async (value) => {
                        const parsed: Record<string, string> = {};
                        for (const line of value.split(String.fromCharCode(10))) {
                            const eq = line.indexOf("=");
                            if (eq <= 0) continue;
                            const alias = line.slice(0, eq).trim();
                            const formula = line.slice(eq + 1).trim();
                            if (alias !== "" && formula !== "") {
                                parsed[alias] = formula;
                            }
                        }
                        this.plugin.settings.diceFormulas = parsed;
                        await this.plugin.saveSettings();
                    });
                text.inputEl.rows = 4;
            });
    }

    /**
     * Push the hidden-tabs setting to every open sidebar so a toggle
     * takes effect without reopening the view. Duck-typed rather
     * than `instanceof BrowserView` so this module doesn't import
     * the view (see the lazy import above for why).
     */
    private refreshBrowserTabs(): void {
        const leaves =
            this.plugin.app.workspace?.getLeavesOfType?.(
                "randomness-browser-view"
            ) ?? [];
        for (const leaf of leaves) {
            const view = leaf.view as unknown as {
                applyTabVisibility?: () => void;
            };
            view?.applyTabVisibility?.();
        }
    }

    /**
     * Write the bundled examples into their own sub-folder under the
     * given Generator root (e.g. "<root>/Randomness Examples"). Called
     * from the "Add examples" button.
     *
     * The examples get their own folder so the whole tutorial set
     * stays grouped — easy to read through, and easy to delete in one
     * move when the user is done — without disturbing their own
     * generators living alongside it in the root.
     *
     * Uses vault.create when the file doesn't exist, vault.modify
     * when it does — these are the two write paths Obsidian's API
     * gives us. Showing a Notice for each outcome would be too
     * chatty; we show one summary Notice at the end.
     */
    /** Folder settings as they were when the panel was last drawn. */
    private folderSnapshot: FolderSettings = {};

    /**
     * Folders: the Randomness folder (everything the plugin creates),
     * the optional Generators-folder override, a one-line map of where
     * things currently go, and the create-folder / add-examples helper.
     * Path rules live in src/paths.ts.
     */
    private renderFolderSettings(containerEl: HTMLElement): void {
        const settings = this.plugin.settings;
        this.folderSnapshot = {
            randomnessFolder: settings.randomnessFolder,
            generatorRoot: settings.generatorRoot,
            portraitPackPath: settings.portraitPackPath,
        };
        const rf = randomnessFolder(settings);
        const vault = this.plugin.app.vault;

        new Setting(containerEl)
            .setName("Randomness folder")
            .setDesc(
                rf !== ""
                    ? "Everything Randomness creates goes in here, in " +
                          "sub-folders made the first time they're needed: " +
                          "Generators, Decks, Portraits, Randomness Guide " +
                          "and the reference note. Change it and you'll be " +
                          "offered to move what's already there."
                    : "Not set — Randomness is using its original layout " +
                          "(decks, guide, reference note and portraits at " +
                          "the vault root or under the Generators folder). " +
                          'Set one (e.g. "Randomness") to keep everything ' +
                          "Randomness creates in one place; you'll be " +
                          "offered to move what's already there."
            )
            .addText((text) => {
                text.setPlaceholder("Randomness")
                    .setValue(settings.randomnessFolder ?? "")
                    .onChange(async (value) => {
                        const trimmed = value.trim();
                        settings.randomnessFolder =
                            trimmed === "" ? "" : normalizePath(trimmed);
                        await this.plugin.saveSettings();
                    });
                // Re-render (and offer moves) once, when the user
                // leaves the field — rebuilding inside onChange would
                // destroy this input after one keystroke.
                text.inputEl.addEventListener(
                    "blur",
                    () => void this.commitFolderChange()
                );
            });

        new Setting(containerEl)
            .setName("Generators folder")
            .setDesc(
                (rf !== ""
                    ? `Leave blank to use "${rf}/Generators". `
                    : "Leave blank to list generators from the whole vault. ") +
                    "Set it to point at an existing folder of generators " +
                    "instead. The Generators tab lists this folder, and " +
                    "Use: paths that don't resolve against the note's own " +
                    "folder fall back to it."
            )
            .addText((text) => {
                text.setPlaceholder(rf !== "" ? `${rf}/Generators` : "Generators")
                    .setValue(settings.generatorRoot)
                    .onChange(async (value) => {
                        // normalizePath per the plugin review guidelines;
                        // empty stays empty (= derive / whole vault).
                        const trimmed = value.trim();
                        settings.generatorRoot =
                            trimmed === "" ? "" : normalizePath(trimmed);
                        await this.plugin.saveSettings();
                    });
                text.inputEl.addEventListener(
                    "blur",
                    () => void this.commitFolderChange()
                );
            });

        const gens = generatorsFolder(settings);
        const where = (p: string): string => (p === "" ? "vault root" : p);
        new Setting(containerEl)
            .setName("Where things go")
            .setDesc(
                `Generators: ${gens === "" ? "anywhere in the vault" : gens}` +
                    ` · Decks: ${where(this.plugin.decks?.decksFolderPath() ?? "Decks")}` +
                    ` · Portraits: ${portraitsFolder(settings)}` +
                    ` · Guide: ${guideFolder(settings)}`
            );

        // ─── Folder setup helpers ──────────────────────────────────
        // Create the Generators folder if it doesn't exist yet, then
        // offer to seed it with example generators.
        const folderExists =
            gens !== "" && vault.getAbstractFileByPath(gens) !== null;

        if (gens === "") {
            // No folder configured — a hint instead of a dead button.
            new Setting(containerEl)
                .setName("Create folder & add examples")
                .setDesc(
                    "Set a Randomness folder or Generators folder above " +
                        "first, then buttons appear here to create the " +
                        "folder and seed it with example generators."
                );
        } else if (!folderExists) {
            new Setting(containerEl)
                .setName("Create folder")
                .setDesc(
                    `The folder "${gens}" doesn't exist yet. Click ` +
                        "to create it in your vault."
                )
                .addButton((btn) =>
                    btn
                        .setButtonText("Create folder")
                        .setCta()
                        .onClick(async () => {
                            try {
                                await ensureFolder(this.plugin.app, gens);
                                new Notice(`Created folder: ${gens}`);
                                this.display(); // folder exists now
                            } catch (e: unknown) {
                                new Notice(
                                    `Couldn't create folder: ${errorMessage(e)}`
                                );
                            }
                        })
                );
        } else {
            // Folder exists — offer to seed examples. Re-clicking just
            // overwrites the bundled files; that's fine.
            new Setting(containerEl)
                .setName("Add example generators")
                .setDesc(
                    "Create a " +
                        `"${examplesFolder(settings)}" folder and fill it ` +
                        "with a beginner tutorial: example .rdm generators " +
                        "plus walkthrough notes covering all four ways to " +
                        "use Randomness (inline in a note, a codeblock in " +
                        "a note, .rdm files, and referencing a .rdm file " +
                        "from a note). Every file is heavily commented. " +
                        "Safe to click multiple times — existing files " +
                        "with the same names will be overwritten."
                )
                .addButton((btn) =>
                    btn
                        .setButtonText("Add examples")
                        .onClick(async () => {
                            await this.seedExampleGenerators();
                        })
                );
        }
    }

    /**
     * A folder field lost focus. If the folder settings actually
     * changed, re-point everything (deck cache, generator index, open
     * browser views) and offer to move existing content from the old
     * locations. Never moves anything without the user's say-so.
     */
    private async commitFolderChange(): Promise<void> {
        const before = this.folderSnapshot;
        const after: FolderSettings = {
            randomnessFolder: this.plugin.settings.randomnessFolder,
            generatorRoot: this.plugin.settings.generatorRoot,
            portraitPackPath: this.plugin.settings.portraitPackPath,
        };
        const same =
            randomnessFolder(before) === randomnessFolder(after) &&
            generatorsFolder(before) === generatorsFolder(after);
        if (same) {
            this.display();
            return;
        }
        const moves: PendingMove[] = await pendingMoves(
            this.plugin.app,
            before,
            after
        ).catch(() => []);
        await this.afterFoldersChanged();
        this.display();
        if (moves.length > 0) {
            new MoveContentsModal(this.app, moves, (chosen) =>
                this.applyMoves(chosen)
            ).open();
        }
    }

    /** Re-point caches and views at the current folder settings. */
    private async afterFoldersChanged(): Promise<void> {
        try {
            await this.plugin.decks?.resetForFolderChange();
        } catch {
            // Decks will re-list on the next vault event anyway.
        }
        try {
            this.plugin.vaultIndex?.invalidate();
        } catch {
            // Lazily rebuilt on next lookup regardless.
        }
        const leaves =
            this.plugin.app.workspace?.getLeavesOfType?.(
                "randomness-browser-view"
            ) ?? [];
        for (const leaf of leaves) {
            const view = leaf.view as unknown as {
                refresh?: () => Promise<void>;
            };
            void view?.refresh?.();
        }
    }

    /** Move what the user ticked, then fix up anything that pointed into it. */
    private async applyMoves(chosen: PendingMove[]): Promise<void> {
        const moved: Relocation[] = [];
        const problems: string[] = [];
        for (const m of chosen) {
            if (m.blocked) continue;
            const outcome = await moveItem(this.plugin.app, m);
            if (outcome === "moved") moved.push(m);
            else if (outcome !== "missing") {
                problems.push(
                    `${m.label} (${outcome === "blocked" ? `"${m.to}" already exists` : "move failed"})`
                );
            }
        }
        if (moved.length > 0) {
            // Recorded paths don't re-derive — make them follow the move:
            // the portrait pack, and an explicit Generators folder that
            // sat inside a renamed Randomness folder.
            const st = this.plugin.settings;
            st.portraitPackPath = rebasePath(st.portraitPackPath, moved);
            if (st.generatorRoot !== "") {
                st.generatorRoot = rebasePath(st.generatorRoot, moved);
            }
            await this.plugin.saveSettings();
            await this.afterFoldersChanged();
        }
        new Notice(
            (moved.length > 0
                ? `Randomness: moved ${moved.map((m) => m.label).join(", ")}.`
                : "Randomness: nothing was moved.") +
                (problems.length > 0 ? ` Not moved: ${problems.join("; ")}.` : ""),
            8000
        );
        this.display();
    }

    /**
     * Write the beginner's guide notes into the guide folder
     * (`<Randomness folder>/Randomness Guide`, or the vault root on a
     * legacy install). Existing notes are refreshed
     * (vault.modify) so re-running after an update picks up new
     * content; user edits to guide notes are overwritten — they're
     * documentation, and the button says so.
     */
    private async seedGuide(): Promise<void> {
        const { vault } = this.plugin.app;
        const folder = guideFolder(this.plugin.settings);
        // A pre-1.29 guide sits at the vault root. Once a Randomness
        // folder is set, move it in (links to it follow) rather than
        // leave a stale copy behind that never gets refreshed again.
        if (
            folder !== LEGACY_GUIDE_FOLDER &&
            vault.getAbstractFileByPath(folder) === null
        ) {
            await adoptLegacy(this.plugin.app, LEGACY_GUIDE_FOLDER, folder);
        }
        await ensureFolder(this.plugin.app, folder);
        let written = 0;
        for (const f of GUIDE_FILES) {
            const path = `${folder}/${f.name}`;
            try {
                const existing = vault.getAbstractFileByPath(path);
                if (existing instanceof TFile) {
                    await vault.modify(existing, f.content);
                } else {
                    await vault.create(path, f.content);
                }
                written++;
            } catch {
                // Skip files that fail; report what we managed below.
            }
        }
        new Notice(
            `Randomness: guide installed — ${written} notes in ` +
                `"${folder}". Start with "Start Here".`
        );
        const start = vault.getAbstractFileByPath(`${folder}/Start Here.md`);
        if (start instanceof TFile) {
            await this.plugin.app.workspace.getLeaf(true).openFile(start);
        }
    }

    private async seedExampleGenerators(): Promise<void> {
        const vault = this.plugin.app.vault;
        const folder = normalizePath(examplesFolder(this.plugin.settings));
        await ensureFolder(this.plugin.app, folder);
        let created = 0;
        let updated = 0;
        const errors: string[] = [];

        // Make sure the sub-folder exists — vault.create can't create
        // missing parent folders. Ignore "already exists" so the
        // button stays safe to click more than once.
        try {
            if (vault.getAbstractFileByPath(folder) === null) {
                await vault.createFolder(folder);
            }
        } catch (e: unknown) {
            // A folder that already exists races to here harmlessly;
            // anything else is a real problem worth surfacing.
            if (vault.getAbstractFileByPath(folder) === null) {
                new Notice(
                    `Couldn't create "${folder}": ${errorMessage(e)}`,
                    8000
                );
                return;
            }
        }

        const writeOne = async (filename: string, content: string) => {
            const path = normalizePath(`${folder}/${filename}`);
            try {
                const existing = vault.getAbstractFileByPath(path);
                if (existing instanceof TFile) {
                    // Overwrite via modify. `instanceof TFile`
                    // narrows the type correctly without an `any`
                    // cast, and works against both the real
                    // Obsidian runtime and the test mock (both
                    // export TFile as a class).
                    await vault.modify(existing, content);
                    updated++;
                } else if (existing) {
                    // Path exists but isn't a file (folder collision)
                    errors.push(`${filename} (path is not a file)`);
                } else {
                    await vault.create(path, content);
                    created++;
                }
            } catch (e: unknown) {
                errors.push(`${filename} (${errorMessage(e)})`);
            }
        };

        for (const f of EXAMPLE_FILES) {
            await writeOne(f.filename, f.content);
        }
        await writeOne("Start Here.md", EXAMPLES_README);

        const summary: string[] = [];
        if (created > 0) summary.push(`${created} created`);
        if (updated > 0) summary.push(`${updated} updated`);
        if (errors.length > 0) {
            summary.push(`${errors.length} failed`);
        }
        let summaryText = summary.length > 0
            ? `Examples in "${folder}": ${summary.join(", ")}. ` +
              `Open "Start Here.md" to begin.`
            : "Nothing happened.";
        // If anything failed, surface the first error in the Notice
        // itself rather than logging to console — gives the user
        // something actionable without breaking the lint policy
        // around console use.
        if (errors.length > 0) {
            summaryText += ` First error: ${errors[0]}`;
        }

        new Notice(summaryText, errors.length > 0 ? 8000 : 4000);
    }
}

/**
 * Compute a stable seed for a given codeblock source + position.
 * Used when `stableCodeblockSeeds` is on. The hash function is FNV-1a
 * because it's tiny and good enough for variance — not for security.
 *
 * `position` here is the codeblock's lineStart from the post-processor
 * context; combining with the source ensures that two identical
 * codeblocks at different positions get different seeds.
 */
export function stableSeedFor(source: string, position: number): number {
    // FNV-1a 32-bit
    let h = 0x811c9dc5;
    for (let i = 0; i < source.length; i++) {
        h ^= source.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    h ^= position;
    h = Math.imul(h, 0x01000193);
    // Force positive 32-bit integer
    return h >>> 0;
}

/**
 * Best-effort check for the standalone Dice Roller plugin. Uses the
 * undocumented-but-stable `app.plugins` registry; wrapped defensively
 * so API drift degrades to "no warning" rather than an exception.
 */
export function isDiceRollerPluginEnabled(app: App): boolean {
    try {
        const plugins = (app as unknown as {
            plugins?: { enabledPlugins?: Set<string> };
        }).plugins;
        return plugins?.enabledPlugins?.has("obsidian-dice-roller") ?? false;
    } catch {
        return false;
    }
}

/**
 * Effective Dice Roller compatibility: the user's explicit toggle
 * choice when they've made one, else automatic — ON exactly when the
 * standalone Dice Roller plugin is not enabled. Evaluated LIVE at
 * every gating decision (never baked into saved settings), so
 * disabling Dice Roller makes existing `dice:` notes work on the
 * next render without any setup.
 */
export function diceCompatEnabled(plugin: RandomnessPlugin): boolean {
    return (
        plugin.settings.diceRollerCompatChoice ??
        !isDiceRollerPluginEnabled(plugin.app)
    );
}

/**
 * Force every open markdown view to re-render its reading/preview
 * pane. Obsidian only runs post-processors when content renders, so
 * settings that change what a post-processor does (the Dice Roller
 * compat toggle) need this nudge to apply to already-open notes.
 */
function rerenderMarkdownViews(app: App): void {
    try {
        for (const leaf of app.workspace.getLeavesOfType("markdown")) {
            const view = leaf.view as unknown as {
                previewMode?: { rerender?: (full?: boolean) => void };
            };
            view.previewMode?.rerender?.(true);
        }
    } catch {
        // Best-effort: a failed rerender just means the user reopens
        // the note to see the change.
    }
}

/**
 * "Move Randomness content?" — shown after a folder setting changes
 * and something exists at an old location. One checkbox per item
 * (blocked ones listed but disabled). Moves go through Obsidian's
 * file manager, so links to moved files keep working.
 */
export class MoveContentsModal extends Modal {
    private picks: Map<PendingMove, boolean>;

    constructor(
        app: App,
        private moves: PendingMove[],
        private onMove: (chosen: PendingMove[]) => Promise<void>
    ) {
        super(app);
        this.picks = new Map(moves.map((m) => [m, !m.blocked]));
    }

    onOpen(): void {
        const { contentEl } = this;
        this.titleEl.setText("Move existing Randomness content?");
        const intro = contentEl.ownerDocument.createElement("p");
        contentEl.appendChild(intro);
        intro.textContent =
            "Randomness now looks in the new location. These still sit " +
            "in the old one — anything you leave behind stays in your " +
            "vault but won't show in the Decks tab or the generator " +
            "browser. Links to moved files are updated.";
        for (const m of this.moves) {
            const s = new Setting(contentEl)
                .setName(m.label)
                .setDesc(
                    `${m.from} → ${m.to}` +
                        (m.blocked ? " (can't move: the destination already exists)" : "")
                );
            s.addToggle((t) =>
                t
                    .setValue(!m.blocked)
                    .setDisabled(m.blocked)
                    .onChange((v) => {
                        this.picks.set(m, v);
                    })
            );
        }
        new Setting(contentEl)
            .addButton((b) =>
                b.setButtonText("Leave them where they are").onClick(() => this.close())
            )
            .addButton((b) =>
                b
                    .setButtonText("Move selected")
                    .setCta()
                    .onClick(() => {
                        const chosen = this.moves.filter(
                            (m) => this.picks.get(m) === true
                        );
                        this.close();
                        void this.onMove(chosen);
                    })
            );
    }

    onClose(): void {
        const { contentEl } = this;
        while (contentEl.firstChild) contentEl.removeChild(contentEl.firstChild);
    }
}
