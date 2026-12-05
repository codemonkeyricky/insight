import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ModuleImporter, loadPlugins, setModuleImporter } from "../src/loader.js";

const ID = "virtual-lens";

/** A lens module object, as a bundled plugin would export it. */
function fakeLensModule(): Record<string, unknown> {
  return {
    default: {
      id: ID,
      title: ID,
      requires: [],
      async run() {
        return { findings: [], views: [], metrics: {} };
      },
    },
  };
}

/** A plugin folder whose lens entry does not exist on disk. */
function writeVirtualPlugin(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "insight-plugin.json"), JSON.stringify({ id: ID, version: "0.1.0", irVersion: "^1.0", roles: { lens: "index.mjs" } }));
}

describe("loadPlugins with a module importer", () => {
  let root: string;
  let pluginDir: string;
  let previous: ModuleImporter | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "insight-importer-"));
    pluginDir = join(root, "extra", ID);
    writeVirtualPlugin(pluginDir);
    previous = undefined;
  });

  afterEach(() => {
    setModuleImporter(previous);
    rmSync(root, { recursive: true, force: true });
  });

  const load = () =>
    loadPlugins({
      projectPath: root,
      builtinRoot: join(root, "repo"),
      userPluginDir: join(root, "user"),
      extraDirs: [join(root, "extra")],
      projectPlugins: false,
    });

  it("loads a plugin whose entry is supplied by the importer, passing the absolute entry path", async () => {
    const seen: string[] = [];
    previous = setModuleImporter(async (file) => {
      seen.push(file);
      return fakeLensModule();
    });

    const loaded = await load();

    expect(loaded.disabled).toEqual([]);
    expect(loaded.lenses.map((l) => l.manifest.id)).toEqual([ID]);
    expect(seen).toEqual([join(pluginDir, "index.mjs")]);
  });

  it("disables only the plugin whose importer throws, with the reason", async () => {
    previous = setModuleImporter(async () => {
      throw new Error("bundle missing");
    });

    const loaded = await load();

    expect(loaded.lenses).toEqual([]);
    expect(loaded.disabled).toEqual([{ id: ID, dir: pluginDir, reason: "bundle missing" }]);
  });

  it("disables the plugin as missing once the previous importer is restored", async () => {
    const before = setModuleImporter(async () => fakeLensModule());
    expect(before).toBeUndefined();
    const installed = setModuleImporter(before);
    expect(installed).toBeDefined();

    const loaded = await load();

    expect(loaded.lenses).toEqual([]);
    expect(loaded.disabled).toHaveLength(1);
    expect(loaded.disabled[0]?.id).toBe(ID);
    expect(loaded.disabled[0]?.reason).toContain("does not exist");
  });
});
