// Serve the actual Cloudflare-targeted SSR build locally, plus the mock API proxy.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, sep, extname } from "node:path";
import app from "../.output/server/index.mjs";
const root = resolve(".output/public");
const types = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
};
const ASSETS = {
  async fetch(request) {
    const path = resolve(root, "." + decodeURIComponent(new URL(request.url).pathname));
    if (!path.startsWith(root + sep)) return new Response("Not found", { status: 404 });
    try {
      return new Response(await readFile(path), {
        headers: { "Content-Type": types[extname(path)] ?? "application/octet-stream" },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  },
};
createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks);
    const request = new Request(`http://localhost:8080${req.url}`, {
      method: req.method,
      headers: req.headers,
      ...(bytes.length ? { body: bytes, duplex: "half" } : {}),
    });
    let response;
    if (req.url.startsWith("/api/"))
      response = await fetch(`http://127.0.0.1:8788${req.url}`, {
        method: request.method,
        headers: request.headers,
        ...(bytes.length ? { body: bytes } : {}),
      });
    else response = await app.fetch(request, { ASSETS }, { waitUntil: (p) => p.catch(() => {}) });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error.message);
    res.writeHead(500);
    res.end("Preview unavailable");
  }
}).listen(8080, "127.0.0.1", () => console.log("Built Santa preview: http://localhost:8080"));
