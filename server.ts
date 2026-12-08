import express from "express";
import { createServer as createHttpServer } from "http";
import path from "path";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import Stripe from "stripe";
import googleTrends from "google-trends-api";
import google from "googlethis";
import compression from "compression";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import type { GoogleGenAI, Type as GenAIType, ThinkingLevel as GenAIThinkingLevel } from "@google/genai";
import { FALLBACK_MEME_TEMPLATES } from "./src/data/fallbackTemplates";

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  { retries = 2, baseDelayMs = 350, timeoutMs = 8000 } = {}
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!RETRYABLE_HTTP_STATUS.has(response.status) || attempt === retries) {
        return response;
      }
      lastError = new Error(`Upstream HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
      if (attempt === retries) throw err;
    }
    await sleep(baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 120));
  }
  throw lastError instanceof Error ? lastError : new Error("Upstream fetch failed");
}

function isNonRetryableGeminiError(error: any): boolean {
  const msg = String(error?.message || error || "");
  const status = error?.status ?? error?.code;
  if (status === 400 || status === 401 || status === 403) return true;
  if (
    msg.includes("API_KEY_INVALID") ||
    msg.includes("PERMISSION_DENIED") ||
    msg.includes("API key not valid") ||
    msg.includes("dunning decision")
  ) {
    return true;
  }
  return false;
}

async function callGeminiWithRetryAndBackup<T>(
  runner: (model: string) => Promise<T>,
  {
    primaryModel = "gemini-4-hydrogen",
    backupModel = "gemini-3.1-flash-lite",
    retriesPerModel = 2,
  }: { primaryModel?: string; backupModel?: string | null; retriesPerModel?: number } = {}
): Promise<{ result: T; modelUsed: string; usedBackupModel: boolean }> {
  const models = backupModel && backupModel !== primaryModel
    ? [primaryModel, backupModel]
    : [primaryModel];

  let lastError: unknown;
  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    for (let attempt = 0; attempt <= retriesPerModel; attempt++) {
      try {
        const result = await runner(model);
        return {
          result,
          modelUsed: model,
          usedBackupModel: mIdx > 0,
        };
      } catch (err: any) {
        lastError = err;
        if (isNonRetryableGeminiError(err)) {
          throw err;
        }
        if (attempt < retriesPerModel) {
          await sleep(450 * Math.pow(2, attempt) + Math.floor(Math.random() * 150));
        }
      }
    }
    console.warn(`Primary Gemini model "${model}" failed after retries; trying backup if available.`);
  }
  throw lastError instanceof Error ? lastError : new Error("Gemini API request failed");
}

type GenAIClientBundle = {
  ai: GoogleGenAI;
  Type: typeof GenAIType;
  ThinkingLevel: typeof GenAIThinkingLevel;
};

let cachedGenAIBundle: { apiKey: string; bundle: GenAIClientBundle } | null = null;
let inFlightGenAIImport: Promise<typeof import("@google/genai")> | null = null;

async function getGeminiClient(): Promise<GenAIClientBundle> {
  const apiKey = process.env.GEMINI_API_KEY || "";
  if (cachedGenAIBundle && cachedGenAIBundle.apiKey === apiKey) {
    return cachedGenAIBundle.bundle;
  }
  if (!inFlightGenAIImport) {
    inFlightGenAIImport = import("@google/genai");
  }
  const { GoogleGenAI, Type, ThinkingLevel } = await inFlightGenAIImport;
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
  const bundle = { ai, Type, ThinkingLevel };
  cachedGenAIBundle = { apiKey, bundle };
  return bundle;
}

let stripeClient: Stripe | null = null;
function getStripe(): Stripe {
  if (!stripeClient) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
      throw new Error("STRIPE_SECRET_KEY environment variable is required");
    }
    stripeClient = new Stripe(key, { apiVersion: "2025-02-24.acacia" as any });
  }
  return stripeClient;
}

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

async function startServer() {
  const app = express();
  const httpServer = createHttpServer(app);

  app.set("trust proxy", 1); // trust first proxy
  
  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  }));
  app.use(compression());

  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // Limit each IP to 100 requests per windowMs
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later." }
  });

  const aiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 20, // Limit each IP to 20 AI generation requests per windowMs
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many AI generation requests, please try again later." }
  });

  // Apply general API rate limit
  app.use("/api/", apiLimiter);

  const io = new Server(httpServer, {
    cors: { origin: "*" },
  });

  // Socket.io for Real-Time Collaboration
  const rooms: Record<string, { objects: any[]; users: Record<string, any> }> =
    {};

  const clientRateLimits = new Map<string, { count: number, timestamp: number }>();

  io.on("connection", (socket) => {
    socket.on("join-room", (roomId: string, user: any) => {
      socket.join(roomId);
      if (!rooms[roomId]) {
        rooms[roomId] = { objects: [], users: {} };
      }
      rooms[roomId].users[socket.id] = user;

      socket.emit("room-state", rooms[roomId]);
      socket.to(roomId).emit("user-joined", { id: socket.id, user });
    });

    socket.on("canvas-update", (roomId: string, data: any) => {
      // 1. Rate Limiting (max 30 updates per second)
      const now = Date.now();
      const limitState = clientRateLimits.get(socket.id) || { count: 0, timestamp: now };
      
      if (now - limitState.timestamp > 1000) {
        limitState.count = 1;
        limitState.timestamp = now;
      } else {
        limitState.count++;
        if (limitState.count > 30) {
          // Drop if emitting too fast
          clientRateLimits.set(socket.id, limitState);
          return;
        }
      }
      clientRateLimits.set(socket.id, limitState);

      // 2. Validate it's an array and max length
      if (!Array.isArray(data)) return;
      if (data.length > 100) return;

      // 3. Limit payload size (500kb max)
      const payloadSize = Buffer.byteLength(JSON.stringify(data), 'utf8');
      if (payloadSize > 500 * 1024) return;

      if (rooms[roomId]) {
        // simplistic overwrite for now
        rooms[roomId].objects = data;
        socket.to(roomId).emit("canvas-updated", data);
      }
    });

    socket.on("disconnect", () => {
      clientRateLimits.delete(socket.id);
      for (const roomId in rooms) {
        if (rooms[roomId].users[socket.id]) {
          delete rooms[roomId].users[socket.id];
          io.to(roomId).emit("user-left", socket.id);
          
          if (Object.keys(rooms[roomId].users).length === 0) {
            delete rooms[roomId];
          }
        }
      }
    });
  });

  // API Routes (image proxy restricted to meme CDN hosts)
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  const proxyImageCache = new Map<string, { contentType: string; buffer: Buffer; timestamp: number }>();
  const PROXY_IMAGE_TTL_MS = 1000 * 60 * 60; // 1 hour
  const MAX_PROXY_CACHE_ITEMS = 40;
  const MAX_PROXY_CACHED_BYTES = 512 * 1024; // 512 KB per cached thumbnail

  app.get("/api/proxy-image", async (req, res) => {
    try {
      const imageUrl = req.query.url as string;
      if (!imageUrl) return res.status(400).send("No url provided");
      
      const parsedUrl = new URL(imageUrl);
      const cdnHosts = [
        "imgflip.com",
        "tenor.com",
        "giphy.com",
        "firebasestorage.googleapis.com",
        "storage.googleapis.com",
        "googleusercontent.com",
        "wikimedia.org",
      ];
      const hostAllowed = cdnHosts.some(
        (host) => parsedUrl.hostname === host || parsedUrl.hostname.endsWith("." + host)
      );
      if (parsedUrl.protocol !== "https:" || !hostAllowed) {
        return res.status(403).send("Image host not allowed");
      }

      const cached = proxyImageCache.get(imageUrl);
      if (cached && Date.now() - cached.timestamp < PROXY_IMAGE_TTL_MS) {
        proxyImageCache.delete(imageUrl);
        proxyImageCache.set(imageUrl, cached);
        res.setHeader("Content-Type", cached.contentType);
        res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
        res.setHeader("X-Cache", "HIT");
        return res.send(cached.buffer);
      }

      const response = await fetch(imageUrl, { signal: AbortSignal.timeout(10000), redirect: "error" });
      if (!response.ok) throw new Error("Failed to fetch image");
      
      const contentType = response.headers.get("content-type") || "";
      if (!contentType.startsWith("image/")) return res.status(415).send("Not an image");
      const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
      if (Number(response.headers.get("content-length") || 0) > MAX_IMAGE_BYTES) {
        return res.status(413).send("Image too large");
      }
      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) return res.status(413).send("Image too large");
      const buffer = Buffer.from(arrayBuffer);

      if (buffer.byteLength <= MAX_PROXY_CACHED_BYTES) {
        if (proxyImageCache.size >= MAX_PROXY_CACHE_ITEMS) {
          const oldestKey = proxyImageCache.keys().next().value;
          if (oldestKey !== undefined) proxyImageCache.delete(oldestKey);
        }
        proxyImageCache.set(imageUrl, { contentType, buffer, timestamp: Date.now() });
      }

      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
      res.send(buffer);
    } catch (error) {
      console.error("Proxy error:", error);
      res.status(500).send("Error proxying image");
    }
  });

  // Removed test-gemini route

let cachedTrends: { data: string[]; timestamp: number } | null = null;
let inFlightTrendsPromise: Promise<string[]> | null = null;
const CACHE_DURATION_MS = 1000 * 60 * 60; // 1 hour

const STATIC_FALLBACK_TRENDS = [
  "drake",
  "kendrick",
  "nba",
  "gta 6",
  "ai",
  "taylor swift",
  "marvel",
  "apple",
  "doge",
  "memes",
];

async function fetchTrendingSearchTerms(): Promise<{ terms: string[]; fallback: boolean; error?: string }> {
  if (inFlightTrendsPromise) {
    const terms = await inFlightTrendsPromise;
    return { terms, fallback: false };
  }

  let fallback = false;
  let errMsg: string | undefined;

  inFlightTrendsPromise = (async () => {
    try {
      const results: any = await Promise.race([
        googleTrends.dailyTrends({ geo: "US" }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Timeout")), 2500),
        ),
      ]);

      let data: any;
      try {
        data = JSON.parse(results);
      } catch {
        console.warn(
          "Google Trends returned invalid JSON (likely rate limited or blocked). Using fallback.",
        );
        cachedTrends = { data: STATIC_FALLBACK_TRENDS, timestamp: Date.now() };
        fallback = true;
        return STATIC_FALLBACK_TRENDS;
      }

      let terms: string[] = [];
      const days = data?.default?.trendingSearchesDays;
      if (days && days.length > 0 && days[0].trendingSearches) {
        terms = days[0].trendingSearches.map((s: any) => s.title.query.toLowerCase());
      }

      if (terms.length === 0) {
        terms = STATIC_FALLBACK_TRENDS;
        fallback = true;
      }

      cachedTrends = { data: terms, timestamp: Date.now() };
      return terms;
    } catch (error: any) {
      console.warn("Google Trends Error:", error);
      errMsg = error?.message;
      fallback = true;
      const staleTerms = cachedTrends?.data;
      const fallbackTerms =
        staleTerms && staleTerms.length > 0 ? staleTerms : STATIC_FALLBACK_TRENDS;
      cachedTrends = { data: fallbackTerms, timestamp: Date.now() };
      return fallbackTerms;
    } finally {
      inFlightTrendsPromise = null;
    }
  })();

  const terms = await inFlightTrendsPromise;
  return { terms, fallback, error: errMsg };
}

app.get("/api/trending-searches", async (req, res) => {
  const force = req.query.force === "true";
  if (!force && cachedTrends && Date.now() - cachedTrends.timestamp < CACHE_DURATION_MS) {
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
    return res.json({ success: true, terms: cachedTrends.data, cached: true });
  }

  const { terms, fallback, error } = await fetchTrendingSearchTerms();
  if (!force) {
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
  }
  return res.json({
    success: true,
    terms,
    ...(fallback ? { fallback: true } : {}),
    ...(error ? { error } : {}),
  });
});

const memeSearchCache = new Map<string, { data: any[]; timestamp: number }>();
const inFlightMemeSearch = new Map<string, Promise<{ memes: any[]; cached: boolean; fallback?: string }>>();
let imgflipCatalogCache: { data: any[]; timestamp: number } | null = null;
let inFlightCatalogPromise: Promise<any[]> | null = null;

async function fetchImgflipCatalog(): Promise<any[]> {
  if (imgflipCatalogCache && Date.now() - imgflipCatalogCache.timestamp < CACHE_DURATION_MS) {
    return imgflipCatalogCache.data;
  }
  if (inFlightCatalogPromise) {
    return inFlightCatalogPromise;
  }

  inFlightCatalogPromise = (async () => {
    try {
      const response = await fetchWithRetry("https://api.imgflip.com/get_memes", {}, { retries: 2, timeoutMs: 8000 });
      if (!response.ok) {
        throw new Error(`Imgflip HTTP ${response.status}`);
      }
      const data = await response.json();
      const rawMemes = Array.isArray(data?.data?.memes) ? data.data.memes : [];
      if (rawMemes.length === 0) {
        throw new Error("Imgflip catalog returned empty list");
      }
      const memes = rawMemes.map((m: any) => ({
        ...m,
        _lowerName: String(m.name || "").toLowerCase(),
      }));
      imgflipCatalogCache = { data: memes, timestamp: Date.now() };
      return memes;
    } catch (error) {
      console.warn("Imgflip catalog failed, using backup catalog:", error);
      if (imgflipCatalogCache && imgflipCatalogCache.data.length > 0) {
        return imgflipCatalogCache.data;
      }
      return FALLBACK_MEME_TEMPLATES;
    } finally {
      inFlightCatalogPromise = null;
    }
  })();

  return inFlightCatalogPromise;
}

async function searchImgflipTemplates(
  q: string,
  force = false
): Promise<{ memes: any[]; cached: boolean; fallback?: string }> {
  const normalizedQ = q.trim().toLowerCase();
  if (!normalizedQ) return { memes: [], cached: false };

  const cachedEntry = memeSearchCache.get(normalizedQ);
  if (!force && cachedEntry && Date.now() - cachedEntry.timestamp < CACHE_DURATION_MS) {
    return { memes: cachedEntry.data, cached: true };
  }

  if (!force) {
    const inFlight = inFlightMemeSearch.get(normalizedQ);
    if (inFlight) return inFlight;
  }

  const runSearch = (async () => {

  try {
    const response = await fetchWithRetry(
      `https://imgflip.com/search?q=${encodeURIComponent(q)}`,
      {},
      { retries: 1, timeoutMs: 7000 }
    );
    if (!response.ok) {
      throw new Error(`Imgflip search HTTP ${response.status}`);
    }

    const text = await response.text();
    const memes: any[] = [];

    const itemRegex =
      /<a class="s-result clearfix" href="\/i\/[^"]+"><img src="\/\/i\.imgflip\.com\/2\/([^"]+)"\/><div class="s-result-title">([^<]+)<\/div>/g;
    let match;
    let count = 0;
    while ((match = itemRegex.exec(text)) !== null && count < 20) {
      const url = "https://i.imgflip.com/" + match[1];
      const name = match[2].replace(/&#039;/g, "'").replace(/&quot;/g, '"').trim();
      const id = match[1].split(".")[0] || Math.random().toString();
      memes.push({
        id: `search_${id}`,
        name: name,
        url: url,
        width: 500,
        height: 500,
        box_count: 2,
        dateAdded: new Date().toISOString(),
      });
      count++;
    }

    if (memes.length > 0) {
      memeSearchCache.set(normalizedQ, { data: memes, timestamp: Date.now() });
      return { memes, cached: false };
    }
  } catch (err) {
    console.warn("Primary Imgflip HTML search failed, falling back:", err);
  }

  // Backup 1: Search cached/live Imgflip + built-in catalog
  const catalog = await fetchImgflipCatalog().catch(() => FALLBACK_MEME_TEMPLATES);
  const words = normalizedQ.split(/\s+/).filter(Boolean);
  const catalogMatches = catalog
    .filter((m: any) => {
      const title = String(m.name || "").toLowerCase();
      return title.includes(normalizedQ) || words.some((w) => w.length > 2 && title.includes(w));
    })
    .slice(0, 20);

  if (catalogMatches.length > 0) {
    memeSearchCache.set(normalizedQ, { data: catalogMatches, timestamp: Date.now() });
    return { memes: catalogMatches, cached: false, fallback: "catalog" };
  }

  // Backup 2: Google Image search for meme templates
  try {
    const images = await google.image(`${q} meme template`, { safe: false });
    const googleTemplates = (images || []).slice(0, 16).map((item: any, i: number) => ({
      id: `google_tpl_${item.id || Date.now() + i}`,
      name: item.origin?.title || `${q} Meme Template`,
      url: item.url,
      previewUrl: item.preview?.url,
      width: item.width || 600,
      height: item.height || 600,
      box_count: 2,
      dateAdded: new Date().toISOString(),
    }));
    if (googleTemplates.length > 0) {
      memeSearchCache.set(normalizedQ, { data: googleTemplates, timestamp: Date.now() });
      return { memes: googleTemplates, cached: false, fallback: "google-images" };
    }
  } catch (googleErr) {
    console.warn("Google image meme backup search failed:", googleErr);
  }

    // Backup 3: Stale cache if previously fetched
    if (cachedEntry && cachedEntry.data.length > 0) {
      return { memes: cachedEntry.data, cached: true, fallback: "stale-cache" };
    }

    return { memes: [], cached: false };
  })();

  if (!force) {
    inFlightMemeSearch.set(normalizedQ, runSearch);
  }
  try {
    return await runSearch;
  } finally {
    inFlightMemeSearch.delete(normalizedQ);
  }
}

app.get("/api/templates", async (req, res) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const limitNum = Math.min(Math.max(parseInt(String(req.query.limit || "50"), 10) || 50, 1), 100);
    const catalog = await fetchImgflipCatalog();
    const filtered = q
      ? catalog.filter((m: any) => String(m.name || "").toLowerCase().includes(q))
      : catalog;
    const items = filtered.slice(0, limitNum).map((m: any) => {
      const { _lowerName, ...rest } = m;
      return {
        ...rest,
        editorUrl: `/editor/template_${m.id}`,
      };
    });
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    res.json({
      success: true,
      query: q || null,
      total: filtered.length,
      templates: items,
    });
  } catch (error: any) {
    console.error("Templates catalog error:", error);
    const fallbackItems = FALLBACK_MEME_TEMPLATES.map((m) => ({
      ...m,
      editorUrl: `/editor/template_${m.id}`,
    }));
    res.json({
      success: true,
      query: null,
      total: fallbackItems.length,
      templates: fallbackItems,
      fallback: true,
    });
  }
});

app.get("/api/search-memes", async (req, res) => {
  try {
    const q = req.query.q as string;
    const force = req.query.force === "true";
    if (!q) return res.json({ success: true, memes: [], total: 0 });

    const { memes, cached, fallback } = await searchImgflipTemplates(q, force);
    res.json({
      success: true,
      query: q,
      total: memes.length,
      memes,
      ...(cached ? { cached: true } : {}),
      ...(fallback ? { fallback } : {}),
    });
  } catch (error: any) {
    console.error("Search error:", error, "Query:", req.query.q);
    res.status(500).json({ success: false, error: "An unexpected error occurred while searching memes. Please try again later." });
  }
});

const googleGifCache = new Map<string, { data: any[]; timestamp: number }>();
const tenorGifCache = new Map<string, { data: any; timestamp: number }>();

// Clean up stale cache entries to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of googleGifCache.entries()) {
    if (now - value.timestamp > CACHE_DURATION_MS) {
      googleGifCache.delete(key);
    }
  }
  for (const [key, value] of tenorGifCache.entries()) {
    if (now - value.timestamp > CACHE_DURATION_MS) {
      tenorGifCache.delete(key);
    }
  }
  for (const [key, value] of memeSearchCache.entries()) {
    if (now - value.timestamp > CACHE_DURATION_MS) {
      memeSearchCache.delete(key);
    }
  }
}, Math.max(60000, CACHE_DURATION_MS));

async function fetchGoogleGifsFallback(q: string): Promise<any[]> {
  const searchQuery = q.toLowerCase().includes("gif") ? q : `${q} gif`;
  const images = await google.image(searchQuery, { safe: false });
  return (images || []).slice(0, 20).map((item: any, i: number) => ({
    id: `google_gif_${item.id || Date.now() + i}`,
    name: item.origin?.title || "Google GIF",
    url: item.url,
    previewUrl: item.preview?.url,
    width: item.width || 400,
    height: item.height || 400,
    box_count: 1,
    dateAdded: new Date(Date.now() - Math.random() * 100000000).toISOString(),
    is_video: true,
    editorUrl: `/editor/gif?id=${encodeURIComponent(`google_gif_${item.id || i}`)}&url=${encodeURIComponent(item.url || "")}&title=${encodeURIComponent(item.origin?.title || "Google GIF")}`,
  }));
}

async function fetchGifsWithFailover(
  q: string,
  { offset = 0, pos = "", force = false, limit = 20 }: { offset?: number; pos?: string; force?: boolean; limit?: number } = {}
): Promise<{ gifs: any[]; next: string; provider: string }> {
  const errors: string[] = [];

  if (process.env.GIPHY_API_KEY) {
    try {
      const endpoint = force ? "trending" : "search";
      const qParam = force ? "" : `&q=${encodeURIComponent(q)}`;
      const response = await fetchWithRetry(
        `https://api.giphy.com/v1/gifs/${endpoint}?api_key=${process.env.GIPHY_API_KEY}${qParam}&limit=${limit}&offset=${offset}`,
        {},
        { retries: 1, timeoutMs: 7000 }
      );
      if (!response.ok) throw new Error(`Giphy HTTP ${response.status}`);
      const data = await response.json();
      const gifs = (data.data || []).map((item: any) => ({
        id: `gif_${item.id}`,
        name: item.title || "Animated GIF",
        url: item.images?.original?.url,
        previewUrl: item.images?.fixed_height?.url,
        width: parseInt(item.images?.original?.width) || 400,
        height: parseInt(item.images?.original?.height) || 400,
        box_count: 1,
        dateAdded: new Date(Date.now() - Math.random() * 10000000000).toISOString(),
        is_video: true,
        editorUrl: `/editor/gif?id=${encodeURIComponent(`gif_${item.id}`)}&url=${encodeURIComponent(item.images?.original?.url || "")}&title=${encodeURIComponent(item.title || "Animated GIF")}`,
      }));
      if (gifs.length > 0) {
        return { gifs, next: String(offset + limit), provider: "giphy" };
      }
    } catch (err: any) {
      errors.push(`Giphy: ${err?.message || err}`);
      console.warn("Giphy failed, trying backup provider:", err?.message || err);
    }
  }

  if (process.env.TENOR_API_KEY) {
    try {
      const endpoint = force ? "featured" : "search";
      const posParam = pos ? `&pos=${encodeURIComponent(pos)}` : "";
      const response = await fetchWithRetry(
        `https://tenor.googleapis.com/v2/${endpoint}?q=${encodeURIComponent(q)}&key=${process.env.TENOR_API_KEY}&limit=${limit}${posParam}`,
        {},
        { retries: 1, timeoutMs: 7000 }
      );
      if (!response.ok) throw new Error(`Tenor HTTP ${response.status}`);
      const data = await response.json();
      const gifs = (data.results || []).map((item: any) => ({
        id: `gif_${item.id}`,
        name: item.content_description || "Animated GIF",
        url: item.media_formats?.gif?.url,
        previewUrl: item.media_formats?.tinygif?.url,
        width: item.media_formats?.gif?.dims?.[0] || 400,
        height: item.media_formats?.gif?.dims?.[1] || 400,
        box_count: 1,
        dateAdded: new Date(Date.now() - Math.random() * 10000000000).toISOString(),
        is_video: true,
        editorUrl: `/editor/gif?id=${encodeURIComponent(`gif_${item.id}`)}&url=${encodeURIComponent(item.media_formats?.gif?.url || "")}&title=${encodeURIComponent(item.content_description || "Animated GIF")}`,
      }));
      if (gifs.length > 0) {
        return { gifs, next: data.next || "", provider: "tenor" };
      }
    } catch (err: any) {
      errors.push(`Tenor: ${err?.message || err}`);
      console.warn("Tenor failed, trying Google GIFs backup:", err?.message || err);
    }
  }

  try {
    const googleGifs = await fetchGoogleGifsFallback(q);
    if (googleGifs.length > 0) {
      return { gifs: googleGifs.slice(0, limit), next: "", provider: "google-fallback" };
    }
  } catch (err: any) {
    errors.push(`GoogleGIF: ${err?.message || err}`);
  }

  throw new Error(
    errors.length > 0
      ? `All GIF providers failed (${errors.join("; ")})`
      : "No GIF results available from any provider."
  );
}

app.get("/api/search-google-gifs", async (req, res) => {
  const q = req.query.q as string;
  const force = req.query.force === "true";
  if (!q) return res.json({ success: true, gifs: [] });

  const cachedEntry = googleGifCache.get(q);
  if (!force && cachedEntry && Date.now() - cachedEntry.timestamp < CACHE_DURATION_MS) {
    return res.json({ success: true, gifs: cachedEntry.data, cached: true });
  }

  try {
    const gifs = await fetchGoogleGifsFallback(q);
    googleGifCache.set(q, { data: gifs, timestamp: Date.now() });
    res.json({ success: true, gifs });
  } catch (error: any) {
    console.warn("Google GIF Search error, checking backups:", error, "Query:", q);
    if (cachedEntry && cachedEntry.data.length > 0) {
      return res.json({ success: true, gifs: cachedEntry.data, cached: true, fallback: "stale-cache" });
    }
    try {
      const backup = await fetchGifsWithFailover(q, { force });
      return res.json({ success: true, gifs: backup.gifs, fallback: backup.provider });
    } catch {
      res.status(500).json({ success: false, error: "An unexpected error occurred while searching Google GIFs. Please try again later." });
    }
  }
});

app.get("/api/search-gifs", async (req, res) => {
  const q = req.query.q as string;
  const offset = parseInt(req.query.pos as string) || 0;
  const force = req.query.force === "true";
  if (!q) return res.json({ success: true, gifs: [], next: "0" });

  const cacheKey = `${q}_${offset}`;
  const cachedEntry = tenorGifCache.get(cacheKey);
  if (!force && cachedEntry && Date.now() - cachedEntry.timestamp < CACHE_DURATION_MS) {
    return res.json({ success: true, ...cachedEntry.data, cached: true });
  }

  try {
    const { gifs, next, provider } = await fetchGifsWithFailover(q, {
      offset,
      pos: typeof req.query.pos === "string" ? req.query.pos : "",
      force,
      limit: 20,
    });
    tenorGifCache.set(cacheKey, { data: { gifs, next }, timestamp: Date.now() });
    res.json({ success: true, gifs, next, provider });
  } catch (error: any) {
    console.error("GIF Search error:", error, "Query:", req.query.q);
    if (cachedEntry && cachedEntry.data?.gifs?.length > 0) {
      return res.json({ success: true, ...cachedEntry.data, cached: true, fallback: "stale-cache" });
    }
    res.status(500).json({ success: false, error: error.message || "An unexpected error occurred while searching GIFs." });
  }
});

class SimpleCache {
  private cache = new Map<string, any>();
  private maxItems: number;

  constructor(maxItems: number) {
    this.maxItems = maxItems;
  }

  get(key: string) {
    if (!this.cache.has(key)) return undefined;
    const value = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }

  set(key: string, value: any) {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxItems) {
      // Remove the least-recently-used entry (Map iterates in insertion order)
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, value);
  }
}

const aiChatCache = new SimpleCache(100);
const aiImageCache = new SimpleCache(100);
const aiAgentSearchCache = new SimpleCache(100);
const aiCaptionSuggestCache = new SimpleCache(100);

async function fetchAgentGifs(q: string): Promise<any[]> {
  if (!q) return [];
  try {
    const { gifs } = await fetchGifsWithFailover(q, { limit: 12 });
    return gifs;
  } catch {
    return [];
  }
}

// Machine-readable AI Agent discovery & tool schema endpoints
const AGENT_TOOLS_SPEC = {
  schemaVersion: "1.0",
  service: "MemeForge Search API",
  description: "Semantic and structured meme template & GIF search API designed for AI agents and natural-language queries.",
  endpoints: {
    agentSearch: {
      method: ["GET", "POST"],
      path: "/api/agent/search",
      description: "Interprets natural-language meme scenarios, returns matching templates, GIFs, category tag, and ready-to-use captions.",
    },
    listTemplates: {
      method: ["GET"],
      path: "/api/templates",
      description: "Returns trending still meme templates with optional substring query (?q=) and limit (?limit=).",
    },
    searchMemes: {
      method: ["GET"],
      path: "/api/search-memes",
      description: "Direct keyword search across meme templates (?q=).",
    },
    searchGifs: {
      method: ["GET"],
      path: "/api/search-gifs",
      description: "Direct keyword search across animated GIFs (?q=).",
    },
  },
  tools: [
    {
      name: "search_memes_with_agent",
      description: "Search MemeForge templates and GIFs using natural language, emotion, or scenario descriptions (e.g. 'debugging code at 3am'). Returns ranked meme templates, editor URLs, and suggested captions.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Natural-language description, mood, situation, or keywords for the meme.",
          },
          type: {
            type: "string",
            enum: ["all", "still", "gif"],
            description: "Filter results to still templates, animated GIFs, or both.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 40,
            description: "Maximum number of template results to return (default 15).",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "list_trending_templates",
      description: "Retrieve popular meme templates from the MemeForge catalog, optionally filtered by keyword.",
      parameters: {
        type: "object",
        properties: {
          q: { type: "string", description: "Optional substring filter on template name." },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
    },
  ],
};

app.get("/api/agent/tools", (_req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json(AGENT_TOOLS_SPEC);
});

app.get(["/.well-known/agent.json", "/.well-known/ai-plugin.json"], (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const origin = `${req.protocol}://${req.get("host")}`;
  res.json({
    schema_version: "v1",
    name_for_human: "MemeForge Search",
    name_for_model: "memeforge_search",
    description_for_human: "Search meme templates, reaction GIFs, and caption ideas with natural language.",
    description_for_model: "Use this tool to find meme templates, reaction GIFs, and tailored caption ideas from natural-language situations or keywords.",
    auth: { type: "none" },
    api: {
      type: "json-schema",
      url: `${origin}/api/agent/tools`,
      search_endpoint: `${origin}/api/agent/search`,
    },
  });
});

async function handleAgentSearchRequest(req: express.Request, res: express.Response) {
  try {
    const rawQuery =
      req.method === "POST"
        ? req.body?.query ?? req.body?.q
        : req.query?.query ?? req.query?.q;
    const rawType =
      req.method === "POST" ? req.body?.type : req.query?.type;
    const rawLimit =
      req.method === "POST" ? req.body?.limit : req.query?.limit;
    const force =
      (req.method === "POST" ? req.body?.force : req.query?.force) === "true" ||
      req.body?.force === true;

    if (!rawQuery || typeof rawQuery !== "string" || !rawQuery.trim()) {
      return res.status(400).json({
        success: false,
        error: "A search query ('query' or 'q') is required.",
      });
    }

    const queryText = rawQuery.trim();
    if (queryText.length > 500) {
      return res.status(400).json({
        success: false,
        error: "Query must be 500 characters or fewer.",
      });
    }

    const searchType: "all" | "still" | "gif" =
      rawType === "still" || rawType === "gif" ? rawType : "all";
    const limit = Math.min(Math.max(parseInt(String(rawLimit || "15"), 10) || 15, 1), 40);

    const cacheKey = `${queryText.toLowerCase()}__${searchType}__${limit}`;
    if (!force) {
      const cached = aiAgentSearchCache.get(cacheKey);
      if (cached) {
        return res.json({
          ...cached,
          meta: { ...cached.meta, cached: true },
        });
      }
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        success: false,
        error: "Gemini API key is not configured. Please add GEMINI_API_KEY in Settings > Secrets.",
      });
    }

    // Fetch catalog in parallel / early so Gemini can pick exact template names
    const [catalog, { ai, Type, ThinkingLevel }] = await Promise.all([
      fetchImgflipCatalog().catch(() => FALLBACK_MEME_TEMPLATES),
      getGeminiClient(),
    ]);
    const catalogNames = catalog.slice(0, 80).map((m: any) => m.name).filter(Boolean);

    const { result: aiResponse, modelUsed, usedBackupModel } =
      await callGeminiWithRetryAndBackup((model) =>
        ai.models.generateContent({
          model,
          contents: `User or AI Agent meme search request: "${queryText}"
Media preference: "${searchType}"

Available trending meme catalog names (pick exact matches from this list when relevant):
${catalogNames.join(", ")}`,
          config: {
            systemInstruction:
              "You are MemeForge's AI Search Agent. Interpret natural-language meme requests, moods, internet jokes, or agent queries. Return concise search keywords, exact template names from the provided catalog (plus classic meme names if needed), the single best category tag, and 3 punchy ready-to-use meme caption ideas.",
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                intentSummary: {
                  type: Type.STRING,
                  description: "One concise sentence describing what meme vibe or scenario is being searched.",
                },
                searchKeywords: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "3 to 5 short, high-signal search keywords for querying meme and GIF databases.",
                },
                matchedTemplateNames: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: "Up to 8 meme template names from the catalog or classic memes that best fit the request.",
                },
                recommendedTag: {
                  type: Type.STRING,
                  enum: [
                    "all",
                    "viral",
                    "reactions",
                    "animals",
                    "gaming",
                    "work",
                    "relatable",
                    "movies",
                    "anime",
                    "classics",
                    "crypto",
                    "chill",
                  ],
                  description: "Best matching MemeForge category tag.",
                },
                suggestedCaptions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      templateHint: { type: Type.STRING, description: "Recommended meme template name" },
                      topText: { type: Type.STRING, description: "Top meme caption text" },
                      bottomText: { type: Type.STRING, description: "Bottom meme caption text" },
                    },
                    required: ["templateHint", "topText", "bottomText"],
                  },
                  description: "Up to 3 funny, concise caption ideas tailored to the query.",
                },
              },
              required: [
                "intentSummary",
                "searchKeywords",
                "matchedTemplateNames",
                "recommendedTag",
                "suggestedCaptions",
              ],
            },
          },
        })
      );

    const parsed = JSON.parse((aiResponse.text ?? "{}").trim());
    const searchKeywords: string[] = Array.isArray(parsed.searchKeywords)
      ? parsed.searchKeywords.slice(0, 5)
      : [queryText];
    const matchedTemplateNames: string[] = Array.isArray(parsed.matchedTemplateNames)
      ? parsed.matchedTemplateNames.slice(0, 8)
      : [];

    // Score & rank still templates from catalog + run web & GIF searches in parallel
    const scoredTemplates = new Map<string, { item: any; score: number }>();

    const gifQuery = searchKeywords[0] || queryText;
    const gifPromise =
      searchType !== "still" ? fetchAgentGifs(gifQuery) : Promise.resolve([]);

    let webResultsPromise: Promise<Array<{ memes: any[]; cached: boolean }>> =
      Promise.resolve([]);

    if (searchType !== "gif") {
      const lowerNames = matchedTemplateNames.map((n) => n.toLowerCase());
      const lowerKeywords = searchKeywords.map((k) => k.toLowerCase());
      const queryWords = queryText
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2);

      for (const m of catalog) {
        const title = m._lowerName || String(m.name || "").toLowerCase();
        let score = 0;

        for (let i = 0; i < lowerNames.length; i++) {
          const target = lowerNames[i];
          if (!target) continue;
          if (title === target) score += 100 - i * 5;
          else if (title.includes(target) || target.includes(title)) score += 60 - i * 4;
        }
        for (const kw of lowerKeywords) {
          if (kw && title.includes(kw)) score += 25;
        }
        for (const word of queryWords) {
          if (title.includes(word)) score += 10;
        }

        if (score > 0) {
          const { _lowerName, ...cleanItem } = m;
          scoredTemplates.set(String(m.id), {
            score,
            item: {
              ...cleanItem,
              matchScore: score,
              matchReason: "Matched by AI Search Agent",
              editorUrl: `/editor/template_${m.id}`,
            },
          });
        }
      }

      // Query Imgflip search for top 2 agent-derived keywords in parallel with GIF search
      const imgflipQueries = Array.from(
        new Set([...searchKeywords.slice(0, 2), queryText])
      ).slice(0, 2);

      webResultsPromise = Promise.all(
        imgflipQueries.map((kw) =>
          searchImgflipTemplates(kw).catch(() => ({ memes: [], cached: false }))
        )
      );
    }

    const [webResults, rawGifs] = await Promise.all([webResultsPromise, gifPromise]);

    if (searchType !== "gif") {
      for (const resGroup of webResults) {
        for (let idx = 0; idx < resGroup.memes.length; idx++) {
          const m = resGroup.memes[idx];
          if (!scoredTemplates.has(String(m.id))) {
            scoredTemplates.set(String(m.id), {
              score: Math.max(15 - idx, 1),
              item: {
                ...m,
                matchScore: Math.max(15 - idx, 1),
                matchReason: "Web search match from agent keywords",
                editorUrl: `/editor/template_${m.id}`,
              },
            });
          }
        }
      }
    }

    const templates = Array.from(scoredTemplates.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => entry.item);

    const gifs = rawGifs.slice(0, limit);

    const payload = {
      success: true,
      query: queryText,
      agent: {
        model: modelUsed,
        usedBackupModel,
        intentSummary: parsed.intentSummary || `Results for "${queryText}"`,
        searchKeywords,
        matchedTemplateNames,
        recommendedTag: parsed.recommendedTag || "all",
        suggestedCaptions: Array.isArray(parsed.suggestedCaptions)
          ? parsed.suggestedCaptions.slice(0, 3)
          : [],
      },
      results: {
        templates,
        gifs,
      },
      meta: {
        totalTemplates: templates.length,
        totalGifs: gifs.length,
        type: searchType,
        cached: false,
        gifProviderConfigured: Boolean(process.env.GIPHY_API_KEY || process.env.TENOR_API_KEY),
        endpoints: {
          toolsSchema: "/api/agent/tools",
          searchEndpoint: "/api/agent/search",
        },
      },
    };

    aiAgentSearchCache.set(cacheKey, payload);
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.json(payload);
  } catch (error: any) {
    const errMsg = error?.message || String(error) || "Unknown error";
    console.error("AI Agent Search error:", errMsg);
    let userMsg = errMsg;
    if (typeof userMsg === "string" && userMsg.includes("dunning decision")) {
      userMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
    }
    return res.status(500).json({ success: false, error: userMsg });
  }
}

app.get("/api/agent/search", aiLimiter, handleAgentSearchRequest);
app.post("/api/agent/search", aiLimiter, express.json({ limit: "50kb" }), handleAgentSearchRequest);

  app.post("/api/suggest-captions", aiLimiter, express.json({ limit: "4mb" }), async (req, res) => {
    try {
      const { templateName, imageUrl, imageBase64, topic, boxCount, refresh } = req.body || {};

      const cleanTemplateName =
        typeof templateName === "string" ? templateName.trim().slice(0, 160) : "";
      const cleanTopic =
        typeof topic === "string" ? topic.trim().slice(0, 200) : "";
      const cleanBoxCount =
        typeof boxCount === "number" && Number.isFinite(boxCount)
          ? Math.min(Math.max(Math.round(boxCount), 1), 6)
          : 2;
      const forceRefresh = refresh === true;

      if (!cleanTemplateName && !imageBase64 && !imageUrl && !cleanTopic) {
        return res.status(400).json({
          success: false,
          error: "Select a meme template or provide an image or topic first.",
        });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(503).json({
          success: false,
          error: "Gemini API key is not configured. Please add GEMINI_API_KEY in Settings > Secrets.",
        });
      }

      let inlineImage: { mimeType: string; data: string } | null = null;

      if (typeof imageBase64 === "string" && imageBase64.startsWith("data:image/")) {
        const match = imageBase64.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
        if (!match) {
          return res.status(400).json({
            success: false,
            error: "Invalid image data format.",
          });
        }
        const mimeType = match[1] === "image/jpg" ? "image/jpeg" : match[1];
        const data = match[2];
        if (data.length > 3 * 1024 * 1024) {
          return res.status(413).json({
            success: false,
            error: "Template image payload is too large.",
          });
        }
        inlineImage = { mimeType, data };
      } else if (typeof imageUrl === "string" && imageUrl.startsWith("https://")) {
        try {
          const parsedUrl = new URL(imageUrl);
          const allowedHosts = [
            "imgflip.com",
            "tenor.com",
            "giphy.com",
            "googleusercontent.com",
            "firebasestorage.googleapis.com",
            "storage.googleapis.com",
          ];
          const isAllowed = allowedHosts.some(
            (h) => parsedUrl.hostname === h || parsedUrl.hostname.endsWith("." + h)
          );
          if (isAllowed) {
            const imgRes = await fetch(imageUrl, {
              signal: AbortSignal.timeout(8000),
              redirect: "error",
            });
            if (imgRes.ok) {
              const contentType = (imgRes.headers.get("content-type") || "").split(";")[0].trim();
              if (contentType.startsWith("image/") && contentType !== "image/svg+xml") {
                const buf = await imgRes.arrayBuffer();
                if (buf.byteLength > 0 && buf.byteLength <= 3 * 1024 * 1024) {
                  inlineImage = {
                    mimeType: contentType,
                    data: Buffer.from(buf).toString("base64"),
                  };
                }
              }
            }
          }
        } catch {
          // Proceed with templateName/topic if remote preview fetch cannot be attached
        }
      }

      const cacheKey = `${cleanTemplateName.toLowerCase()}__${typeof imageUrl === "string" ? imageUrl.slice(0, 120) : ""}__${cleanTopic.toLowerCase()}__${cleanBoxCount}__${inlineImage ? inlineImage.data.slice(0, 48) : "noimg"}`;
      if (!forceRefresh) {
        const cached = aiCaptionSuggestCache.get(cacheKey);
        if (cached) {
          return res.json({ success: true, ...cached, cached: true });
        }
      }

      const { ai, Type, ThinkingLevel } = await getGeminiClient();

      const promptLines = [
        "Generate 4 distinct, witty, internet-savvy meme caption ideas tailored specifically to this meme template.",
        cleanTemplateName ? `Template name: "${cleanTemplateName}"` : "Template name: Custom uploaded template",
        `Typical caption slots/boxes: ${cleanBoxCount}`,
        cleanTopic
          ? `User topic or context to riff on: "${cleanTopic}"`
          : "Pick universally relatable, clever, modern humor (tech/work/everyday life/internet culture) that fits this exact visual format.",
        forceRefresh ? "Generate fresh jokes completely different from standard clichés." : "",
      ].filter(Boolean);

      const parts: any[] = [];
      if (inlineImage) {
        parts.push({ inlineData: inlineImage });
      }
      parts.push({ text: promptLines.join("\n") });

      const { result: response, modelUsed, usedBackupModel } =
        await callGeminiWithRetryAndBackup((model) =>
          ai.models.generateContent({
            model,
            contents: { parts },
            config: {
              systemInstruction:
                "You are a sharp meme writer. Inspect the meme image (facial expressions, panels, visual contrast, classic meme format) and write punchy, hilarious, concise captions. Keep topText and bottomText short and readable on a meme canvas (under ~8 words per line). When a meme naturally fits a single caption, put it in topText and leave bottomText as an empty string.",
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  templateObservation: {
                    type: Type.STRING,
                    description: "Short 1-sentence read of the template vibe or comedic setup.",
                  },
                  suggestions: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        angle: {
                          type: Type.STRING,
                          description: "Short 1-3 word vibe label (e.g. 'Tech Work', 'Monday Mood', 'Plot Twist').",
                        },
                        topText: {
                          type: Type.STRING,
                          description: "Top caption text (concise, punchy).",
                        },
                        bottomText: {
                          type: Type.STRING,
                          description: "Bottom caption text or empty string if 1-panel caption.",
                        },
                      },
                      required: ["angle", "topText", "bottomText"],
                    },
                  },
                },
                required: ["templateObservation", "suggestions"],
              },
            },
          })
        );

      const parsed = JSON.parse((response.text ?? "{}").trim());
      const suggestions = Array.isArray(parsed.suggestions)
        ? parsed.suggestions
            .slice(0, 4)
            .map((s: any) => ({
              angle: String(s?.angle || "Witty"),
              topText: String(s?.topText || "").trim(),
              bottomText: String(s?.bottomText || "").trim(),
            }))
            .filter((s: any) => s.topText || s.bottomText)
        : [];

      const resultPayload = {
        templateObservation: String(parsed.templateObservation || ""),
        suggestions,
        usedImageAnalysis: Boolean(inlineImage),
        modelUsed,
        usedBackupModel,
      };

      if (suggestions.length > 0) {
        aiCaptionSuggestCache.set(cacheKey, resultPayload);
      }

      return res.json({ success: true, ...resultPayload });
    } catch (error: any) {
      const errMsg = error?.message || String(error) || "Unknown error";
      console.error("Suggest Captions error:", errMsg);
      let userMsg = errMsg;
      if (typeof userMsg === "string" && userMsg.includes("dunning decision")) {
        userMsg =
          "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
      }
      return res.status(500).json({ success: false, error: userMsg });
    }
  });

  app.post("/api/chat-to-meme", aiLimiter, express.json({ limit: '100kb' }), async (req, res) => {
    try {
      const { text } = req.body;
      if (!text || typeof text !== "string") return res.status(400).json({ error: "Text is required" });
      if (text.length > 500) return res.status(400).json({ error: "Text is too long" });

      const normalizedText = text.trim().toLowerCase();
      const cachedResponse = aiChatCache.get(normalizedText);
      if (cachedResponse) {
        return res.json({ success: true, memeDraft: cachedResponse });
      }

      const { ai, Type, ThinkingLevel } = await getGeminiClient();
      const { result: response } = await callGeminiWithRetryAndBackup((model) =>
        ai.models.generateContent({
          model,
          contents: `You are an expert meme creator. The user wants a meme about: ${text}. 
        Provide a concise visual description for an image generator (no text in the image) and the text overlay boxes for the meme canvas. Always provide reasonable x, y positions (assume canvas is 600x600 but keep text within 50-550 bounds, e.g. top and bottom text).
        Make it very funny.`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                backgroundPrompt: {
                  type: Type.STRING,
                  description: "Visual description of the background image for a meme. Emphasize that there should be NO TEXT in the generated image.",
                },
                texts: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      text: { type: Type.STRING, description: "The meme text overlay" },
                      x: { type: Type.NUMBER, description: "X coordinate, typically between 50 and 150 depending on text width" },
                      y: { type: Type.NUMBER, description: "Y coordinate, e.g. 50 for top text, 500 for bottom text" },
                    },
                  },
                },
              },
              required: ["backgroundPrompt", "texts"],
            },
          },
        })
      );

      const jsonStr = response.text?.trim() || "{}";
      const data = JSON.parse(jsonStr);

      aiChatCache.set(normalizedText, data);

      res.json({ success: true, memeDraft: data });
    } catch (error: any) {
      const errMsg = error.message || error.toString() || "Unknown error";
      console.error("AI Chat-to-Meme error:", errMsg, "Body:", req.body);
      let userMsg = errMsg;
      if (typeof userMsg === 'string' && userMsg.includes("dunning decision")) {
        userMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
      }
      res.status(500).json({ success: false, error: userMsg });
    }
  });

  app.post("/api/generate-meme", aiLimiter, express.json({ limit: '100kb' }), async (req, res) => {
    try {
      const { text } = req.body;
      if (!text || typeof text !== "string") return res.status(400).json({ error: "Text is required" });
      if (text.length > 500) return res.status(400).json({ error: "Text is too long" });

      const normalizedText = text.trim().toLowerCase();
      const cachedResponse = aiImageCache.get(normalizedText);
      if (cachedResponse) {
        return res.json({ success: true, imageUrl: cachedResponse });
      }

      const { ai } = await getGeminiClient();
      const { result: response } = await callGeminiWithRetryAndBackup(
        (model) =>
          ai.models.generateContent({
            model,
            contents: {
              parts: [
                {
                  text: `A meme template about: ${text}. High quality, typical meme format, blank ready for text.`,
                },
              ],
            },
            config: {
              imageConfig: {
                aspectRatio: "1:1",
              },
            },
          }),
        { primaryModel: "gemini-3.1-flash-lite-image", backupModel: null, retriesPerModel: 2 }
      );

      let imageUrl = "";
      for (const part of response.candidates?.[0]?.content?.parts || []) {
        if (part.inlineData) {
          imageUrl = `data:${part.inlineData.mimeType || "image/png"};base64,${part.inlineData.data}`;
          break;
        }
      }

      if (imageUrl) {
        aiImageCache.set(normalizedText, imageUrl);
        res.json({ success: true, imageUrl });
      } else {
        res
          .status(500)
          .json({ success: false, error: "Failed to generate image" });
      }
    } catch (error: any) {
      const errMsg = error.message || error.toString() || "Unknown error";
      console.error("AI Generation error:", errMsg, "Body:", req.body);
      let userMsg = errMsg;
      if (typeof userMsg === 'string' && userMsg.includes("dunning decision")) {
        userMsg = "Your Google Cloud billing account is suspended (unpaid balance). Please check your billing settings.";
      }
      res.status(500).json({ success: false, error: userMsg });
    }
  });

  app.post("/api/create-checkout-session", express.json({ limit: '10kb' }), async (req, res) => {
    try {
      const stripe = getStripe();
      const { userId } = req.body;
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        client_reference_id: userId,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: "Memeforge Pro Subscription",
                description: "Unlock premium templates, AI features, and more.",
              },
              unit_amount: 999, // $9.99
              recurring: { interval: "month" },
            },
            quantity: 1,
          },
        ],
        mode: "subscription",
        success_url: `${process.env.APP_URL || "http://localhost:3000"}/profile?payment=success`,
        cancel_url: `${process.env.APP_URL || "http://localhost:3000"}/profile?payment=cancelled`,
      });
      res.json({ id: session.id, url: session.url });
    } catch (error: any) {
      console.error("Stripe error:", error, "Body:", req.body);
      res.status(500).json({ error: "An unexpected error occurred during checkout. Please try again later." });
    }
  });

  app.post("/api/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
    try {
      const stripe = getStripe();
      const sig = req.headers["stripe-signature"];
      if (!sig) return res.status(400).send("No signature");

      const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!endpointSecret) {
        // Fail closed: without the signing secret there is no way to verify
        // the event really came from Stripe, and an unverified checkout
        // event would upgrade any account for free.
        console.error("Webhook signing secret is not set; rejecting webhook.");
        return res.status(500).send("Webhook not configured");
      }
      const event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);

      if (event.type === "checkout.session.completed") {
        const session = event.data.object as any;
        const userId = session.client_reference_id;
        if (userId) {
          // NOTE: this writes with the client SDK from the server, which
          // Firestore rules cannot authenticate. Production needs the Firebase
          // Admin SDK with a service account for this upgrade write; failures
          // surface as a 500 (outer catch) so Stripe retries and the failure
          // stays visible instead of silently dropping the upgrade.
          const { db } = await import("./src/lib/firebase");
          if (db && db.app.options.projectId !== "MOCK") {
            const { doc, updateDoc } = await import("firebase/firestore");
            await updateDoc(doc(db, "users", userId), {
              isPro: true
            });
            console.log(`Successfully upgraded user ${userId} to Pro`);
          }
        }
      }

      res.json({ received: true });
    } catch (err: any) {
      console.error("Webhook error:", err.message);
      res.status(400).send(`Webhook Error: ${err.message}`);
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Never serve the server bundle or source maps as static downloads.
    app.use((req, res, next) => {
      if (req.path === "/server.cjs" || req.path.endsWith(".map")) return res.status(404).end();
      next();
    });
    app.use(
      express.static(__dirname, {
        setHeaders: (res, path) => {
          if (path.includes("/assets/")) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            res.setHeader("Cache-Control", "public, max-age=3600");
          }
        },
      })
    );
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Warm up template catalog & trends in the background after listening
    void fetchImgflipCatalog().catch(() => {});
    void fetchTrendingSearchTerms().catch(() => {});
  });
}

startServer();
