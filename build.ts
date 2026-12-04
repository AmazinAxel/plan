// Copies public/ to dist/ (what server.ts serves) with comments and whitespace
// stripped from everything the browser downloads, so the sources can stay
// thoroughly commented at no network cost. Run by the Nix build and `bun run dev`.
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { brotliCompressSync, gzipSync, constants as zlib } from "node:zlib";

await rm("dist", { recursive: true, force: true });
await cp("public", "dist", { recursive: true });
const res = await Bun.build({
  entrypoints: ["public/app.js", "public/styles.css"],
  outdir: "dist",
  minify: true,
  external: ["/fonts/*"],
});
if (!res.success) throw new AggregateError(res.logs, "build failed");
const html = await readFile("public/index.html", "utf8");
await writeFile("dist/index.html", html.replace(/\s*<!--[\s\S]*?-->/g, ""));

// Precompressed copies of every text file the server serves as-is, made once
// here at max quality so the server never compresses statics (serveAsset picks
// .br/.gz by Accept-Encoding). index.html is skipped: the server builds the page
// per data version and compresses that itself. Kept only when smaller.
for (const path of new Bun.Glob("**/*.{js,css,svg,json,txt}").scanSync("dist")) {
  const file = `dist/${path}`;
  const raw = new Uint8Array(await Bun.file(file).arrayBuffer());
  if (raw.length <= 1024) continue;
  const br = brotliCompressSync(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  const gz = gzipSync(raw, { level: 9 });
  if (br.length < raw.length) await Bun.write(`${file}.br`, br);
  if (gz.length < raw.length) await Bun.write(`${file}.gz`, gz);
}
