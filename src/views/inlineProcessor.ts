/**
 * Inline `rdm:` post-processor.
 *
 * Obsidian renders inline code spans (`backtick-wrapped`) as <code>
 * elements in the DOM. We walk the rendered DOM looking for <code>
 * nodes whose text starts with `rdm:`, evaluate the expression
 * against the note's scope, and replace the <code> with a custom
 * span that:
 *
 *   - Shows the result (preview or locked, same display).
 *   - Has a "Lock" button if currently unfilled.
 *   - Has a "Reroll" button if currently locked (and the reroll
 *     button is also available pre-lock to refresh the preview).
 *   - Click on the result itself does nothing (don't accidentally
 *     fire on bumps).
 *
 * Preview state lives in the plugin's PreviewRegistry. Re-renders of
 * the same expression (scrolling, edits elsewhere) consult the
 * registry and re-display the same result rather than re-rolling.
 *
 * The async pipeline (prefetch → resolve → engine) is reused from the
 * codeblock processor's logic — just shaped for a single expression
 * rather than a whole codeblock source.
 */

import { generatorsFolder } from "../paths";
import {
    Editor,
    MarkdownPostProcessorContext,
    MarkdownView,
    TFile,
} from "obsidian";
import { makeEditorSafe } from "./editorSafeControls";
import { Evaluator } from "../engine/evaluator";
import { buildInlineBundle } from "../resolver/scope";
import { prefetchUseGraph } from "../resolver/asyncPrefetcher";
import { discoverReferencedTables } from "../resolver/autoDiscover";
import {
    makeLinkAwareBasenameResolver,
    makeTagRollLookup,
    makeTagFrontmatterLookup,
    vaultFileSource,
} from "./vaultFileSource";
import {
    humaniseQualifiedTables,
    parseDirectTagCall,
    parseDirectWikilinkCall,
    TAG_FILE_CAP,
} from "../resolver/mdContent";
import {
    resolveDiceCore,
    translateDiceExpression,
    stripDisplayFlags,
} from "../compat/diceCompat";
import {
    DiceTraceEntry,
    formatDiceBreakdown,
    formatDiceFacesInline,
} from "../engine/dice";
import { diceCompatEnabled } from "./settings";
import { FileSource } from "../resolver/fileResolver";
import {
    parseInlineCall,
    applyBakeToSource,
    applyLockToSource,
    applyUnlockToSource,
    PreviewKey,
    INLINE_PREFIX,
    matchInlinePrefix,
    callKey,
    evalSourceOf,
    InlineCall,
    findAllInlineCallPositions,
    InlineCallPosition,
} from "./lockingService";
import {
    markdownLite,
    setSanitisedHtml,
    setSanitisedHtmlWithLinks,
} from "./sanitiser";
import type RandomnessPlugin from "./main";

/**
 * Build the post-processor function for inline rdm: calls. Closes
 * over the plugin so it can read settings, access vault, and share
 * the preview registry across calls.
 */
export function buildInlineProcessor(plugin: RandomnessPlugin) {
    return async function process(
        el: HTMLElement,
        ctx: MarkdownPostProcessorContext
    ): Promise<void> {
        // Walk inline <code> elements. Each one is a potential inline
        // call. Snapshot the list because we mutate as we go.
        //
        // Skip any <code> inside a <pre>: that's a fenced code block
        // (a ```text example in the guide/reference, or a ```randomness
        // block owned by the codeblock processor), NOT an inline call.
        // Evaluating those would run example syntax that docs only mean
        // to DISPLAY — turning `rdm:[@Foo]` shown as syntax into a live
        // roll or a "target not found" error. Inline calls are never
        // inside a <pre>, so this is safe.
        const codeNodes = Array.from(el.querySelectorAll("code")).filter(
            (c) => c.closest("pre") === null
        );
        // Which prefixes are live: `rdm:` always; the Dice Roller
        // compat prefixes only when the setting is on (merge Phase 3)
        // so the standalone Dice Roller plugin can keep owning
        // `dice:` spans until the user opts in.
        const compatOn = diceCompatEnabled(plugin);
        const isCall = (t: string): boolean => {
            const p = matchInlinePrefix(t);
            return p !== null && (compatOn || p === INLINE_PREFIX);
        };
        // Fast path: no inline calls in this block.
        if (!codeNodes.some((c) => isCall(c.textContent ?? ""))) {
            return;
        }

        // Read the note's source so we can compute SOURCE-LEVEL
        // occurrence indices for every call. This is the key to
        // distinguishing identical inline calls: by occurrence in
        // source order (matching what applyLockToSource expects),
        // not by render-time DOM position which collapses to 0
        // when prior calls have already been replaced.
        const sourcePositions = await readSourcePositions(
            plugin,
            ctx,
            el
        );

        // Walk DOM `code` elements in activeDocument order and pair each
        // with its source position. The N-th `rdm:` code element in
        // the block corresponds to the N-th call in `sourcePositions`
        // restricted to this block's line range — provided the
        // expressions match.
        //
        // Phase 1 (synchronous): pair each inline-call node with its
        // source-level occurrence. This walk must stay sequential —
        // `sourceIdx` advances monotonically through the source
        // positions — but it does no async work, so it's cheap.
        interface SpanJob {
            code: HTMLElement;
            text: string;
            occurrence: number;
        }
        const jobs: SpanJob[] = [];
        let sourceIdx = 0;
        for (const code of codeNodes) {
            const text = code.textContent ?? "";
            if (!isCall(text)) continue;
            const call = parseInlineCall(text);
            if (!call) continue;

            // Advance `sourceIdx` past entries whose expr doesn't
            // match — defensive: lets us recover gracefully if
            // markdown processing skipped or reordered something.
            // The vast majority of the time we land on the right
            // entry on the first try.
            let sourcePos: InlineCallPosition | undefined;
            while (sourceIdx < sourcePositions.length) {
                const candidate = sourcePositions[sourceIdx];
                sourceIdx++;
                if (callKey(candidate.call) !== callKey(call)) continue;
                // The LOCKED VALUE must match too. Live Preview
                // renders each row/widget as its own container with
                // null section info, so `sourcePositions` spans the
                // whole note — matching by expression alone paired a
                // locked span with its first UNFILLED twin, and
                // Unlock then no-op'd against occurrence 0.
                if (
                    (candidate.call.locked ?? null) !==
                    (call.locked ?? null)
                ) {
                    continue;
                }
                sourcePos = candidate;
                break;
            }

            // If we couldn't find a matching source position (e.g.
            // getSectionInfo returned null, or the source diverged
            // from the DOM), fall back to occurrence 0. This
            // restores the old behaviour for the edge case — not
            // ideal, but at least nothing crashes.
            jobs.push({ code, text, occurrence: sourcePos?.occurrence ?? 0 });
        }

        // Phase 2 (async, concurrent): evaluate every span in this
        // block at once. Each job targets its own <code> node and its
        // own preview-registry slot, so they're independent — running
        // them in parallel instead of awaiting one at a time is what
        // makes a big table of rollers fill together rather than
        // visibly ticking down row by row.
        await Promise.all(
            jobs.map((j) => processOne(j.code, j.text, ctx, plugin, j.occurrence))
        );
    };
}

/**
 * Read the note's source and return only the inline-call positions
 * that fall within the current block's source range.
 *
 * Strategy:
 *   1. Get the block's line range via `getSectionInfo(el)`.
 *   2. Read the full note source from the vault.
 *   3. Enumerate every inline call with its source line.
 *   4. Return only calls whose line is in [lineStart, lineEnd].
 *
 * If any step fails (no section info, file unreadable, etc.) we
 * return an empty array. The caller treats that as "fall back to
 * occurrence 0", which restores the buggy old behaviour for the
 * edge case — but only in cases where we genuinely don't have
 * enough information to do better.
 */
async function readSourcePositions(
    plugin: RandomnessPlugin,
    ctx: MarkdownPostProcessorContext,
    el: HTMLElement
): Promise<InlineCallPosition[]> {
    try {
        const sectionInfo = ctx.getSectionInfo(el);
        const file = plugin.app.vault.getAbstractFileByPath(
            ctx.sourcePath
        );
        if (!(file instanceof TFile)) return [];
        const source = await plugin.app.vault.read(file);
        const all = findAllInlineCallPositions(source);
        if (!sectionInfo) {
            // No section bounds — return all positions and rely on
            // the expr-match in the caller to align correctly.
            // Works fine when the entire note renders in one
            // post-processor call (Reading view); less reliable
            // under partial re-renders.
            return all;
        }
        // Filter to calls whose source line is in the block's range.
        // `lineEnd` is inclusive in Obsidian's API.
        return all.filter(
            (p) =>
                p.line >= sectionInfo.lineStart &&
                p.line <= sectionInfo.lineEnd
        );
    } catch {
        return [];
    }
}

/**
 * Apply Dice Roller display flags to a rolled result. `|text(label)`
 * shows the label and moves the rolled value into the hover tooltip;
 * `|form` shows the source formula next to the result (`2d6+3 -> 11`).
 * Everything else — and every native `rdm:` call — shows the bare
 * result. Exported for direct unit testing.
 *
 * Called on BOTH first render (processOne) and re-roll (rerollCall) so
 * the decoration is stable across re-rolls rather than collapsing to
 * the raw value on the second roll.
 */
export function decorateDiceResult(
    call: InlineCall,
    result: string,
    plugin: RandomnessPlugin,
    trace?: DiceTraceEntry[]
): { display: string; tooltip?: string; breakdown?: string } {
    // Per-die breakdown (Ironsworn & co): always available as a hover
    // tooltip when the evaluation rolled dice; appended visibly when
    // the setting or the |dice flag asks for it.
    const breakdown =
        trace !== undefined && trace.length > 0
            ? formatDiceBreakdown(trace)
            : undefined;
    const withFormula = (text: string) =>
        showFormula(call, plugin, trace)
            ? `${displayFormulaOf(call)} → ${text}`
            : text;

    // The rest of the display flags only apply to the Dice Roller
    // compat prefixes; a native rdm: span has none to read.
    if ((call.prefix ?? INLINE_PREFIX) === INLINE_PREFIX) {
        return {
            display: applyVisibleFaces(
                call,
                withFormula(result),
                plugin,
                trace
            ),
            breakdown,
        };
    }
    try {
        const { flags } = translateDiceExpression(
            call.expr,
            plugin.settings.diceFormulas
        );
        const textFlag = flags.find((f) => /^text\(.*\)$/i.test(f));
        if (textFlag !== undefined) {
            // |text controls the display outright — faces stay in the
            // tooltip breakdown only.
            return {
                display: textFlag.replace(/^text\(/i, "").slice(0, -1),
                tooltip: result,
                breakdown,
            };
        }
    } catch {
        // Translation errors were already surfaced by the caller.
    }
    return {
        display: applyVisibleFaces(call, withFormula(result), plugin, trace),
        breakdown,
    };
}

/**
 * Should this roll show its formula? The "Show dice formula" setting
 * is the default for every prefix; a compat span overrides it either
 * way with `|form` / `|noform`.
 *
 * Gated on the call having actually rolled dice: without that, a
 * table roll would render `[@Weather] → Light rain`, which is noise.
 * Same rule `applyVisibleFaces` uses for the face list.
 */
function showFormula(
    call: InlineCall,
    plugin: RandomnessPlugin,
    trace?: DiceTraceEntry[]
): boolean {
    // An explicit flag is an explicit request: honoured even for a
    // roll with no dice in it, which is how `|form` behaved before
    // the setting existed. The trace gate below guards only the new
    // implicit path.
    if ((call.prefix ?? INLINE_PREFIX) !== INLINE_PREFIX) {
        try {
            const { flags } = translateDiceExpression(
                call.expr,
                plugin.settings.diceFormulas
            );
            const low = flags.map((f) => f.toLowerCase());
            if (low.includes("noform")) return false;
            if (low.includes("form")) return true;
        } catch {
            // Fall through to the setting.
        }
    }
    if (trace === undefined || trace.length === 0) return false;
    return plugin.settings.showDiceFormula === true;
}

/**
 * The formula as the reader wrote it, minus the syntax that only
 * matters to the parser: trailing display flags, and the `{…}` an
 * rdm: dice call is wrapped in (`{2d6+3}` reads better as `2d6+3`
 * next to its result). Only the outer wrapper is stripped, and only
 * when it encloses the whole expression.
 */
function displayFormulaOf(call: InlineCall): string {
    const bare = stripDisplayFlags(call.expr).trim();
    const m = bare.match(/^\{(.+)\}$/s);
    if (m && !m[1].includes("{") && !m[1].includes("}")) return m[1].trim();
    return bare;
}

/**
 * Append the compact face list to a display string when the visible
 * dice breakdown is active — via the global "Show dice breakdown"
 * setting, or the `|dice` flag on a compat span. `13` becomes
 * `13 (7, 6)`. Skipped when it would be pure noise: a single die
 * whose face IS the whole displayed result. Exported for lockCall,
 * which commits the same text a visible span shows.
 */
export function applyVisibleFaces(
    call: InlineCall,
    display: string,
    plugin: RandomnessPlugin,
    trace?: DiceTraceEntry[]
): string {
    if (trace === undefined || trace.length === 0) return display;
    if (!plugin.settings.showDiceBreakdown && !hasDiceFlag(call, plugin)) {
        return display;
    }
    if (
        trace.length === 1 &&
        trace[0].dice.filter((d) => d.kept).length === 1 &&
        display.trim() === String(trace[0].total)
    ) {
        return display; // "14 (14)" helps nobody
    }
    return `${display} (${formatDiceFacesInline(trace)})`;
}

/** True when a compat span carries the `|dice` display flag. */
function hasDiceFlag(call: InlineCall, plugin: RandomnessPlugin): boolean {
    if ((call.prefix ?? INLINE_PREFIX) === INLINE_PREFIX) return false;
    try {
        const { flags } = translateDiceExpression(
            call.expr,
            plugin.settings.diceFormulas
        );
        return flags.some((f) => f.toLowerCase() === "dice");
    } catch {
        return false;
    }
}

/**
 * Process a single inline call's <code> element. Replaces it with a
 * span carrying the preview/locked state and the lock/reroll
 * controls.
 *
 * `occurrence` is the source-level position of this call among
 * same-expression calls in the note (0-indexed). Used both as the
 * preview-registry key and as the target index for lock/reroll
 * operations against the source.
 */
async function processOne(
    codeEl: HTMLElement,
    text: string,
    ctx: MarkdownPostProcessorContext,
    plugin: RandomnessPlugin,
    occurrence: number
): Promise<void> {
    const call = parseInlineCall(text);
    if (!call) return;

    // Source-level occurrence: passed in by the caller, who computed
    // it by aligning DOM order with source order. Reliable across
    // re-renders and partial section updates because it's grounded
    // in the persisted source text, not transient DOM state.
    // Keyed by prefix+expr: `rdm:X` and `dice:X` are different calls
    // (the latter is translated before evaluation) and must not share
    // cached previews.
    const previewKey: PreviewKey = {
        sourcePath: ctx.sourcePath,
        expr: callKey(call),
        occurrence,
    };

    // Determine the result to display.
    let result: string;
    let isLocked: boolean;
    let trace: DiceTraceEntry[] | undefined;
    if (call.locked !== undefined) {
        // Locked: source-of-truth is the text, ignore any stale preview.
        result = call.locked;
        isLocked = true;
    } else {
        // Unfilled: use any cached preview, else compute fresh.
        const cached = plugin.previewRegistry.get(previewKey);
        if (cached !== undefined) {
            result = cached;
            trace = plugin.previewRegistry.getTrace(previewKey);
        } else {
            const collected: DiceTraceEntry[] = [];
            try {
                // Dice Roller prefixes are translated to rdm grammar
                // here (evalSourceOf); unsupported constructs throw a
                // DiceCompatError with a user-facing message. Formula
                // aliases from settings apply to compat prefixes.
                result = await evaluateExpression(
                    evalSourceOf(call, plugin.settings.diceFormulas),
                    ctx,
                    plugin,
                    { diceTrace: collected }
                );
            } catch (err) {
                renderInlineError(codeEl, err);
                return;
            }
            trace = collected;
            plugin.previewRegistry.set(previewKey, result, collected);
        }
        isLocked = false;
    }

    // Display flags (Dice Roller compat): `|text(label)` shows the
    // label with the rolled value in the tooltip; `|form` shows the
    // formula alongside the result. Applied here AND on re-roll (see
    // rerollCall) so the decoration survives a re-roll.
    const {
        display: displayResult,
        tooltip,
        breakdown,
    } = decorateDiceResult(call, result, plugin, trace);

    // Dice Roller's `dice-mod:` wrote its roll straight into the note
    // as text, and that is what the prefix means: roll once, keep the
    // words, stop being a roll. We used to lock instead, which left a
    // `dice-mod:…⟹7` span sitting in the note wearing an unlock
    // button that could not work — unlocking stripped the lock, the
    // re-render saw an unfilled dice-mod span, and it committed
    // itself again immediately (issue #3).
    //
    // Baking after `decorateDiceResult` rather than before is what
    // makes `dice-mod: 1d20|form` bake as "1d20 → 7" instead of a
    // bare "7": the flags are part of what the author asked to keep.
    if (!isLocked && (call.prefix ?? INLINE_PREFIX) === "dice-mod:") {
        await bakeCall(ctx.sourcePath, plugin, call, occurrence, displayResult);
        return;
    }

    // Render and keep a handle on the span we built — onReroll for an
    // unfilled call updates it in place without needing a re-render
    // from Obsidian.
    const span = replaceCodeElement(codeEl, {
        result: displayResult,
        tooltip,
        breakdown,
        isLocked,
        expr: call.expr,
        onLock: () => lockCall(ctx.sourcePath, plugin, call, occurrence),
        onBake: () =>
            bakeCall(
                ctx.sourcePath,
                plugin,
                call,
                occurrence,
                // Bake what is on screen NOW, not what was on screen
                // when this span was first built: a re-roll repaints
                // the result element in place without re-rendering,
                // so the element is the only reliable source of the
                // current text.
                currentResultText(span) ?? displayResult
            ),
        onReroll: () =>
            rerollCall(
                ctx.sourcePath,
                plugin,
                call,
                occurrence,
                previewKey,
                isLocked,
                span
            ),
        plugin,
        sourcePath: ctx.sourcePath,
    });
}

/**
 * Evaluate an inline expression against its containing note's scope.
 * Composes prefetch + buildInlineBundle + Evaluator.
 *
 * Exported so commands ("Lock all in note") can evaluate uncached
 * expressions without duplicating the pipeline.
 */
export async function evaluateInlineExpression(
    expr: string,
    notePath: string,
    plugin: RandomnessPlugin,
    opts?: {
        seed?: number;
        promptValues?: Record<string, string>;
        /**
         * Whether `[!deck:…]` / `Deck: persistent` draws in this
         * evaluation consume cards for real. True only for explicit
         * user actions (re-roll click, API call with the flag) —
         * passive renders draw from a throwaway copy so scrolling
         * a note never burns a card (persistent-decks design).
         */
        commitDeckDraws?: boolean;
        /**
         * When present, every dice term rolled during evaluation is
         * pushed here (notation + per-die faces + total, in roll
         * order) so callers can show a breakdown of what each die
         * rolled instead of only the sum.
         */
        diceTrace?: DiceTraceEntry[];
    }
): Promise<string> {
    const { vault } = plugin.app;
    const settings = plugin.settings;

    // Read the note source so the inline scope can see same-note
    // codeblocks. If the file isn't readable (e.g. we're inside a
    // freshly-created note that hasn't persisted yet), fall back to
    // empty source — the expression still evaluates, just without
    // codeblock context.
    let noteSource = "";
    try {
        noteSource = await vault.adapter.read(notePath);
    } catch {
        // intentionally swallowed; see comment above
    }

    // Prefetch the Use: graph reachable from the note's codeblocks —
    // plus the target of a direct wikilink roll, whose Use: line is
    // injected by buildInlineBundle after prefetch has already run.
    const asyncSource = vaultFileSource(vault);
    const basenameResolver = makeLinkAwareBasenameResolver(plugin);
    const direct = parseDirectWikilinkCall(expr);
    const prefetch = await prefetchUseGraph({
        entryPath: notePath,
        entrySource: noteSource,
        generatorRoot: generatorsFolder(settings) || undefined,
        source: asyncSource,
        basenameResolver,
        extraUses: direct !== null ? [direct.fileRef] : undefined,
    });

    // Tag rolls (merge Phase 4) inject Use: lines for tagged notes at
    // bundle-build time — after prefetch has already run — so those
    // files must be fetched here and layered onto the sync source.
    let syncSource: FileSource = prefetch.source;
    const tagCall = parseDirectTagCall(expr);
    // Only block rolls need the candidates' text — link and prop rolls
    // are built entirely from paths and the metadata cache, so reading
    // notes off disk would be pure waste, and they see every match.
    // Block rolls take a random sample of TAG_FILE_CAP matches: the
    // note pick happens in the engine, downstream of this, so capping
    // a sorted match set would confine a big tag to its first notes
    // alphabetically. The lookup memoises, so the sample drawn for the
    // prefetch below is the same one buildInlineBundle sees.
    const tagLookup = makeTagRollLookup(plugin, {
        cap: tagCall?.mode === "block" ? TAG_FILE_CAP : undefined,
        seed: opts?.seed,
    });
    if (tagCall !== null && tagCall.mode === "block") {
        const tagged: Map<string, string> = new Map();
        for (const p of tagLookup(tagCall.filter)) {
            try {
                tagged.set(p, await vault.adapter.read(p));
            } catch {
                // Unreadable tagged note: skip it rather than failing
                // the whole roll.
            }
        }
        const base = prefetch.source;
        syncSource = {
            read: (p) => (tagged.has(p) ? (tagged.get(p) as string) : base.read(p)),
            exists: (p) => tagged.has(p) || base.exists(p),
        };
    }

    const bundle = buildInlineBundle(expr, {
        notePath,
        noteSource,
        source: syncSource,
        generatorRoot: generatorsFolder(settings) || undefined,
        basenameResolver,
        tagFiles: tagLookup,
        tagFrontmatter: makeTagFrontmatterLookup(plugin),
    });

    // Auto-discover tables referenced by name but not defined in the
    // note's own codeblocks or a Use:'d file — same mechanism as the
    // codeblock processor. Lowest-priority, so explicit scope wins.
    let extras = bundle.extras;
    if (plugin.vaultIndex) {
        await plugin.vaultIndex.prewarm();
        const discovered = await discoverReferencedTables({
            main: bundle.main,
            extras: bundle.extras,
            alreadyLoaded: bundle.loadedPaths,
            resolveTableName: (n) => plugin.vaultIndex.resolveTable(n),
            source: asyncSource,
            generatorRoot: generatorsFolder(settings) || undefined,
        });
        if (discovered.length > 0) {
            extras = [...bundle.extras, ...discovered];
        }
    }

    // Deck hosts: preloaded so the synchronous evaluator can draw.
    // Draws only commit for explicit actions (see opts docs). The
    // optional chaining matters: API-shaped test fixtures (and any
    // embedder building a partial plugin) may not carry a deck
    // service, and rolls without `[!deck:…]` must keep working.
    const hosts = plugin.decks
        ? await plugin.decks.buildEvalHosts(
              notePath,
              opts?.commitDeckDraws === true
          )
        : undefined;

    const evaluator = new Evaluator(bundle.main, extras, {
        // Thread seed + promptValues through when provided (used by
        // the public API's roll options). Both are first-class
        // EvaluatorOptions fields, so this is a clean pass-through:
        // seed → deterministic RNG, promptValues → prompt overrides.
        // Omitting them (the in-render path) preserves prior
        // behaviour: random seed, prompt defaults.
        seed: opts?.seed,
        promptValues: opts?.promptValues,
        deckHost: hosts?.deckHost,
        folderDeckHost: hosts?.folderDeckHost,
        onDice: opts?.diceTrace
            ? (e) => opts.diceTrace!.push(e)
            : undefined,
    });
    try {
        return evaluator.run();
    } finally {
        hosts?.commitDraws();
    }
}

/**
 * Original ctx-flavoured wrapper kept for the in-render path, which
 * doesn't have a notePath without going through ctx.sourcePath.
 */
async function evaluateExpression(
    expr: string,
    ctx: MarkdownPostProcessorContext,
    plugin: RandomnessPlugin,
    opts?: Parameters<typeof evaluateInlineExpression>[3]
): Promise<string> {
    return evaluateInlineExpression(expr, ctx.sourcePath, plugin, opts);
}

// ────────────────────────────────────────────────────────────────────
// DOM rendering — kept simple. Standard DOM methods only (Obsidian's
// HTMLElement extensions aren't in jsdom).
// ────────────────────────────────────────────────────────────────────

interface InlineRenderProps {
    result: string;
    /** Optional hover text (e.g. the rolled value behind a |text label). */
    tooltip?: string;
    /**
     * Optional per-die breakdown ("2d10 → 7, 3"). Shown in the result
     * span's hover title beneath the expression.
     */
    breakdown?: string;
    isLocked: boolean;
    expr: string;
    onLock: () => Promise<void> | void;
    /**
     * Replace the whole call with its result as ordinary text. Absent
     * on a locked span — a locked call is already a durable record,
     * and the useful move from there is to unlock and re-roll.
     */
    onBake?: () => Promise<void> | void;
    onReroll: () => Promise<void> | void;
    /**
     * Optional: when present, the result is rendered with wiki-
     * link interpolation enabled (`![[image.png]]` becomes an
     * `<img>`, `[[note]]` becomes a clickable `<a>`). Required
     * when used from the post-processor; tests that exercise
     * replaceCodeElement directly can omit them.
     */
    plugin?: import("./main").default;
    sourcePath?: string;
}

/**
 * Replace a <code> element with our custom span. Returns the new span
 * so callers can hold a reference for in-place updates (notably the
 * reroll-on-unfilled flow updates the result text without rebuilding
 * the whole element). Exported so tests can exercise it directly
 * without going through the full processor pipeline.
 */
export function replaceCodeElement(
    codeEl: HTMLElement,
    props: InlineRenderProps
): HTMLElement {
    const span = activeDocument.createElement("span");
    span.className = "randomness-inline";
    // The display text as SOURCE, kept for baking. Reading it back off
    // the DOM would not do: by then `[[Note]]` has become an <a> and
    // `>> bold` a <b>, so textContent gives the rendered words rather
    // than the markdown that produced them. Re-rolls update this.
    span.dataset.randomnessText = props.result;
    // The WHOLE span, not just the buttons: in Live Preview a click on
    // the result text moved the caret into the codespan and unrendered
    // it, which is what people were actually reporting. Selectable, so
    // the text can still be copied in Reading view.
    makeEditorSafe(span, { selectable: true });
    if (props.tooltip !== undefined) span.title = props.tooltip;
    if (props.isLocked) span.classList.add("randomness-inline-locked");
    else span.classList.add("randomness-inline-preview");

    // Controls — anchored on the LEFT of the result text. Rationale:
    // result lengths vary on reroll ("Bob" → "Selene Coalheart"), and
    // if controls were on the right they'd shift each render, forcing
    // the user to chase the buttons with the mouse.
    //
    // Within the controls, Reroll (🎲) is placed FIRST because it's
    // present in both unfilled and locked states. Lock (🔒) is only
    // shown in the unfilled state and goes second, so toggling from
    // unfilled → locked doesn't shift the 🎲's x-position either.
    // CSS hides whichever button is contextually irrelevant later.
    const controls = activeDocument.createElement("span");
    controls.className = "randomness-inline-controls";
    // Live Preview: a click here must press a button, not move the
    // editor's caret into the codespan and reveal its source.
    makeEditorSafe(controls);

    // Locked spans wear the open-padlock icon: clicking it unlocks
    // (strips the ⟹result from the source), and the re-render shows a
    // fresh preview. Functionally that IS a re-roll, but the icon
    // should say what it undoes.
    const rerollBtn = props.isLocked
        ? makeControlButton("🔓", "Unlock (rolls a fresh preview)")
        : makeControlButton("🎲", "Re-roll");
    rerollBtn.addEventListener("click", (e) => {
        // addEventListener expects a void-returning handler. Wrap
        // the async work and void the promise — uncaught rejections
        // would otherwise be invisible.
        e.stopPropagation();
        e.preventDefault();
        void props.onReroll();
    });
    controls.appendChild(rerollBtn);

    if (!props.isLocked) {
        const lockBtn = makeControlButton("🔒", "Lock this preview");
        lockBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            e.preventDefault();
            void props.onLock();
        });
        controls.appendChild(lockBtn);

        // Bake (📌) goes last, after the two reversible actions.
        // Pinning the result into the note as plain text is the one
        // control here you cannot undo from the note afterwards —
        // the call is gone — so it sits furthest from the 🎲 a user
        // clicks repeatedly. Requested in issue #3: the point is to
        // roll until you like the answer, then keep the answer and
        // lose the machinery.
        if (props.onBake !== undefined) {
            const bakeBtn = makeControlButton(
                "📌",
                "Keep as plain text (removes the roll — Ctrl+Z to undo)"
            );
            bakeBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                e.preventDefault();
                void (props.onBake as () => Promise<void> | void)();
            });
            controls.appendChild(bakeBtn);
        }
    }

    span.appendChild(controls);

    // Result text — appended AFTER controls so it renders to the
    // right. Wrapped so we can style it separately from the controls
    // and so reroll-in-place can find just the result element.
    //
    // Route through the same sanitiser the codeblock processor uses
    // — the engine emits real HTML (e.g. >> bold yields <b>X</b>),
    // and using textContent here would render those tags as literal
    // characters instead of bolding. Sanitiser drops anything outside
    // the whitelist (scripts, iframes, attributes); same safety
    // contract as codeblocks.
    const resultSpan = activeDocument.createElement("span");
    resultSpan.className = "randomness-inline-result";
    if (props.plugin !== undefined && props.sourcePath !== undefined) {
        setSanitisedHtmlWithLinks(
            resultSpan,
            markdownLite(props.result),
            props.plugin,
            props.sourcePath
        );
    } else {
        setSanitisedHtml(resultSpan, markdownLite(props.result));
    }
    // Hover shows the expression — plus what each die rolled, when
    // the evaluation involved dice.
    resultSpan.title =
        props.breakdown !== undefined
            ? `${props.expr}\n${props.breakdown}`
            : props.expr;
    span.appendChild(resultSpan);

    // Swap into the DOM.
    codeEl.replaceWith(span);
    return span;
}

function makeControlButton(label: string, title: string): HTMLElement {
    const btn = activeDocument.createElement("button");
    btn.className = "randomness-inline-button";
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    return btn;
}

/** Render an inline error in place of the code element. */
export function renderInlineError(
    codeEl: HTMLElement,
    err: unknown
): void {
    const span = activeDocument.createElement("span");
    span.className = "randomness-inline randomness-inline-error";
    span.textContent =
        "[error: " +
        humaniseQualifiedTables(
            err instanceof Error ? err.message : String(err)
        ) +
        "]";
    codeEl.replaceWith(span);
}

// ────────────────────────────────────────────────────────────────────
// Lock / Reroll — write back to the note's source.
//
// Both use vault.process(file, fn) which is the atomic read-modify-
// write primitive in Obsidian. The function we pass receives the
// current file contents and returns the new contents; Obsidian
// handles the rest, including triggering re-renders.
// ────────────────────────────────────────────────────────────────────

export async function lockCall(
    sourcePath: string,
    plugin: RandomnessPlugin,
    call: InlineCall,
    occurrence: number
): Promise<void> {
    // Read the current preview value from THIS specific call's
    // registry slot. Previously this hard-coded occurrence=0 with
    // a comment claiming all same-expression calls shared one
    // cache key — but processOne writes per-occurrence, so the
    // hard-coded lookup would either miss the fresh value for
    // occurrences 1+ or pick up a stale value from another call.
    //
    // The user-visible symptom: clicking Lock on the bottom of
    // three identical calls would commit the TOP one's value into
    // the source at the top one's position, while the bottom
    // stayed unfilled. By keying the lookup AND the source-write
    // by occurrence, each call's lock now targets its own data.
    const previewKey: PreviewKey = {
        sourcePath: sourcePath,
        expr: callKey(call),
        occurrence,
    };
    const cached = plugin.previewRegistry.get(previewKey);
    if (cached === undefined) {
        // No preview to lock. Shouldn't happen in normal flow — the
        // post-processor populates the registry before showing the
        // Lock button. If it does happen, evaluate on the fly so the
        // click does *something* useful.
        try {
            const collected: DiceTraceEntry[] = [];
            const fresh = await evaluateInlineExpression(
                evalSourceOf(call, plugin.settings.diceFormulas),
                sourcePath,
                plugin,
                { diceTrace: collected }
            );
            plugin.previewRegistry.set(previewKey, fresh, collected);
            return lockWithResult(
                sourcePath,
                plugin,
                call,
                occurrence,
                applyVisibleFaces(call, fresh, plugin, collected)
            );
        } catch {
            return; // give up silently
        }
    }
    // Locks commit the same text the visible span shows: when the
    // dice-breakdown display is active, the face list goes into the
    // source too (that's the durable "what did I roll" record).
    // Tooltip-only breakdowns are ephemeral by design.
    return lockWithResult(
        sourcePath,
        plugin,
        call,
        occurrence,
        applyVisibleFaces(
            call,
            cached,
            plugin,
            plugin.previewRegistry.getTrace(previewKey)
        )
    );
}

export async function lockWithResult(
    sourcePath: string,
    plugin: RandomnessPlugin,
    call: InlineCall,
    occurrence: number,
    result: string
): Promise<void> {
    await modifyNote(plugin, sourcePath, (source) => {
        // Target THIS occurrence in the source — applyLockToSource
        // treats occurrence as the 0-indexed position among ALL
        // same-expression calls (locked or not), which is the
        // same scheme used by findAllInlineCallPositions when
        // computing the render-time occurrence. They line up.
        return applyLockToSource(
            source,
            call.expr,
            occurrence,
            result,
            call.prefix ?? INLINE_PREFIX
        );
    });
}

/**
 * Re-roll a call.
 *
 *   - **Unfilled**: evaluate a fresh value, update the registry, and
 *     update the visible span in place. No vault write — the source
 *     text is already what we want, and Obsidian wouldn't re-render
 *     anyway because nothing changed.
 *   - **Locked**: write `applyUnlockToSource` to strip the `⟹result`
 *     suffix. Obsidian sees the file change and re-renders, the
 *     post-processor fires, and the freshly-rendered span shows a
 *     new preview.
 *
 * The `span` param is the live `<span>` element produced by
 * `replaceCodeElement` — we mutate its result-text node directly in
 * the unfilled case rather than swapping the element. This keeps
 * event listeners attached to the buttons (we'd lose them if we
 * replaced the whole span), and means a rapid sequence of rerolls
 * doesn't accumulate orphaned DOM nodes.
 */
export async function rerollCall(
    sourcePath: string,
    plugin: RandomnessPlugin,
    call: InlineCall,
    occurrence: number,
    previewKey: PreviewKey,
    wasLocked: boolean,
    span: HTMLElement
): Promise<void> {
    if (wasLocked) {
        // Locked → strip the lock from the source at THIS specific
        // occurrence. Previously this used `findFirstLockedOccurrence`
        // which always targeted the first locked call regardless of
        // which Reroll button the user clicked — same shape of bug
        // as the lock-targets-the-top one. Both are now position-
        // aware.
        plugin.previewRegistry.delete(previewKey);
        const prefix = call.prefix ?? INLINE_PREFIX;
        // Unlocking a `dice-mod:` span demotes it to `dice:`.
        //
        // Notes written before 1.17 still hold `dice-mod:…⟹7` spans,
        // and `dice-mod:` now bakes on sight — so unlocking one and
        // leaving the prefix alone would bake it on the very next
        // render, which is the same trap as the old relock loop from
        // the other direction. Dropping `-mod` is what the reporter
        // asked for anyway: it turns the span into an ordinary roll
        // you can play with (issue #3).
        const newPrefix = prefix === "dice-mod:" ? "dice:" : prefix;
        await modifyNote(plugin, sourcePath, (source) => {
            return applyUnlockToSource(
                source,
                call.expr,
                occurrence,
                prefix,
                newPrefix
            );
        });
        return;
    }

    // Unfilled → evaluate fresh, update the registry, repaint in place.
    // Explicit user action, so this is also where |render animates.
    // Crucially the animated roll IS the result — one roll feeds both
    // the overlay and the span (same contract as the dice tray) — so
    // what the dice show always matches what the span says.
    let fresh: string;
    const collected: DiceTraceEntry[] = [];
    try {
        const rendered = await renderRollIfEligible(call, plugin, collected);
        fresh =
            rendered ??
            (await evaluateInlineExpression(
                evalSourceOf(call, plugin.settings.diceFormulas),
                sourcePath,
                plugin,
                // A re-roll click is an explicit action: persistent
                // deck draws commit here (and only here, in the
                // inline pipeline).
                { commitDeckDraws: true, diceTrace: collected }
            ));
    } catch (err) {
        // Replace the span with an error indicator. The user can edit
        // the source to fix the expression.
        renderInlineError(span, err);
        return;
    }
    plugin.previewRegistry.set(previewKey, fresh, collected);

    // Update the visible result. Find the result subspan we created
    // in replaceCodeElement; if it's missing (DOM was restructured by
    // another plugin?), fall back to the parent span as a target.
    //
    // Route through the sanitiser for the same reason as the initial
    // render — the engine emits real HTML for >> bold etc., which
    // must be parsed as tags, not displayed as literal characters.
    // Link-aware variant so wiki-syntax in rerolled output renders
    // the same way as on the initial pass.
    // Re-apply the Dice Roller display flags so `|form` keeps showing
    // the formula and `|text` keeps its label + tooltip across a
    // re-roll, instead of collapsing to the bare rolled value.
    const { display, tooltip, breakdown } = decorateDiceResult(
        call,
        fresh,
        plugin,
        collected
    );
    if (tooltip !== undefined) span.title = tooltip;
    else span.removeAttribute("title");
    const resultSpan = span.querySelector<HTMLElement>(
        ".randomness-inline-result"
    );
    if (resultSpan !== null) {
        resultSpan.title =
            breakdown !== undefined
                ? `${call.expr}\n${breakdown}`
                : call.expr;
    }
    span.dataset.randomnessText = display;
    setSanitisedHtmlWithLinks(
        resultSpan ?? span,
        markdownLite(display),
        plugin,
        sourcePath
    );
}

/**
 * Helper: open the note, transform its contents, write it back. Uses
 * vault.process for atomic read-modify-write. If the file isn't a
 * TFile (e.g. it's a folder or doesn't exist), we silently do
 * nothing — the user just clicked a stale button on a deleted note,
 * which is a rare edge case not worth a notification.
 */
async function modifyNote(
    plugin: RandomnessPlugin,
    notePath: string,
    transform: (source: string) => string
): Promise<void> {
    const file = plugin.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) return;
    await plugin.app.vault.process(file, transform);
}

/** The display text a span is currently showing, as markdown source. */
function currentResultText(span: HTMLElement): string | null {
    const t = span.dataset.randomnessText;
    return t === undefined || t === "" ? null : t;
}

/**
 * The open editor for a note, or null when it isn't open in one.
 *
 * `vault.process` writes the file underneath the editor, which is
 * fine for a lock — the `⟹result` is still a call, and unlocking
 * puts it back. Baking has no undo of its own: the expression is
 * gone from the note. Going through the editor instead puts the
 * change on the editor's own undo stack, so Ctrl+Z restores the
 * call. A note being rendered without an editor (reading view, a
 * hover preview, an embed) falls back to `vault.process`.
 */
function editorFor(
    plugin: RandomnessPlugin,
    notePath: string
): Editor | null {
    let found: Editor | null = null;
    try {
        plugin.app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
            if (found !== null) return;
            const view = leaf.view;
            if (view instanceof MarkdownView && view.file?.path === notePath) {
                found = view.editor;
            }
        });
    } catch {
        // Defensive, matching the rest of this file: a partial app
        // shape (test fixtures, an embedder building a minimal
        // plugin) means no editor, not a failed bake.
        return null;
    }
    return found;
}

/**
 * Apply a source transform, preferring the editor so the change is
 * undoable. The editor path replaces the whole document in one
 * operation, which Obsidian records as a single undo step — the
 * cursor is restored afterwards so a bake doesn't move the caret out
 * from under someone mid-sentence.
 */
export async function modifyNoteUndoable(
    plugin: RandomnessPlugin,
    notePath: string,
    transform: (source: string) => string
): Promise<void> {
    const editor = editorFor(plugin, notePath);
    if (editor === null) {
        await modifyNote(plugin, notePath, transform);
        return;
    }
    const before = editor.getValue();
    const after = transform(before);
    if (after === before) return;

    // Replace only the span that actually changed, not the whole
    // document. `setValue` would work, but in Live Preview it
    // rewrites every line: the editor loses scroll position, folds
    // and selection, which is exactly the jolt people already
    // complain about there. Narrowing to the changed range keeps the
    // edit local, and it is still one undo step.
    let start = 0;
    const maxStart = Math.min(before.length, after.length);
    while (start < maxStart && before[start] === after[start]) start++;
    let backwards = 0;
    const maxBack = maxStart - start;
    while (
        backwards < maxBack &&
        before[before.length - 1 - backwards] ===
            after[after.length - 1 - backwards]
    ) {
        backwards++;
    }
    editor.replaceRange(
        after.slice(start, after.length - backwards),
        editor.offsetToPos(start),
        editor.offsetToPos(before.length - backwards)
    );
}

/**
 * Bake a call: replace the whole codespan with the text currently on
 * screen, so what is left in the note is ordinary prose.
 *
 * Uses the DISPLAYED result — `|form`, `|text(…)` and a visible dice
 * breakdown all bake as they appeared — which is the whole point:
 * what you were looking at is what you keep.
 */
export async function bakeCall(
    sourcePath: string,
    plugin: RandomnessPlugin,
    call: InlineCall,
    occurrence: number,
    displayText: string
): Promise<void> {
    // Drop this call's preview AND every later one for the same
    // expression: baking removes a call from the source, so the spans
    // below it shift down an occurrence and would otherwise redisplay
    // the value that was just baked.
    plugin.previewRegistry.deleteFrom(
        sourcePath,
        callKey(call),
        occurrence
    );
    await modifyNoteUndoable(plugin, sourcePath, (source) =>
        applyBakeToSource(
            source,
            call.expr,
            occurrence,
            displayText,
            call.prefix ?? INLINE_PREFIX
        )
    );
}

/**
 * |render handling for an inline dice: span, fired only from explicit
 * re-rolls. Gates itself: compat prefix, graphical dice on, |render
 * flag present (and |norender absent), and the expression must be a
 * plain dice sum — matching Dice Roller, which could only render the
 * basic d20 set. When it plays, the animated roll IS the span's
 * result (returned as a string); returns null to fall back to the
 * normal evaluation path with no animation.
 */
async function renderRollIfEligible(
    call: InlineCall,
    plugin: RandomnessPlugin,
    traceOut?: DiceTraceEntry[]
): Promise<string | null> {
    try {
        if ((call.prefix ?? INLINE_PREFIX) === INLINE_PREFIX) return null;
        if (!plugin.settings.graphicalDice) return null;
        // Alias-aware: `dice:ability|render` must animate the formula
        // the alias stands for, and a `|render` saved inside the
        // alias's own value counts too (issue #9). resolveDiceCore is
        // the same strip-substitute-strip translation uses, so the
        // core it returns is exactly what will be rolled.
        const { core, flags } = resolveDiceCore(
            call.expr,
            plugin.settings.diceFormulas
        );
        if (!flags.some((f) => f.toLowerCase() === "render")) return null;
        if (flags.some((f) => f.toLowerCase() === "norender")) return null;
        const { parsePureDiceFormula, rollPureDiceFormula, showDiceOverlay } =
            await import("../render3d/diceOverlay");
        const terms = parsePureDiceFormula(core);
        if (terms === null) return null;
        const rolled = rollPureDiceFormula(terms);
        // The overlay's roll IS the result, so it is also the trace.
        traceOut?.push({
            notation: core,
            total: rolled.total,
            dice: rolled.dice.map((d) => ({
                value: d.value,
                kept: d.kept,
                exploded: false,
                rerolled: false,
            })),
        });
        await showDiceOverlay(rolled.dice, rolled.total);
        return String(rolled.total);
    } catch {
        // Never let decoration break rolling — fall back silently.
        return null;
    }
}
