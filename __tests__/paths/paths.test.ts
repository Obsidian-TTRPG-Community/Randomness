/**
 * Folder layout rules (src/paths.ts). The legacy cases are the
 * back-compat contract: an install with no Randomness folder must get
 * exactly the 1.28.0 locations, or existing decks/guides go missing.
 */
import {
    cleanFolder,
    decksFolder,
    examplesFolder,
    fantasyHubFolder,
    generatorsFolder,
    guideFolder,
    portraitPackInstallFolder,
    portraitsFolder,
    rebasePath,
    referencePath,
    relocationsBetween,
    wholeFolderMove,
} from "../../src/paths";

describe("legacy layout (no Randomness folder) matches 1.28.0", () => {
    test("no Generator root: everything at the vault root", () => {
        const s = { randomnessFolder: "", generatorRoot: "" };
        expect(generatorsFolder(s)).toBe("");
        expect(decksFolder(s)).toBe("Decks");
        expect(guideFolder(s)).toBe("Randomness Guide");
        expect(referencePath(s)).toBe("Randomness Reference.md");
        expect(portraitsFolder(s)).toBe("Portraits");
        expect(portraitPackInstallFolder(s)).toBe(
            "Generators/fantasy_ink_parts_pack"
        );
        expect(fantasyHubFolder(s)).toBe("Generators/fantasy-hub");
    });

    test("with a Generator root: decks/examples/pack under it, guide etc. at root", () => {
        const s = { generatorRoot: "Gens" }; // randomnessFolder absent
        expect(generatorsFolder(s)).toBe("Gens");
        expect(decksFolder(s)).toBe("Gens/Decks");
        expect(examplesFolder(s)).toBe("Gens/Randomness Examples");
        expect(portraitPackInstallFolder(s)).toBe("Gens/fantasy_ink_parts_pack");
        expect(fantasyHubFolder(s)).toBe("Gens/fantasy-hub");
        expect(guideFolder(s)).toBe("Randomness Guide");
        expect(referencePath(s)).toBe("Randomness Reference.md");
        expect(portraitsFolder(s)).toBe("Portraits");
    });

    test("tolerates missing settings objects", () => {
        expect(decksFolder(undefined)).toBe("Decks");
        expect(generatorsFolder(null)).toBe("");
    });
});

describe("Randomness-folder layout", () => {
    const s = { randomnessFolder: "TTRPG/Randomness", generatorRoot: "" };

    test("everything nests under the one folder", () => {
        expect(generatorsFolder(s)).toBe("TTRPG/Randomness/Generators");
        expect(examplesFolder(s)).toBe(
            "TTRPG/Randomness/Generators/Randomness Examples"
        );
        expect(fantasyHubFolder(s)).toBe("TTRPG/Randomness/Generators/fantasy-hub");
        expect(decksFolder(s)).toBe("TTRPG/Randomness/Decks");
        expect(portraitsFolder(s)).toBe("TTRPG/Randomness/Portraits");
        expect(portraitPackInstallFolder(s)).toBe(
            "TTRPG/Randomness/Portraits/fantasy_ink_parts_pack"
        );
        expect(guideFolder(s)).toBe("TTRPG/Randomness/Randomness Guide");
        expect(referencePath(s)).toBe("TTRPG/Randomness/Randomness Reference.md");
    });

    test("a Generators-folder override only moves generators", () => {
        const o = { ...s, generatorRoot: "My Gens" };
        expect(generatorsFolder(o)).toBe("My Gens");
        expect(examplesFolder(o)).toBe("My Gens/Randomness Examples");
        expect(decksFolder(o)).toBe("TTRPG/Randomness/Decks");
    });

    test("typed paths are cleaned", () => {
        expect(cleanFolder("  /Randomness//Stuff/ ")).toBe("Randomness/Stuff");
        expect(cleanFolder("a\\b")).toBe("a/b");
        expect(decksFolder({ randomnessFolder: "/Randomness/" })).toBe(
            "Randomness/Decks"
        );
    });
});

describe("relocations", () => {
    test("legacy → Randomness folder lists each moved item, never the vault root", () => {
        const r = relocationsBetween(
            { randomnessFolder: "", generatorRoot: "" },
            { randomnessFolder: "Randomness", generatorRoot: "" }
        );
        expect(r).toEqual([
            { label: "Decks", from: "Decks", to: "Randomness/Decks" },
            { label: "Portraits", from: "Portraits", to: "Randomness/Portraits" },
            {
                label: "Randomness Guide",
                from: "Randomness Guide",
                to: "Randomness/Randomness Guide",
            },
            {
                label: "Randomness Reference",
                from: "Randomness Reference.md",
                to: "Randomness/Randomness Reference.md",
            },
        ]);
    });

    test("legacy with a Generator root keeps generators where they are", () => {
        const r = relocationsBetween(
            { generatorRoot: "Gens" },
            { randomnessFolder: "Randomness", generatorRoot: "Gens" }
        );
        expect(r.map((x) => x.label)).not.toContain("Generators");
        expect(r.find((x) => x.label === "Decks")).toEqual({
            label: "Decks",
            from: "Gens/Decks",
            to: "Randomness/Decks",
        });
    });

    test("nested items move before the folder that contains them", () => {
        // Legacy root "Gens" holds Decks; user clears the override.
        const r = relocationsBetween(
            { randomnessFolder: "Randomness", generatorRoot: "Gens" },
            { randomnessFolder: "Randomness", generatorRoot: "" }
        );
        expect(r).toEqual([
            { label: "Generators", from: "Gens", to: "Randomness/Generators" },
        ]);
        const r2 = relocationsBetween(
            { generatorRoot: "Gens" },
            { randomnessFolder: "Randomness", generatorRoot: "" }
        );
        const labels = r2.map((x) => x.label);
        expect(labels.indexOf("Decks")).toBeLessThan(labels.indexOf("Generators"));
    });

    test("never offers moving a folder into its own subtree", () => {
        const r = relocationsBetween(
            { generatorRoot: "Randomness" },
            { randomnessFolder: "Randomness", generatorRoot: "" }
        );
        // Randomness → Randomness/Generators would nest it in itself.
        expect(r.map((x) => x.label)).not.toContain("Generators");
    });

    test("renaming the Randomness folder is one whole-folder move", () => {
        expect(
            wholeFolderMove({ randomnessFolder: "A" }, { randomnessFolder: "B/A" })
        ).toEqual({ label: "Randomness folder", from: "A", to: "B/A" });
        expect(wholeFolderMove({ randomnessFolder: "" }, { randomnessFolder: "B" })).toBeNull();
        expect(wholeFolderMove({ randomnessFolder: "A" }, { randomnessFolder: "A/B" })).toBeNull();
    });

    test("a plugin-installed portrait pack is offered for a move", () => {
        // Josh's vault: legacy, blank root → pack in Generators/ at the root.
        const r = relocationsBetween(
            { randomnessFolder: "", generatorRoot: "", portraitPackPath: "Generators/fantasy_ink_parts_pack" },
            { randomnessFolder: "z_Assets/Randomness", generatorRoot: "" }
        );
        expect(r).toContainEqual({
            label: "Portrait pack",
            from: "Generators/fantasy_ink_parts_pack",
            to: "z_Assets/Randomness/Portraits/fantasy_ink_parts_pack",
        });
        // The very first default (vault root) counts as ours too.
        const r2 = relocationsBetween(
            { portraitPackPath: "fantasy_ink_parts_pack" },
            { randomnessFolder: "R" }
        );
        expect(r2.map((x) => x.label)).toContain("Portrait pack");
    });

    test("a hand-placed pack is left alone", () => {
        const r = relocationsBetween(
            { portraitPackPath: "Art/my pack" },
            { randomnessFolder: "R" }
        );
        expect(r.map((x) => x.label)).not.toContain("Portrait pack");
    });

    test("a pack inside a moving Generator root moves before its parent", () => {
        const r = relocationsBetween(
            { generatorRoot: "Gens", portraitPackPath: "Gens/fantasy_ink_parts_pack" },
            { randomnessFolder: "R", generatorRoot: "" }
        );
        const labels = r.map((x) => x.label);
        expect(labels.indexOf("Portrait pack")).toBeLessThan(labels.indexOf("Generators"));
        expect(r.find((x) => x.label === "Portrait pack")!.to).toBe(
            "R/Portraits/fantasy_ink_parts_pack"
        );
    });

    test("rebasePath keeps an explicit Generators folder pointing at the renamed folder", () => {
        expect(
            rebasePath("A/Randomness/Generators", [
                { label: "Randomness folder", from: "A/Randomness", to: "B/Randomness" },
            ])
        ).toBe("B/Randomness/Generators");
    });

    test("rebasePath follows a moved folder (portrait pack path)", () => {
        const moves = [{ label: "x", from: "Gens", to: "Randomness" }];
        expect(rebasePath("Gens/fantasy_ink_parts_pack", moves)).toBe(
            "Randomness/fantasy_ink_parts_pack"
        );
        expect(rebasePath("Gensets/pack", moves)).toBe("Gensets/pack");
        expect(rebasePath("Gens", moves)).toBe("Randomness");
    });
});
