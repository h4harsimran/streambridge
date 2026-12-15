/**
 * StreamBridge – Emby → Stremio addon
 * Full Express server with parameterised manifest + stream routes
 * User data is embedded in the URL path as a base64-url string.
 */

const crypto       = require("crypto");
const express      = require("express");
const path         = require("path");
const cors         = require("cors");
const { rateLimit } = require("express-rate-limit");
const axios        = require("axios");
const netguard     = require("./lib/netguard");
const embyClient   = require("./lib/embyClient");
const { shouldFilterStream, buildBingeGroup } = require("./lib/commonClient");
const { redactSecrets } = require("./lib/redact");
const { version } = require("./package.json");
// JELLYFIN: Jellyfin client import commented out for future Jellyfin support
// const jellyfinClient = require("./lib/jellyfinClient");
require("dotenv").config();

// ──────────────────────────────────────────────────────────────────────────
// Helper: build a naked manifest (no user-specific data yet)
// ──────────────────────────────────────────────────────────────────────────
function baseManifest (req = null) {
  const rawHost = req && typeof req.get === "function"
    ? (req.get("x-forwarded-host") || req.get("host") || "")
    : "";
  const host = rawHost.split(",")[0].trim();
  const proto = (req?.protocol || "https").split(",")[0].trim();
  const logoUrl = (host && host.includes(".")) ? `${proto}://${host}/logo.svg` : "/logo.svg";
  const idPrefixes = ["tt", "imdb:", "tmdb:", "tvdb:", "anidb:"];

  return {
    id      : "org.streambridge.embyresolver",
    version,
    name    : "StreamBridge",
    description:
      "Stream media from your Emby server using IMDb/TMDB/Tvdb/Anidb IDs.",
    logo    : logoUrl,
    icon    : logoUrl,
    catalogs : [],
    resources: [
      { name: "stream",
        types: ["movie", "series"],
        idPrefixes },
      { name: "player",
        types: ["movie", "series"],
        idPrefixes },
      { name: "library",
        types: ["movie", "series"],
        idPrefixes }
    ],
    types: ["movie", "series"],
    behaviorHints: { configurable: true, configurationRequired: true },
    config: [
      { key: "serverUrl",   type: "text", title: "Server URL (Emby)",  required: true },
      { key: "userId",      type: "text", title: "User ID",     required: true },
      { key: "accessToken", type: "text", title: "Access Token", required: true }
    ]
  };
}

// ──────────────────────────────────────────────────────────────────────────
// Helper: decode the cfg string into an object with strict validation + defaults
// ──────────────────────────────────────────────────────────────────────────
function decodeCfg(str) {
  if (!str || typeof str !== "string") {
    throw new Error("Invalid config: empty config string");
  }

  const cfg = JSON.parse(Buffer.from(str, "base64url").toString("utf8"));
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error("Invalid config: payload must be a JSON object");
  }

  if (typeof cfg.serverUrl !== "string" || !cfg.serverUrl.trim()) {
    throw new Error("Invalid config: serverUrl must be a non-empty string");
  }
  cfg.serverUrl = cfg.serverUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cfg.serverUrl)) {
    throw new Error("Invalid config: serverUrl must start with http:// or https://");
  }

  if (typeof cfg.userId !== "string" || !cfg.userId.trim()) {
    throw new Error("Invalid config: userId must be a non-empty string");
  }
  cfg.userId = cfg.userId.trim();

  if (typeof cfg.accessToken !== "string" || !cfg.accessToken.trim()) {
    throw new Error("Invalid config: accessToken must be a non-empty string");
  }
  cfg.accessToken = cfg.accessToken.trim();

  // Type-safe coercion of optional fields with backward-compatible defaults
  // Optional per-install ID, so the same server can be added to Stremio more than once
  // (or several servers added) without one install replacing another.
  if (typeof cfg.instanceId !== "string" || !/^[a-z0-9]{8,32}$/.test(cfg.instanceId)) {
    delete cfg.instanceId;
  }

  cfg.serverType = ["emby", "jellyfin"].includes(cfg.serverType) ? cfg.serverType : "emby";
  cfg.showServerName = cfg.showServerName === true;
  cfg.streamName = (typeof cfg.streamName === "string" && cfg.streamName.trim())
    ? cfg.streamName.trim()
    : (cfg.serverType === "jellyfin" ? "Jellyfin" : "Emby");

  cfg.hideStreamTypes = Array.isArray(cfg.hideStreamTypes)
    ? cfg.hideStreamTypes.filter(v => typeof v === "string")
    : [];

  if (cfg.includeSubtitles !== undefined && typeof cfg.includeSubtitles !== "boolean") {
    cfg.includeSubtitles = true;
  }

  cfg.syncPlayback = cfg.syncPlayback !== false;
  cfg.syncWatched = cfg.syncWatched !== false;
  cfg.syncFavorites = cfg.syncFavorites === true;
  cfg.syncPlaylist = cfg.syncPlaylist === true;
  cfg.playlistMode = cfg.playlistMode === "existing" ? "existing" : "separate";
  cfg.moviePlaylistName = (typeof cfg.moviePlaylistName === "string" && cfg.moviePlaylistName.trim())
    ? cfg.moviePlaylistName.trim()
    : "Stremio Movies";
  cfg.seriesPlaylistName = (typeof cfg.seriesPlaylistName === "string" && cfg.seriesPlaylistName.trim())
    ? cfg.seriesPlaylistName.trim()
    : "Stremio Shows";
  cfg.moviePlaylistId = typeof cfg.moviePlaylistId === "string" ? cfg.moviePlaylistId.trim() : "";
  cfg.seriesPlaylistId = typeof cfg.seriesPlaylistId === "string" ? cfg.seriesPlaylistId.trim() : "";

  if (typeof cfg.deviceId === "string" && cfg.deviceId.trim()) {
    cfg.deviceId = cfg.deviceId.trim();
  } else {
    delete cfg.deviceId;
  }

  return cfg;
}

/**
 * Validates and normalizes serverUrl, userId, and accessToken from an API request body.
 * @param {object} body
 * @returns {{ normalizedUrl: string, userId: string, accessToken: string } | { err: string }}
 */
function validateEmbyCreds(body) {
  const serverUrl   = typeof body?.serverUrl === "string" ? body.serverUrl.trim() : "";
  const userId      = typeof body?.userId === "string" ? body.userId.trim() : "";
  const accessToken = typeof body?.accessToken === "string" ? body.accessToken.trim() : "";

  if (!serverUrl || !userId || !accessToken) {
    return { err: "serverUrl, userId, and accessToken are required" };
  }

  const normalizedUrl = serverUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(normalizedUrl)) {
    return { err: "URL must start with http:// or https://" };
  }

  return { normalizedUrl, userId, accessToken };
}

/**
 * Reads TRUST_PROXY, Express's "trust proxy" setting, which decides the client
 * IP the rate limiters key on. Default 1: one reverse proxy in front.
 * Behind a CDN plus a reverse proxy (Cloudflare then nginx or Traefik), set it
 * to 2, or every user arriving through the same CDN edge shares one limit.
 * Accepts a hop count (0 to 5), "false", or a comma-separated list of trusted
 * addresses and subnets (Express also accepts loopback, linklocal and
 * uniquelocal). "true" is refused: it trusts the leftmost X-Forwarded-For
 * entry, which any client can set, so the limits could be bypassed.
 * @param {string|undefined} [raw=process.env.TRUST_PROXY]
 * @returns {number|boolean|string}
 */
const MAX_TRUST_PROXY_HOPS = 5;

function trustProxySetting(raw = process.env.TRUST_PROXY) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return 1;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    // A hop count past the real chain trusts client-written entries, which is
    // as bad as "true". Real deployments sit behind one to three proxies.
    if (hops > MAX_TRUST_PROXY_HOPS) {
      throw new Error(`TRUST_PROXY=${value} is more hops than any real proxy chain; use 1 to ${MAX_TRUST_PROXY_HOPS}`);
    }
    return hops;
  }
  if (value.toLowerCase() === "false") return false;
  if (value.toLowerCase() === "true") {
    throw new Error("TRUST_PROXY=true would let any client choose its own IP; set a hop count instead");
  }
  return value;
}

/**
 * Creates the configured Express application without binding a network port.
 * @param {object} [options={}]
 * @param {object} [options.embyClient] - Optional Emby client override for testing.
 * @returns {import("express").Express}
 */
function createApp(options = {}) {
  const client = options.embyClient || embyClient;
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", trustProxySetting());

  app.use(cors());
  app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

  const embyAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { err: "Too many attempts. Try again later." },
    standardHeaders: true,
    legacyHeaders: false
  });

  const embyUtilityLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { err: "Too many requests. Try again later." },
    standardHeaders: true,
    legacyHeaders: false
  });

  app.use(express.json({ limit: "2kb" }));

  app.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ status: "ok", version });
  });

  app.post("/api/get-emby-tokens", embyAuthLimiter, async (req, res) => {
    const serverUrl = typeof req.body?.serverUrl === "string" ? req.body.serverUrl.trim() : "";
    const username  = typeof req.body?.username === "string" ? req.body.username : "";
    const password  = typeof req.body?.password === "string" ? req.body.password : "";

    if (!serverUrl || !username) {
      return res.status(400).json({ err: "serverUrl and username are required" });
    }

    const normalizedUrl = serverUrl.replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(normalizedUrl)) {
      return res.status(400).json({ err: "URL must start with http:// or https://" });
    }

    const authUrl = `${normalizedUrl}/Users/AuthenticateByName`;
    const deviceId = "streambridge-" + crypto.createHash("sha256").update(username.trim().toLowerCase()).digest("hex").slice(0, 12);
    try {
      const ax = await axios({
        method: "POST",
        url: authUrl,
        headers: {
          "Content-Type": "application/json",
          "X-Emby-Authorization": `MediaBrowser Client="StreamBridge", Device="Stremio", DeviceId="${deviceId}", Version="${version}"`
        },
        data: { Username: username, Pw: password || "" },
        timeout: 5000,
        httpAgent: embyClient.httpAgent,
        httpsAgent: embyClient.httpsAgent,
        proxy: netguard.proxySetting(),
        validateStatus: () => true
      });

      if (ax.status !== 200) {
        const msg = ax.data?.Message || ax.data?.message || `HTTP ${ax.status}`;
        return res.status(400).json({ err: redactSecrets(msg, [normalizedUrl, password]) });
      }

      const data = ax.data;
      const userId = data?.User?.Id;
      const accessToken = data?.AccessToken;
      const serverId = data?.ServerId;

      if (!userId || !accessToken) {
        return res.status(502).json({ err: "Invalid response from server" });
      }

      return res.json({
        Id: userId,
        AccessToken: accessToken,
        ServerId: serverId != null ? serverId : undefined,
        DeviceId: deviceId
      });
    } catch (e) {
      const msg = e?.response?.data?.Message || e?.response?.data?.message || e?.code || e?.message || "Request failed";
      return res.status(502).json({ err: redactSecrets(msg, [normalizedUrl, password]) });
    }
  });

  app.post("/api/test-emby-connection", embyUtilityLimiter, async (req, res) => {
    const creds = validateEmbyCreds(req.body);
    if (creds.err) {
      return res.status(400).json({ ok: false, err: creds.err });
    }

    const { normalizedUrl, userId, accessToken } = creds;
    const [userSettled, infoSettled] = await Promise.allSettled([
      axios({
        method: "GET",
        url: `${normalizedUrl}/Users/${encodeURIComponent(userId)}`,
        headers: { "X-Emby-Token": accessToken },
        timeout: 8000,
        httpAgent: embyClient.httpAgent,
        httpsAgent: embyClient.httpsAgent,
        proxy: netguard.proxySetting(),
        validateStatus: () => true
      }),
      axios({
        method: "GET",
        url: `${normalizedUrl}/System/Info/Public`,
        timeout: 5000,
        httpAgent: embyClient.httpAgent,
        httpsAgent: embyClient.httpsAgent,
        proxy: netguard.proxySetting(),
        validateStatus: () => true
      })
    ]);

    if (userSettled.status === "rejected") {
      const e = userSettled.reason;
      const msg = e?.response?.data?.Message || e?.response?.data?.message || e?.code || e?.message || "Connection failed";
      return res.status(502).json({ ok: false, err: redactSecrets(msg, [normalizedUrl, accessToken]) });
    }

    const userRes = userSettled.value;
    const userData = userRes?.data;
    if (userRes.status !== 200 || !userData?.Id) {
      const msg = userData?.Message || userData?.message || (userRes.status !== 200 ? `HTTP ${userRes.status}` : "Invalid user response");
      return res.status(400).json({ ok: false, err: redactSecrets(msg, [normalizedUrl, accessToken]) });
    }

    const infoData = (infoSettled.status === "fulfilled" && infoSettled.value?.status === 200)
      ? infoSettled.value.data
      : null;

    return res.json({
      ok: true,
      userName: userData.Name || undefined,
      serverName: infoData?.ServerName || undefined,
      serverVersion: infoData?.Version || undefined
    });
  });

  app.post("/api/get-emby-playlists", embyUtilityLimiter, async (req, res) => {
    const creds = validateEmbyCreds(req.body);
    if (creds.err) {
      return res.status(400).json({ err: creds.err });
    }

    const { normalizedUrl, userId, accessToken } = creds;
    try {
      const ax = await axios({
        method: "GET",
        url: `${normalizedUrl}/Users/${encodeURIComponent(userId)}/Items`,
        params: {
          IncludeItemTypes: "Playlist",
          Recursive: true
        },
        headers: {
          "X-Emby-Token": accessToken
        },
        timeout: 8000,
        httpAgent: embyClient.httpAgent,
        httpsAgent: embyClient.httpsAgent,
        proxy: netguard.proxySetting()
      });

      const items = ax.data?.Items || [];
      const playlists = items.map(p => ({
        id: String(p.Id),
        name: p.Name
      }));

      return res.json({ playlists });
    } catch (e) {
      const msg = e?.response?.data?.Message || e?.response?.data?.message || e?.message || "Failed to fetch playlists";
      return res.status(e?.response?.status || 502).json({ err: redactSecrets(msg, [normalizedUrl, accessToken]) });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Parameterised MANIFEST route  →  /<cfg>/manifest.json (+ UHF App doubled path)
  // ──────────────────────────────────────────────────────────────────────────
  app.get(["/:cfg/manifest.json", "/:cfg/manifest.json/manifest.json"], (req, res) => {
    const cfgString = req.params.cfg;
    let cfg;
    try {
      cfg = decodeCfg(cfgString);
    } catch (err) {
      return res.status(400).json({ err: "Bad config in URL", details: err.message });
    }

    const mf = baseManifest(req);

    if (!mf) {
      return res.status(500).json({ err: "Server error: Failed to generate base manifest object." });
    }

    // Configs made before instanceId existed keep their original ID, so existing installs are untouched.
    mf.id += "." + (cfg.instanceId || cfgString.slice(0, 8));

    // Conditionally show clean hostname based on config (defaults to false)
    if (cfg.showServerName === true) {
      let serverHostname = "Unknown Server";
      if (cfg && cfg.serverUrl) {
        try {
          serverHostname = new URL(cfg.serverUrl).hostname || cfg.serverUrl.replace(/^https?:\/\//, "");
        } catch {
          serverHostname = cfg.serverUrl.replace(/^https?:\/\//, "");
        }
      }
      mf.name += ` (${serverHostname})`;
    }
    mf.behaviorHints.configurationRequired = false;

    res.set("Cache-Control", "private, max-age=300");
    res.json(mf);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // STREAM route  →  /<cfg>/stream/<type>/<id>.json
  // ──────────────────────────────────────────────────────────────────────────
  app.get("/:cfg/stream/:type/:id.json", async (req, res) => {
    let cfg;
    try {
      cfg = decodeCfg(req.params.cfg);
    } catch {
      res.set("Cache-Control", "no-store");
      return res.json({ streams: [] });
    }

    const { type, id } = req.params;
    if (!["movie", "series"].includes(type) || !cfg.serverUrl || !cfg.userId || !cfg.accessToken) {
      res.set("Cache-Control", "no-store");
      return res.json({ streams: [] });
    }

    try {
      const raw = await client.getStream(id, cfg);
      const streamName = cfg.streamName || (cfg.serverType === "jellyfin" ? "Jellyfin" : "Emby");
      const hideStreamTypes = cfg.hideStreamTypes || [];

      const streams = (raw || [])
        .filter(s => s.directPlayUrl)
        .filter(s => !shouldFilterStream(s, hideStreamTypes))
        .map(s => {
          const behaviorHints = {
            filename: s.mediaInfo?.filename ?? undefined,
            videoSize: (typeof s.mediaInfo?.size === "number" && s.mediaInfo.size > 0) ? s.mediaInfo.size : undefined,
            notWebReady: true,
            bingeGroup: buildBingeGroup(streamName, s.mediaInfo)
          };

          return {
            name: streamName,
            description: s.streamDescription || s.qualityTitle || "Direct Play",
            url: s.directPlayUrl,
            behaviorHints: behaviorHints,
            subtitles: (cfg.includeSubtitles === false) ? [] : (s.subtitles || [])
          };
        });

      if (streams.length > 0) {
        res.set("Cache-Control", "private, max-age=120");
      } else {
        res.set("Cache-Control", "no-store");
      }

      res.json({ streams });
    } catch {
      res.set("Cache-Control", "no-store");
      res.json({ streams: [] });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // PLAYER route  →  /:cfg/player/:type/:videoID/:extraArgs.json
  // ──────────────────────────────────────────────────────────────────────────
  app.get(["/:cfg/player/:type/:videoID/:extraArgs.json", "/:cfg/player/:type/:videoID.json"], async (req, res) => {
    res.set("Cache-Control", "no-store");

    let cfg;
    try {
      cfg = decodeCfg(req.params.cfg);
    } catch {
      return res.json({ success: false });
    }

    const { videoID, extraArgs, type } = req.params;
    if (!cfg.serverUrl || !cfg.userId || !cfg.accessToken || !videoID) {
      return res.json({ success: false });
    }

    try {
      const result = await client.handlePlayerEvent(videoID, extraArgs || "", cfg, type);
      res.json(result || { success: true });
    } catch {
      res.json({ success: false });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // LIBRARY route  →  /:cfg/library/:type/:id/:extraArgs.json
  // ──────────────────────────────────────────────────────────────────────────
  app.get(["/:cfg/library/:type/:id/:extraArgs.json", "/:cfg/library/:type/:id.json"], async (req, res) => {
    res.set("Cache-Control", "no-store");

    let cfg;
    try {
      cfg = decodeCfg(req.params.cfg);
    } catch {
      return res.json({ success: false });
    }

    const { id, extraArgs, type } = req.params;
    if (!cfg.serverUrl || !cfg.userId || !cfg.accessToken || !id) {
      return res.json({ success: false });
    }

    try {
      const result = await client.handleLibraryEvent(id, extraArgs || "", cfg, type);
      res.json(result || { success: true });
    } catch {
      res.json({ success: false });
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // FALLBACK manifest for users who hit /manifest.json with no cfg
  // ──────────────────────────────────────────────────────────────────────────
  app.get("/manifest.json", (req, res) => {
    const mf = baseManifest(req);
    if (!mf) {
      return res.status(500).json({ err: "Server error: Failed to generate base manifest object." });
    }
    res.set("Cache-Control", "public, max-age=300");
    res.json(mf);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // CONFIGURE routes  →  / & /configure
  // ──────────────────────────────────────────────────────────────────────────
  app.get("/", (_req, res) => res.redirect(302, "/configure"));

  app.get("/configure", (_req, res) =>
    res.sendFile(path.join(__dirname, "public", "configure.html")));

  app.get("/:cfg/configure", (_req, res) => {
    res.sendFile(path.join(__dirname, "public", "configure.html"));
  });

  return app;
}

// ──────────────────────────────────────────────────────────────────────────
// Start the server (guarded for programmatic imports / testing)
// ──────────────────────────────────────────────────────────────────────────
function startServer() {
  const port = process.env.PORT || 7000;
  const app = createApp();
  const server = app.listen(port, () =>
    console.log(`🚀  StreamBridge up at http://localhost:${port}/<cfg>/manifest.json`)
  );

  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => {
      embyClient.closeHttpAgents();
      process.exit(0);
    });
    setTimeout(() => {
      embyClient.closeHttpAgents();
      process.exit(1);
    }, 5000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  createApp,
  startServer,
  baseManifest,
  decodeCfg,
  trustProxySetting
};
