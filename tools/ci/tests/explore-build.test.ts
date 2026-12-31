import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExplorer, currentChangelog, ruleApplicability } from "../../explore/build";
import { visitIndicators, visitRequirements } from "../../rules/traversal";
import type { FrrSubsetDefinition, Requirement, RulesDocument } from "../../rules/types";

test("the explorer uses only the selected dataset's matching rules bullets", () => {
  const text = `
fedramp-consolidated-rules:
  - version: "CR26.v35"
    rules: ["Draft rule change"]
    schema: ["Not a rule"]
  - version: "34"
    rules: ["Previously released"]
20x-phase4-pilot-rules:
  - version: "20xP4.v01"
    rules: ["Pilot"]
draft-enforcement-rules:
  - version: "01"
    rules: ["Draft"]
`;
  expect(currentChangelog(text, "CR26", "CR26.v35")).toEqual(["Draft rule change"]);
  expect(currentChangelog(text, "CR26", "CR26.v34")).toEqual(["Previously released"]);
  expect(currentChangelog(text, "CR26", "CR26.v36")).toBeNull();
  expect(currentChangelog(text, "CR26", "20xP4.v01")).toBeNull();
  const pilot = "20x-phase4-pilot-rules";
  expect(currentChangelog(text, "20xP4", "20xP4.v01", pilot)).toEqual(["Pilot"]);
  expect(currentChangelog(text, "20xP4", "20xP4.v02", pilot)).toBeNull();
  expect(currentChangelog(text, "20xP4", "CR26.v35", pilot)).toBeNull();
  expect(currentChangelog(text, "ECR", "ECR.v01", "draft-enforcement-rules")).toEqual(["Draft"]);
});

test("rule paths respect the framework, audience, class overrides and independent duties", () => {
  const subset = (profiles: FrrSubsetDefinition["applicability"]["profiles"]) => ({
    name: "Example",
    description: "Example",
    applicability: { stakeholder: "Providers" as const, profiles },
    display_order: [],
  });
  const rule: Requirement = {
    name: "Example",
    affects: ["Providers"],
    updated: [],
    varies_by_class: { a: { applicable: true }, b: { applicable: false } },
  };
  const rows = ruleApplicability({
    FRR: {
      ABC: {
        info: {
          name: "Example",
          web_name: "example",
          purpose: "Test",
          effective: {},
          subsets: {
            DEF: subset({ "20x": { Program: ["B", "C"] }, Rev5: { Agency: ["B", "D"] } }),
            IND: subset({}),
          },
          rev5: { subsets: { DEF: subset({ Rev5: { Program: ["C"] } }) } },
        },
        data: {
          all: {
            DEF: { "ABC-DEF-ONE": rule, "ABC-DEF-TWO": { ...rule, affects: ["Assessors"] } },
            IND: { "ABC-IND-ONE": rule },
          },
          rev5: { DEF: { "ABC-DEF-REV": rule } },
        },
      },
    },
  });
  expect(rows).toEqual({
    "ABC-DEF-ONE": [
      { type: "20x", path: "Program", classes: ["A", "C"] },
      { type: "Rev5", path: "Agency", classes: ["D"] },
    ],
    "ABC-DEF-TWO": [],
    "ABC-IND-ONE": [],
    "ABC-DEF-REV": [
      { type: "Rev5", path: "Agency", classes: ["D"] },
      { type: "Rev5", path: "Program", classes: ["C"] },
    ],
  });
});

test("builds one self-contained page and the matching compact enriched exports", () => {
  const out = mkdtempSync(join(tmpdir(), "explorer-"));
  const read = (file: string) => readFileSync(join(out, file), "utf8");
  try {
    buildExplorer(out);
    expect(readdirSync(out).sort()).toEqual(["data", "index.html", "manifest.json"]);
    const page = read("index.html");
    expect(page).not.toContain("/* INLINE_");
    expect(page).not.toMatch(/\bscript\s+[^>]*src=|<link\b[^>]*stylesheet/i);
    const script = page.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)?.[1];
    expect(script).toBeTruthy();
    expect(new Bun.Transpiler({ loader: "js" }).scan(script!).imports).toEqual([]);

    const manifest = JSON.parse(read("manifest.json"));
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.branch).toBeTruthy();
    expect(Object.keys(manifest.files).sort()).toEqual([
      "20x-a", "20x-b", "20x-c", "consolidated", "rev5-b", "rev5-c", "rev5-d",
    ]);
    for (const [key, path] of Object.entries<string>(manifest.files)) {
      expect(path).toBe("data/" + key + ".min.json");
      const text = read(path);
      const data = JSON.parse(text);
      expect(text === JSON.stringify(data)).toBe(true);
      const { meta, version, last_updated, enriched } = data.info;
      expect(meta.generated).toBe(true);
      expect(meta.overlay).not.toBe(true);
      expect(manifest.version).toBe(meta.baseline + ".v" + version);
      expect(manifest.date).toBe(last_updated);
      expect(enriched.summary.rules.total).toBeGreaterThan(0);
      if (key === "consolidated") {
        expect(data.FRD).toBeDefined();
        const ids = Object.keys(enriched.index).filter((id) => enriched.index[id].kind === "FRR");
        expect(Object.keys(manifest.applicability).sort()).toEqual(ids.sort());
      } else {
        const [framework, letter] = key.split("-");
        expect(meta.profiles).toEqual({ [framework!]: [letter] });
        expect(data.FRD).toBeUndefined();
      }
    }

    const root = join(import.meta.dir, "../../..");
    const log = readFileSync(join(root, "CHANGELOG.yml"), "utf8");
    const keys = ["20x-phase4-pilot-rules", "draft-enforcement-rules"];
    expect(Object.keys(manifest.overlays).sort()).toEqual(keys);
    for (const key of keys) {
      const source: RulesDocument = JSON.parse(readFileSync(join(root, key + ".json"), "utf8"));
      const { title, meta, version, last_updated } = source.info;
      const release = meta.overlay_name + ".v" + version;
      const preview = manifest.overlays[key];
      expect(preview.name).toBe(title);
      expect(preview.version).toBe(release);
      expect(preview.date).toBe(last_updated);
      expect(preview.changelog).toEqual(currentChangelog(log, meta.overlay_name!, release, key));
      const text = read(preview.file);
      const data = JSON.parse(text);
      expect(text === JSON.stringify(data)).toBe(true);
      expect(data.info.meta).toEqual({ ...meta, generated: true, source: "tools/explore/build.ts" });

      const rules: string[] = [];
      const ids = Object.values(source.FRD.data).flatMap((group) => Object.keys(group));
      visitRequirements(source, ({ id }) => rules.push(id));
      visitIndicators(source, ({ id }) => ids.push(id));
      expect(Object.keys(preview.applicability).sort()).toEqual(rules.sort());
      const index = data.info.enriched.index;
      expect(Object.keys(index).sort()).toEqual([...ids, ...rules].sort());
      const targets = new Set<string>();
      for (const { path } of Object.values<{ path: string }>(index)) {
        const get = (doc: typeof data) => path.slice(1).split("/").reduce((node, k) => node[k], doc);
        const { enriched, ...record } = get(data);
        expect(record).toEqual(get(source));
        for (const id of [...(enriched?.related ?? []), ...(enriched?.terms ?? [])]) targets.add(id);
      }
      expect(targets.size).toBeGreaterThan(0);
      for (const id of targets) expect(index[id]).toBeDefined();
    }
    const pilot = manifest.overlays["20x-phase4-pilot-rules"].applicability;
    expect(pilot["APO-AGP-ATO"]).toEqual([{ type: "A-130", path: "Agency", classes: ["G"] }]);
    expect(pilot["FRC-CLD-PCD"]).toEqual([{ type: "20x", path: "Program", classes: ["D"] }]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 30_000);
