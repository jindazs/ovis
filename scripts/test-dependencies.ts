import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dependencies, devDependencies } from "../package.json";

export function checkTestDependencies(root: string, names: string[]) {
  const { packages } = Bun.JSONC.parse(readFileSync(join(root, "bun.lock"), "utf8")) as { packages: Record<string, [string, ...unknown[]]> };
  for (const name of names) {
    // Read the local manifest directly, including type-only packages and npm aliases.
    const path = join(root, "node_modules", name, "package.json");
    let installed;
    try {
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      installed = `${pkg.name}@${pkg.version}`;
    } catch {
      installed = "missing or unreadable";
    }
    if (installed !== packages[name]?.[0]) {
      throw new Error(`Test dependency ${name} is ${installed}. Run bun install --frozen-lockfile in this checkout.`);
    }
  }
}

checkTestDependencies(join(import.meta.dir, ".."), Object.keys({ ...dependencies, ...devDependencies }));
