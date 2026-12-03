/**
 * StreamBridge – Emby → Stremio addon
 * Full Express server with parameterised manifest + stream routes
 * User data is embedded in the URL path as a base64-url string.
 */

const crypto       = require("crypto");
const express      = require("express");
const path         = require("path");
const cors         = require("cors");
const rateLimit    = require("express-rate-limit");
const axios        = require("axios");
const embyClient   = require("./lib/embyClient");
const { shouldFilterStream } = require("./lib/commonClient");
// const { redactServerUrl } = require("./lib/redact");
const { version } = require("./package.json");
// JELLYFIN: Jellyfin client import commented out for future Jellyfin support
// const jellyfinClient = require("./lib/jellyfinClient");
require("dotenv").config();

const PORT = process.env.PORT || 7000;
const app  = express();
app.set("trust proxy", 1);

app.use(cors());
app.use(express.static(path.join(__dirname, "public")));

const embyAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { err: "Too many attempts. Try again later." },
  standardHeaders: true,
  legacyHeaders: false
});

app.use(express.json({ limit: "2kb" }));

app.post("/api/get-emby-tokens", embyAuthLimiter, async (req, res) => {
  const serverUrl = typeof req.body?.serverUrl === "string" ? req.body.serverUrl.trim() : "";
  const username  = typeof req.body?.username === "string" ? req.body.username : "";
  const password  = typeof req.body?.password === "string" ? req.body.password : "";

  if (!serverUrl || !username) {
    return res.status(400).json({ err: "serverUrl and username are required" });
  }

  const normalizedUrl = serverUrl.replace(/\/+$/, "");
  if (!normalizedUrl.startsWith("http://") && !normalizedUrl.startsWith("https://")) {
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
      validateStatus: () => true
    });

    if (ax.status !== 200) {
      const msg = ax.data?.Message || ax.data?.message || `HTTP ${ax.status}`;
      return res.status(400).json({ err: msg });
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
    return res.status(502).json({ err: String(msg) });
  }
});

app.post("/api/get-emby-playlists", embyAuthLimiter, async (req, res) => {
  const serverUrl   = typeof req.body?.serverUrl === "string" ? req.body.serverUrl.trim() : "";
  const userId      = typeof req.body?.userId === "string" ? req.body.userId.trim() : "";
  const accessToken = typeof req.body?.accessToken === "string" ? req.body.accessToken.trim() : "";

  if (!serverUrl || !userId || !accessToken) {
    return res.status(400).json({ err: "serverUrl, userId, and accessToken are required" });
  }

  const normalizedUrl = serverUrl.replace(/\/+$/, "");
  if (!normalizedUrl.startsWith("http://") && !normalizedUrl.startsWith("https://")) {
    return res.status(400).json({ err: "URL must start with http:// or https://" });
  }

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
      timeout: 8000
    });

    const items = ax.data?.Items || [];
    const playlists = items.map(p => ({
      id: String(p.Id),
      name: p.Name
    }));

    return res.json({ playlists });
  } catch (e) {
    const msg = e?.response?.data?.Message || e?.response?.data?.message || e?.message || "Failed to fetch playlists";
    return res.status(e?.response?.status || 502).json({ err: String(msg) });
  }
});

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
    name    : "StreamBridge: Emby to Stremio",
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

// ──────────────────────────────────────────────────────────────────────────
// Parameterised MANIFEST route  →  /<cfg>/manifest.json (+ UHF App doubled path)
//     <cfg> is a base64-url-encoded JSON blob with {serverUrl,userId,accessToken}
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

  mf.id += "." + cfgString.slice(0, 8); 

  // Conditionally show server name based on config (defaults to false - server name hidden by default)
  if (cfg.showServerName === true) {
    const serverHostname = (cfg && cfg.serverUrl) ? cfg.serverUrl.replace(/^https?:\/\//, "") : "Unknown Server";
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
    // JELLYFIN: Always use Emby client - Jellyfin support commented out for future
    // Select the appropriate client based on serverType (defaults to 'emby' for backward compatibility)
    // const client = cfg.serverType === 'jellyfin' ? jellyfinClient : embyClient;
    const client = embyClient;
    const raw = await client.getStream(id, cfg);
    
    // Get custom stream name from config (defaults based on server type)
    const streamName = cfg.streamName || (cfg.serverType === 'jellyfin' ? 'Jellyfin' : 'Emby');
    
    // Get hideStreamTypes from config (defaults to empty array for backward compatibility)
    const hideStreamTypes = cfg.hideStreamTypes || [];
         
    const streams = (raw || [])
      .filter(s => s.directPlayUrl)
      .filter(s => !shouldFilterStream(s, hideStreamTypes)) // Filter based on user preferences
      .map(s => {
        // Build behaviorHints with enriched data
        const behaviorHints = {
          filename: s.mediaInfo?.filename ?? undefined,
          videoSize: (typeof s.mediaInfo?.size === "number" && s.mediaInfo.size > 0) ? s.mediaInfo.size : undefined,
          notWebReady: true, // Default to true for safety
          bingeGroup: `${streamName}-${(s.qualityTitle || "Direct Play").trim()}` // Same stream name+quality = consistent auto-play across episodes
        };
        
        return {
          name: streamName, // Use custom stream name from config
          description: s.streamDescription || s.qualityTitle || "Direct Play", // Full detailed technical information
          url: s.directPlayUrl,
          behaviorHints: behaviorHints,
          subtitles: (cfg.includeSubtitles === false) ? [] : (s.subtitles || []) // Include subtitles unless user opted out
        };
      });
    // Set cache based on whether streams were found (private ensures intermediate proxies never cache responses containing user API keys)
    if (streams.length > 0) {
      res.set('Cache-Control', 'private, max-age=120');  // Cache for 2 minutes when streams exist
    } else {
      res.set('Cache-Control', 'no-store');  // Don't cache empty results
    }

    res.json({ streams });
  } catch {
    res.set('Cache-Control', 'no-store');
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
    const result = await embyClient.handlePlayerEvent(videoID, extraArgs || "", cfg, type);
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
    const result = await embyClient.handleLibraryEvent(id, extraArgs || "", cfg, type);
    res.json(result || { success: true });
  } catch {
    res.json({ success: false });
  }
});

// ──────────────────────────────────────────────────────────────────────────
// FALLBACK manifest for users who hit /manifest.json with no cfg
//     (Stremio will show its built-in config form)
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
// CONFIGURE route  →  / & /configure
// ──────────────────────────────────────────────────────────────────────────
app.get("/", (_req, res) => res.redirect(302, "/configure"));

app.get("/configure", (_req, res) =>
  res.sendFile(path.join(__dirname, "public", "configure.html")));

app.get("/:cfg/configure", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "configure.html"));
});
// ──────────────────────────────────────────────────────────────────────────
// Start the server
// ──────────────────────────────────────────────────────────────────────────
app.listen(PORT, () =>
  console.log(`🚀  StreamBridge up at http://localhost:${PORT}/<cfg>/manifest.json`)
);
