import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function buildElectron() {
  const shared = {
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    external: ["electron"],
    sourcemap: true,
    logLevel: "info",
  };

  await Promise.all([
    build({
      ...shared,
      entryPoints: [path.join(root, "electron/main.ts")],
      outfile: path.join(root, "dist-electron/main.cjs"),
    }),
    build({
      ...shared,
      entryPoints: [path.join(root, "electron/preload.ts")],
      outfile: path.join(root, "dist-electron/preload.cjs"),
    }),
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildElectron().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
