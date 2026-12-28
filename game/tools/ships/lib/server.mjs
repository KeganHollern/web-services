// Serves the repo to the render page on a free local port. TypeScript files are
// sent with their types removed, so the page runs the game's own model code.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/javascript',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
};

/** `memory` maps a path such as '/ship.glb' to bytes that are not on disk. */
export async function serveRepo(memory = {}) {
  const server = createServer(async (req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    try {
      const file = path.join(
        ROOT,
        path.normalize(name.startsWith('/draco/') ? `/public${name}` : name),
      );
      let body = memory[name] ?? (await readFile(file));
      const ext = path.extname(name);
      if (ext === '.ts') body = stripTypeScriptTypes(body.toString());
      res.writeHead(200, {
        'content-type': TYPES[ext] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
