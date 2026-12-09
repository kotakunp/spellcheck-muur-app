import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { loadModule } from "hunspell-asm";

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || "127.0.0.1";
const MAX_BODY = 5 * 1024 * 1024;
const SUGGEST_LIMIT = 10;
const MAX_SUGGEST_LENGTH = 64;
const CYRILLIC = /[\u0400-\u04FF]+/g;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

const started = Date.now();
const factory = await loadModule();
// Vendored from bataak/dict-mn release 2026.09.21 (MPL-2.0) — see words/LICENSE.
const aff = await readFile(new URL("./words/mn_MN.aff", import.meta.url));
const dic = await readFile(new URL("./words/mn_MN.dic", import.meta.url));

// The n-gram pass is reserved for words with no direct corrections.
const affText = aff.toString("utf8");
const DICT_VERSION = affText.match(/^# Version: (.+)$/m)?.[1] ?? "unknown";
const tunedAff = Buffer.concat([aff, Buffer.from("\nMAXNGRAMSUGS 10\nMAXDIFF 10\n")]);
const affPath = factory.mountBuffer(tunedAff, "mn_MN.aff");
const dicPath = factory.mountBuffer(dic, "mn_MN.dic");
const hunspell = factory.create(affPath, dicPath);

const TRY_LETTERS = [...new Set((affText.match(/^TRY (.+)$/m)?.[1] ?? "").toLowerCase())];

const publicDir = new URL("./public/", import.meta.url);
const staticFiles = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/favicon.svg", { file: "favicon.svg", type: "image/svg+xml" }],
]);
const staticAssets = new Map();
for (const [route, { file, type }] of staticFiles) {
  const body = await readFile(new URL(file, publicDir));
  const etag = `"${createHash("md5").update(body).digest("hex")}"`;
  staticAssets.set(route, { body, type, etag });
}

const supplement = new Set(
  (await readFile(new URL("./words/supplement.txt", import.meta.url), "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
);

function isSpelled(word) {
  const lower = word.toLowerCase();
  if (supplement.has(lower)) return true;
  if (hunspell.spell(word)) return true;
  if (word !== lower && hunspell.spell(lower)) return true;
  const title = lower.charAt(0).toUpperCase() + lower.slice(1);
  if (word !== title && hunspell.spell(title)) return true;
  return false;
}

function memoizeWord(lookup, limit) {
  const cache = new Map();
  return (word) => {
    // Avoid retaining unbounded input strings from large pasted documents.
    if (word.length > MAX_SUGGEST_LENGTH) return lookup(word);
    if (cache.has(word)) return cache.get(word);
    const result = lookup(word);
    if (cache.size >= limit) cache.delete(cache.keys().next().value);
    cache.set(word, result);
    return result;
  };
}

const checkWord = memoizeWord(isSpelled, 4096);

function findMisspellings(text) {
  const found = [];
  const seen = new Set();
  for (const word of text.match(CYRILLIC) || []) {
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!checkWord(word)) found.push(word);
  }
  return found;
}

function singleEdits(word) {
  const edits = new Map();
  const add = (variant, cost) => {
    if (variant && cost < (edits.get(variant) ?? Infinity)) edits.set(variant, cost);
  };

  for (let i = 0; i <= word.length; i++) {
    const prefix = word.slice(0, i);
    const suffix = word.slice(i);
    const current = word[i];
    const previous = word[i - 1];
    if (current) {
      const rest = suffix.slice(1);
      const repeated = current === previous || current === word[i + 1];
      const deletionCost = word.length === 2 ? 6 : repeated ? 0 : 2;
      add(prefix + rest, deletionCost);
      if (word[i + 1] && current !== word[i + 1]) {
        add(prefix + word[i + 1] + current + suffix.slice(2), 3);
      }
      for (const letter of TRY_LETTERS) {
        if (letter !== current) add(prefix + letter + rest, 4);
      }
    }
    for (const letter of TRY_LETTERS) {
      add(prefix + letter + suffix, letter === previous || letter === current ? 1 : 5);
    }
  }
  return edits;
}

function applyCasing(source, target) {
  if (source === source.toUpperCase() && source !== source.toLowerCase()) {
    return target.toUpperCase();
  }
  if (source[0] === source[0].toUpperCase() && source[0] !== source[0].toLowerCase()) {
    return target.charAt(0).toUpperCase() + target.slice(1).toLowerCase();
  }
  return target.toLowerCase();
}

const buildSuggestions = memoizeWord((word) => {
  if (!word || word.length > MAX_SUGGEST_LENGTH || checkWord(word)) return [];
  const source = word.toLowerCase();
  const edits = /^[\u0400-\u04FF]+$/.test(source) ? singleEdits(source) : new Map();
  const close = [...edits].filter(([variant]) => isSpelled(variant));

  // Exact one-edit matches are cheap and cover affixed forms as well as headwords.
  // Ask Hunspell for rule-based alternatives only if the edit search found none.
  const ranked = close.length
    ? close.sort(([a, aCost], [b, bCost]) => aCost - bCost || Number(supplement.has(b)) - Number(supplement.has(a)))
      .map(([variant]) => variant)
    : hunspell.suggest(word).map((variant) => variant.toLowerCase());
  return [...new Set(ranked)].filter((variant) => variant !== source).map((variant) => applyCasing(word, variant));
}, 512);

function json(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    ...CORS,
    ...extraHeaders,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const t0 = Date.now();
  const { pathname } = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  let status = 200;

  try {
    if (req.method === "OPTIONS") {
      status = 204;
      res.writeHead(204, CORS);
      res.end();
    } else if (req.method === "GET" && staticAssets.has(pathname)) {
      const { body, type, etag } = staticAssets.get(pathname);
      if (req.headers["if-none-match"] === etag) {
        status = 304;
        res.writeHead(304, { etag, ...CORS });
        res.end();
      } else {
        res.writeHead(200, {
          "content-type": type,
          "content-length": body.length,
          "cache-control": "no-cache",
          etag,
          ...CORS,
        });
        res.end(body);
      }
    } else if (req.method === "GET" && pathname === "/healthz") {
      json(res, 200, {
        service: "spellcheck-mn-local",
        endpoints: [
          "GET  /",
          "POST /cms-client/modules/spellchecker/check {text}",
          "POST /cms-client/modules/spellchecker/suggest {word}",
          "POST /cms-client/modules/spellchecker/replace {source,target}",
        ],
        engine: `hunspell-asm + dict-mn ${DICT_VERSION}`,
        rateLimit: null,
      });
    } else if (req.method === "POST" && pathname === "/cms-client/modules/spellchecker/check") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        status = 400;
        return json(res, 400, { error: "invalid JSON" });
      }
      if (typeof body?.text !== "string") {
        status = 400;
        return json(res, 400, { error: "text must be a string" });
      }
      json(res, 200, findMisspellings(body.text));
    } else if (req.method === "POST" && pathname === "/cms-client/modules/spellchecker/suggest") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        status = 400;
        return json(res, 400, { error: "invalid JSON" });
      }
      if (typeof body?.word !== "string") {
        status = 400;
        return json(res, 400, { error: "word must be a string" });
      }
      const suggestions = buildSuggestions(body.word);
      json(res, 200, body.all === true ? suggestions : suggestions.slice(0, SUGGEST_LIMIT));
    } else if (req.method === "POST" && pathname === "/cms-client/modules/spellchecker/replace") {
      await readBody(req);
      json(res, 200, {});
    } else {
      status = 404;
      json(res, 404, { error: "not found" });
    }
  } catch (err) {
    status = err.status || 500;
    json(res, status, { error: err.message || "internal error" });
  } finally {
    console.log(`${req.method} ${pathname} ${status} ${Date.now() - t0}ms`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`spellcheck-mn-local ready in ${Date.now() - started}ms`);
  console.log(`  http://127.0.0.1:${PORT}/  (listening on ${HOST})`);
  console.log(`  no rate limits · engine: hunspell-asm + dict-mn ${DICT_VERSION}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try {
      hunspell.dispose();
    } catch {}
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
