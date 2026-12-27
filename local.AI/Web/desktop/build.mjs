import {build, normalizePath} from "vite";
import {existsSync} from "node:fs";
import {copyFile, mkdir, readFile, rename, writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {dirname, resolve, join} from "node:path";
import {fileURLToPath} from "node:url";
import web from "../vite.config.js";
import touchHover from "../../Android/scripts/touch-hover.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const shared = resolve(root, "../src");
const app = resolve(root, "../../Android/workbench/src");
const output = join(root, "dist");

// Mirror Android's workbench overlay without copying a second source tree.
// Cross-root imports also use the single React instance installed under Web.
const workbench = {
  name: "localai-workbench",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer || !source.startsWith("./")) return;
    if (![app, shared].some(base => normalizePath(dirname(importer)) === normalizePath(base))) return;
    if (source === "./sharedApi") return normalizePath(join(shared, "api.js"));
    if (source === "./desktopBridge") return normalizePath(join(root, "bridge.jsx"));
    if (source === "./usePhoneAlbum") return normalizePath(join(root, "UsbAlbum.jsx"));
    for (const folder of [app, shared]) {
      for (const ext of [".jsx", ".js", ""]) {
        const path = resolve(folder, source + ext);
        if (existsSync(path)) return normalizePath(path);
      }
    }
  },
};

const manifest = join(output, "publish.json");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function compile() {
  const bundle = await build({
    ...web, configFile: false, root, plugins: [workbench],
    define: {"import.meta.env.VITE_LOCALAI_DESKTOP": '"1"'},
    resolve: {alias: {...web.resolve.alias, "@workbench": app}, dedupe: ["react", "react-dom", "lucide-react"]},
    css: {postcss: {plugins: [touchHover]}},
    build: {outDir: output, emptyOutDir: false, target: ["es2022", "safari16.4"],
      rollupOptions: {output: {manualChunks(id) {
        if (id.includes("/node_modules/")) return "runtime";
      }}}},
  });
  const files = {};
  for (const {fileName} of bundle.output) {
    files[fileName] = digest(await readFile(join(output, fileName)));
  }
  await writeFile(manifest, JSON.stringify(files));
}

async function publish() {
  // Serve all content-addressed files before exchanging the entry point.
  // Old tabs and the old entry continue to resolve their chunks.
  const dest = resolve(root, "../dist");
  const assets = join(dest, "assets");
  await mkdir(assets, {recursive: true});
  const files = JSON.parse(await readFile(manifest, "utf8"));
  const entry = await readFile(join(output, "index.html"));
  if (digest(entry) !== files["index.html"]) throw new Error("Changed entry, rebuild before publishing");
  for (const [fileName, hash] of Object.entries(files)) {
    if (fileName === "index.html") continue;
    if (!/^assets\/[\w.-]+$/.test(fileName)) throw new Error("Unexpected output: " + fileName);
    const from = join(output, fileName), to = join(dest, fileName);
    const bytes = await readFile(from);
    if (digest(bytes) !== hash) throw new Error("Changed build asset: " + fileName);
    if (existsSync(to)) {
      if (!bytes.equals(await readFile(to))) throw new Error("Asset mismatch: " + fileName);
    } else await writeFile(to, bytes, {flag:"wx"});
  }
  const index = join(dest, "index.html");
  const pending = index + "." + process.pid + ".new";
  if (existsSync(index)) {
    const previous = await readFile(index, "utf8");
    if (!previous.includes("data-desktop") && !existsSync(join(assets, "classic.html"))) {
      await copyFile(index, join(assets, "classic.html"));
    }
    await copyFile(index, join(dest, "index.previous.html"));
  }
  await writeFile(pending, entry, {flag:"wx"});
  await rename(pending, index);
}

if (!process.argv.includes("--publish-checked")) await compile();
if (process.argv.includes("--publish") || process.argv.includes("--publish-checked")) await publish();
