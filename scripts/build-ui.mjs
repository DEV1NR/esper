import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const css = fs.readFileSync(path.join(root, 'ui', 'styles.css'), 'utf8');
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });

async function buildBundle(entryName, title) {
  const built = await esbuild.build({
    entryPoints: [path.join(root, 'ui', `${entryName}.js`)],
    bundle: true,
    format: 'esm',
    minify: true,
    write: false,
    target: ['es2022'],
  });
  const safeJs = built.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>${css}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${safeJs}</script>
</body>
</html>
`;
  const outPath = path.join(root, 'dist', `${entryName}.html`);
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`Built dist/${entryName}.html (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
}

await buildBundle('canvas', 'Esper Canvas');
await buildBundle('artifacts', 'Esper Docs');
