/**
 * Vault side of the Randomness folder (src/folderMoves.ts), against a
 * small in-memory vault whose renameFile moves whole subtrees like
 * Obsidian's file manager does.
 */
import { TFile, TFolder } from "obsidian";
import {
    adoptLegacy,
    ensureFolder,
    looksLikeFreshInstall,
    moveItem,
    pendingMoves,
} from "../../src/folderMoves";

type Node = TFile | TFolder;

function fakeApp(paths: string[]) {
    const nodes = new Map<string, Node>();
    const parentOf = (p: string) =>
        p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    const addFolder = (p: string): TFolder => {
        const f = new TFolder();
        f.path = p;
        f.name = p.split("/").pop() ?? p;
        (f as unknown as { children: Node[] }).children = [];
        nodes.set(p, f);
        return f;
    };
    const link = (n: Node) => {
        const par = parentOf(n.path);
        if (par === "") return;
        const pf = nodes.get(par) as TFolder;
        (pf as unknown as { children: Node[] }).children.push(n);
    };
    const mkdirs = (p: string) => {
        let cur = "";
        for (const part of p.split("/")) {
            cur = cur ? `${cur}/${part}` : part;
            if (!nodes.has(cur)) link(addFolder(cur));
        }
    };
    for (const p of paths) {
        if (p.endsWith("/")) {
            mkdirs(p.slice(0, -1));
            continue;
        }
        const par = parentOf(p);
        if (par) mkdirs(par);
        const f = new TFile();
        f.path = p;
        f.name = p.split("/").pop() ?? p;
        nodes.set(p, f);
        link(f);
    }
    const created: string[] = [];
    const app = {
        vault: {
            getAbstractFileByPath: (p: string) => nodes.get(p) ?? null,
            getFiles: () =>
                [...nodes.values()].filter((n) => n instanceof TFile) as TFile[],
            createFolder: async (p: string) => {
                if (nodes.has(p)) throw new Error("exists");
                created.push(p);
                mkdirs(p);
            },
            adapter: { exists: async (p: string) => nodes.has(p) },
        },
        fileManager: {
            renameFile: async (n: Node, to: string) => {
                const from = n.path;
                // detach from old parent
                const op = nodes.get(parentOf(from)) as TFolder | undefined;
                if (op) {
                    const kids = (op as unknown as { children: Node[] }).children;
                    kids.splice(kids.indexOf(n), 1);
                }
                for (const [p, node] of [...nodes]) {
                    if (p === from || p.startsWith(from + "/")) {
                        nodes.delete(p);
                        node.path = to + p.slice(from.length);
                        nodes.set(node.path, node);
                    }
                }
                link(n);
            },
        },
    };
    return { app: app as never, nodes, created };
}

describe("looksLikeFreshInstall", () => {
    test("empty vault (just notes) is fresh", async () => {
        const { app } = fakeApp(["Daily/2026-12-06.md"]);
        expect(await looksLikeFreshInstall(app)).toBe(true);
    });
    test.each([
        ["a generator anywhere", "Stuff/names.rdm"],
        ["an IPP3 file", "old/loot.ipt"],
        ["a root Decks folder", "Decks/Tarot/deck.json"],
        ["the old guide", "Randomness Guide/Start Here.md"],
        ["the old reference", "Randomness Reference.md"],
    ])("%s means not fresh (keeps legacy layout)", async (_l, p) => {
        const { app } = fakeApp([p]);
        expect(await looksLikeFreshInstall(app)).toBe(false);
    });
});

describe("ensureFolder", () => {
    test("creates every missing level, once", async () => {
        const { app, created } = fakeApp(["TTRPG/"]);
        await ensureFolder(app, "TTRPG/Randomness/Generators");
        await ensureFolder(app, "TTRPG/Randomness/Generators");
        expect(created).toEqual(["TTRPG/Randomness", "TTRPG/Randomness/Generators"]);
    });
    test("vault root is a no-op", async () => {
        const { app, created } = fakeApp([]);
        await ensureFolder(app, "");
        expect(created).toEqual([]);
    });
});

describe("moveItem", () => {
    test("moves a folder with its contents, making parents", async () => {
        const { app, nodes } = fakeApp(["Decks/Tarot/deck.json", "Decks/Tarot/fool.png"]);
        const r = await moveItem(app, { label: "Decks", from: "Decks", to: "Randomness/Decks" });
        expect(r).toBe("moved");
        expect(nodes.has("Randomness/Decks/Tarot/deck.json")).toBe(true);
        expect(nodes.has("Decks")).toBe(false);
    });
    test("refuses to merge into an existing destination", async () => {
        const { app } = fakeApp(["Decks/Tarot/deck.json", "Randomness/Decks/"]);
        expect(
            await moveItem(app, { label: "Decks", from: "Decks", to: "Randomness/Decks" })
        ).toBe("blocked");
    });
    test("missing source", async () => {
        const { app } = fakeApp([]);
        expect(await moveItem(app, { label: "x", from: "Nope", to: "R/Nope" })).toBe("missing");
    });
});

describe("pendingMoves", () => {
    test("legacy → Randomness: only items that exist with content", async () => {
        const { app } = fakeApp([
            "Decks/Tarot/deck.json",
            "Randomness Reference.md",
            "Portraits/", // empty — not offered
        ]);
        const moves = await pendingMoves(
            app,
            { randomnessFolder: "" },
            { randomnessFolder: "Randomness" }
        );
        expect(moves.map((m) => [m.label, m.blocked])).toEqual([
            ["Decks", false],
            ["Randomness Reference", false],
        ]);
    });
    test("renaming the Randomness folder → one whole-folder move", async () => {
        const { app } = fakeApp(["Randomness/Decks/Tarot/deck.json"]);
        const moves = await pendingMoves(
            app,
            { randomnessFolder: "Randomness" },
            { randomnessFolder: "TTRPG/Randomness" }
        );
        expect(moves).toEqual([
            { label: "Randomness folder", from: "Randomness", to: "TTRPG/Randomness", blocked: false },
        ]);
    });
    test("renaming the folder also offers a pack that sits outside it", async () => {
        const { app } = fakeApp([
            "Randomness/Decks/Tarot/deck.json",
            "Generators/fantasy_ink_parts_pack/manifest.json",
        ]);
        const moves = await pendingMoves(
            app,
            { randomnessFolder: "Randomness", portraitPackPath: "Generators/fantasy_ink_parts_pack" },
            { randomnessFolder: "TTRPG/Randomness" }
        );
        expect(moves.map((m) => m.label)).toEqual(["Randomness folder", "Portrait pack"]);
        expect(moves[1].to).toBe("TTRPG/Randomness/Portraits/fantasy_ink_parts_pack");
    });

    test("whole-folder destination taken → falls back to item by item, flagged", async () => {
        const { app } = fakeApp([
            "Randomness/Decks/Tarot/deck.json",
            "TTRPG/Randomness/Decks/Other/deck.json",
        ]);
        const moves = await pendingMoves(
            app,
            { randomnessFolder: "Randomness" },
            { randomnessFolder: "TTRPG/Randomness" }
        );
        expect(moves).toEqual([
            {
                label: "Decks",
                from: "Randomness/Decks",
                to: "TTRPG/Randomness/Decks",
                blocked: true,
            },
        ]);
    });
});

describe("adoptLegacy", () => {
    test("moves the old root-level reference into the Randomness folder", async () => {
        const { app, nodes } = fakeApp(["Randomness Reference.md"]);
        expect(
            await adoptLegacy(app, "Randomness Reference.md", "Randomness/Randomness Reference.md")
        ).toBe(true);
        expect(nodes.has("Randomness/Randomness Reference.md")).toBe(true);
    });
    test("no old copy → nothing to do", async () => {
        const { app } = fakeApp([]);
        expect(await adoptLegacy(app, "Randomness Guide", "R/Randomness Guide")).toBe(false);
    });
});
