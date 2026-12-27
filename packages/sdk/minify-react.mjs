// Keep separate, tree-shakeable client modules and compose each map back to its TypeScript source.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { minifySync } from "rolldown/utils";

const dir = new URL("./dist/react/", import.meta.url);
for (const name of readdirSync(dir)) {
  if (!name.endsWith(".js")) continue;
  const file = new URL(name, dir);
  const map = new URL(name + ".map", dir);
  const output = minifySync(name, readFileSync(file, "utf8"), {
    module: true,
    compress: false,
    sourcemap: true,
    inputMap: JSON.parse(readFileSync(map, "utf8")),
  });
  if (!output.map || !output.code) throw new Error("Could not minify " + name);
  writeFileSync(file, output.code + "\n//# sourceMappingURL=" + name + ".map\n");
  writeFileSync(map, JSON.stringify(output.map));
}
