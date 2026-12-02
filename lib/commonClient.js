const path = require("path");

// --- Constants ---
const ITEM_TYPE_MOVIE = 'Movie';
const ITEM_TYPE_EPISODE = 'Episode';
const ITEM_TYPE_SERIES = 'Series';
const DEFAULT_FIELDS = "ProviderIds,Name,MediaSources,Path,Id,IndexNumber,ParentIndexNumber,Type"; // Consolidated fields

// Codec to file format mapping for text subtitles
const CODEC_FORMAT_MAP = {
  'subrip': 'srt',
  'srt': 'srt',
  'webvtt': 'vtt',
  'vtt': 'vtt',
  'ass': 'ass',
  'ssa': 'ssa',
  'smi': 'smi',
  'sami': 'smi',
  'mov_text': 'srt',
  'tx3g': 'srt',
  'subviewer': 'srt',
  'microdvd': 'srt'
};

// Bitmap subtitle codecs that Emby cannot serve as text subtitle files
const BITMAP_SUBTITLE_CODECS = new Set([
  'pgssub',
  'pgs',
  'hdmv_pgs_subtitle',
  'dvdsub',
  'dvd_subtitle',
  'dvbsub',
  'dvb_subtitle',
  'vobsub',
  'xsub'
]);

// --- Helper Functions ---

/**
 * Checks if provider IDs match the given IMDb, TMDb, TVDB, or AniDB IDs (case-insensitive keys).
 * Works for both Emby and Jellyfin.
 * @param {object} providerIds - The ProviderIds object from Emby/Jellyfin.
 * @param {string|null} imdbIdToMatch - The IMDb ID (e.g., "tt1234567").
 * @param {string|null} tmdbIdToMatch - The TMDb ID (as a string).
 * @param {string|null} tvdbIdToMatch - The TVDB ID (as a string).
 * @param {string|null} anidbIdToMatch - The AniDB ID (as a string).
 * @returns {boolean} True if a match is found, false otherwise.
 */
function _isMatchingProviderId(providerIds, imdbIdToMatch, tmdbIdToMatch, tvdbIdToMatch, anidbIdToMatch) {
    if (!providerIds || typeof providerIds !== 'object') return false;

    const normalized = {};
    for (const [k, v] of Object.entries(providerIds)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
            normalized[k.toLowerCase()] = String(v).trim();
        }
    }

    // Check IMDb (case-insensitive and numeric format)
    if (imdbIdToMatch) {
        const targetImdb = String(imdbIdToMatch).trim().toLowerCase();
        const numericImdb = targetImdb.replace(/^tt/, '');
        const foundImdb = (normalized.imdb || '').toLowerCase();
        if (foundImdb && (foundImdb === targetImdb || (numericImdb && foundImdb === numericImdb))) {
            return true;
        }
    }

    // Check TMDb (case-insensitive key and trimmed string comparison)
    if (tmdbIdToMatch && normalized.tmdb === String(tmdbIdToMatch).trim()) {
        return true;
    }

    // Check TVDB (case-insensitive key and trimmed string comparison)
    if (tvdbIdToMatch && normalized.tvdb === String(tvdbIdToMatch).trim()) {
        return true;
    }

    // Check AniDB (case-insensitive key and trimmed string comparison)
    if (anidbIdToMatch && normalized.anidb === String(anidbIdToMatch).trim()) {
        return true;
    }

    return false;
}

/**
 * Parses a Stremio-style ID (e.g., "tt12345", "tmdb:12345", "tmdb:12345:1:2", "tt12345:1:2")
 * into its components.
 * @param {string} idOrExternalId - The input ID string.
 * @param {string|null} [typeHint=null] - Optional Stremio type ('movie', 'series', 'tv').
 * @returns {object|null} An object containing parsed info { baseId, itemType, seasonNumber, episodeNumber, imdbId, tmdbId, tvdbId, anidbId } or null if format is invalid.
 */
function parseMediaId(idOrExternalId, typeHint = null) {
    if (!idOrExternalId || typeof idOrExternalId !== 'string') return null;

    let decoded = idOrExternalId.trim();
    try {
        decoded = decodeURIComponent(decoded);
    } catch {
        // Keep trimmed input if malformed percent encoding
    }
    if (!decoded) return null;

    const parts = decoded.split(':');
    let basePart = parts[0];
    let itemType = (typeHint === 'series' || typeHint === 'tv') ? ITEM_TYPE_SERIES : ITEM_TYPE_MOVIE; // Default to Movie unless typeHint indicates series
    let seasonNumber = null;
    let episodeNumber = null;

    const parseEpisodePair = (sStr, eStr) => {
        if (!/^\d+$/.test(sStr) || !/^\d+$/.test(eStr)) return null;
        const s = parseInt(sStr, 10);
        const e = parseInt(eStr, 10);
        if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < 0) return null;
        return { s, e };
    };

    if (parts.length === 4) {
        // prefix:id:season:episode (e.g., tmdb:108545:1:2 or imdb:tt13016388:1:2)
        const prefix = parts[0].toLowerCase();
        const idVal = parts[1];
        if (!idVal || !['imdb', 'tmdb', 'tvdb', 'anidb'].includes(prefix)) return null;
        const se = parseEpisodePair(parts[2], parts[3]);
        if (!se) return null;
        itemType = ITEM_TYPE_EPISODE;
        seasonNumber = se.s;
        episodeNumber = se.e;
        basePart = `${prefix}:${idVal}`;
    } else if (parts.length === 3) {
        // baseId:season:episode (e.g., tt13016388:1:2 or tmdb108545:1:2)
        const se = parseEpisodePair(parts[1], parts[2]);
        if (!se) return null;
        itemType = ITEM_TYPE_EPISODE;
        seasonNumber = se.s;
        episodeNumber = se.e;
        basePart = parts[0];
    } else if (parts.length === 2) {
        // prefix:id (e.g., tmdb:108545 or imdb:tt13016388)
        const prefix = parts[0].toLowerCase();
        const idVal = parts[1];
        if (!idVal || !['imdb', 'tmdb', 'tvdb', 'anidb'].includes(prefix)) return null;
        basePart = `${prefix}:${idVal}`;
    } else if (parts.length !== 1) {
        return null; // Unexpected format
    }

    let baseId = '';
    let imdbId = null;
    let tmdbId = null;
    let tvdbId = null;
    let anidbId = null;

    const colonIdx = basePart.indexOf(':');
    if (colonIdx !== -1) {
        const prefix = basePart.slice(0, colonIdx).toLowerCase();
        const idVal = basePart.slice(colonIdx + 1).trim();
        if (!idVal) return null;

        if (prefix === 'imdb') {
            const normalizedImdb = /^tt\d+$/i.test(idVal)
                ? idVal.toLowerCase()
                : (/^\d+$/.test(idVal) ? `tt${idVal}` : null);
            if (!normalizedImdb) return null;
            imdbId = normalizedImdb;
            baseId = normalizedImdb;
        } else if (prefix === 'tmdb' && /^\d+$/.test(idVal)) {
            tmdbId = idVal;
            baseId = `tmdb${idVal}`;
        } else if (prefix === 'tvdb' && /^\d+$/.test(idVal)) {
            tvdbId = idVal;
            baseId = `tvdb${idVal}`;
        } else if (prefix === 'anidb' && /^\d+$/.test(idVal)) {
            anidbId = idVal;
            baseId = `anidb${idVal}`;
        } else {
            return null;
        }
    } else if (/^tt\d+$/i.test(basePart)) {
        imdbId = basePart.toLowerCase();
        baseId = imdbId;
    } else if (/^imdb(?:tt)?\d+$/i.test(basePart)) {
        const rest = basePart.slice(4);
        imdbId = rest.toLowerCase().startsWith('tt') ? rest.toLowerCase() : `tt${rest}`;
        baseId = imdbId;
    } else if (/^tmdb\d+$/i.test(basePart)) {
        tmdbId = basePart.slice(4);
        baseId = `tmdb${tmdbId}`;
    } else if (/^tvdb\d+$/i.test(basePart)) {
        tvdbId = basePart.slice(4);
        baseId = `tvdb${tvdbId}`;
    } else if (/^anidb\d+$/i.test(basePart)) {
        anidbId = basePart.slice(5);
        baseId = `anidb${anidbId}`;
    } else {
        return null;
    }

    return { baseId, itemType, seasonNumber, episodeNumber, imdbId, tmdbId, tvdbId, anidbId };
}

/**
 * Picks a clean single container extension for Emby's /Videos/{id}/stream.<ext> endpoint.
 * Normalizes comma-separated containers (e.g. "mov,mp4,m4a,3gp,3g2,mj2"), "matroska" -> "mkv",
 * and "mpegts" -> "ts", while ignoring .strm placeholder extensions.
 * @param {string|null|undefined} container - Raw container string from MediaSource.
 * @param {string|null|undefined} filePath - MediaSource file path or URL.
 * @returns {string} Normalized container extension (defaults to "mkv").
 */
function normalizeContainer(container, filePath) {
    const mapAlias = (c) => {
        if (!c || !/^[a-z0-9]+$/.test(c)) return '';
        if (c === 'matroska') return 'mkv';
        if (c === 'mpegts') return 'ts';
        return c;
    };

    let pathExt = '';
    if (filePath) {
        const cleanPath = String(filePath).split(/[?#]/)[0];
        const ext = path.extname(cleanPath).replace(/^\./, '').toLowerCase();
        if (ext && ext !== 'strm' && /^[a-z0-9]+$/.test(ext)) {
            pathExt = mapAlias(ext);
        }
    }

    if (container && typeof container === 'string') {
        const parts = container.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        if (parts.length === 1) {
            return mapAlias(parts[0]) || pathExt || 'mkv';
        }
        if (parts.length > 1) {
            if (pathExt && parts.includes(pathExt)) return mapAlias(pathExt);
            if (parts.includes('mp4')) return 'mp4';
            if (parts.includes('mkv') || parts.includes('matroska')) return 'mkv';
            return mapAlias(parts[0]) || pathExt || 'mkv';
        }
    }

    return pathExt || 'mkv';
}

/**
 * Determines whether a MediaStream subtitle track can be served by Emby as a text subtitle.
 * Rejects bitmap subtitle tracks (e.g. PGS, VobSub) and explicit non-text tracks.
 * @param {object} subStream - The subtitle MediaStream object.
 * @returns {boolean}
 */
function isSupportedTextSubtitle(subStream) {
    if (!subStream || typeof subStream !== 'object') return false;
    if (subStream.IsTextSubtitleStream === false) return false;

    const codec = String(subStream.Codec || '').trim().toLowerCase();
    if (codec && BITMAP_SUBTITLE_CODECS.has(codec)) return false;
    if (codec && CODEC_FORMAT_MAP[codec]) return true;
    if (subStream.IsTextSubtitleStream === true) return true;

    return false;
}

/**
 * Resolves the Stremio subtitle URL extension for a subtitle MediaStream.
 * @param {object} subStream - The subtitle MediaStream object.
 * @returns {string}
 */
function getSubtitleFormat(subStream) {
    const codec = String(subStream?.Codec || '').trim().toLowerCase();
    return CODEC_FORMAT_MAP[codec] || 'srt';
}

// --- Helper Functions for Stream Enrichment ---

/**
 * Returns resolution label based on video stream dimensions, using server's DisplayTitle when available.
 * Handles different aspect ratios correctly (4K UHD, DCI, ultrawide, etc.)
 * @param {object} videoStream - The video MediaStream object.
 * @returns {string} Quality tag like "4K", "1080p", "720p", etc.
 */
function getQualityTag(videoStream) {
  if (!videoStream) return 'Unknown';
  
  const height = videoStream.Height;
  const width = videoStream.Width;
  const displayTitle = videoStream.DisplayTitle || '';
  
  // Try to extract resolution from DisplayTitle first (most accurate)
  // DisplayTitle often contains formatted resolution like "1080p", "4K", "2160p", etc.
  const resolutionMatch = displayTitle.match(/\b(\d+k|4k|2160p|1440p|1080p|720p|576p|480p|sd)\b/i);
  if (resolutionMatch) {
    const resolution = resolutionMatch[1].toUpperCase();
    // Normalize variations
    if (resolution.includes('4K') || resolution.includes('2160')) return '4K';
    if (resolution.includes('1440')) return '1440p';
    if (resolution.includes('1080')) return '1080p';
    if (resolution.includes('720')) return '720p';
    if (resolution.includes('576')) return '576p';
    if (resolution.includes('480')) return '480p';
    if (resolution.includes('SD')) return 'SD';
  }
  
  // If DisplayTitle doesn't have resolution, calculate from dimensions
  if (!width && !height) return 'Unknown';
  
  // Use width-based detection for 4K (handles different aspect ratios correctly)
  // 4K UHD = 3840x2160, DCI 4K = 4096x2160, ultrawide 4K = 3840x1600+
  if (width >= 3840 || height >= 2160) {
    // Further distinguish based on width
    if (width >= 4096) return '4K DCI';
    if (width >= 3840) return '4K';
    // Some tall formats with 2160p height
    return '2160p';
  }
  
  // Standard resolution detection based on height
  // Only use height if width-based detection doesn't apply
  if (height >= 1440) return '1440p';
  if (height >= 1080) return '1080p';
  if (height >= 720) return '720p';
  if (height >= 576) return '576p';
  if (height >= 480) return '480p';
  
  return 'SD';
}

/**
 * Returns formatted resolution dimensions string (e.g., "3840x2160").
 * @param {object} videoStream - The video MediaStream object.
 * @returns {string|null} Resolution dimensions string or null if unavailable.
 */
function getResolutionDimensions(videoStream) {
  if (!videoStream) return null;
  
  const width = videoStream.Width;
  const height = videoStream.Height;
  
  if (width && height) {
    return `${width}x${height}`;
  }
  
  return null;
}

/**
 * Returns formatted video codec with profile information.
 * @param {object} videoStream - The video MediaStream object.
 * @returns {string} Formatted codec tag like "H.264", "HEVC 10bit", etc.
 */
function getVideoTag(videoStream) {
  if (!videoStream) return '';
  
  const codec = videoStream.Codec?.toUpperCase();
  const profile = videoStream.Profile;
  
  // Map codec names to common abbreviations
  const codecMap = {
    'H264': 'H.264',
    'H265': 'HEVC',
    'HEVC': 'HEVC',
    'VP8': 'VP8',
    'VP9': 'VP9',
    'AV1': 'AV1',
    'MPEG2VIDEO': 'MPEG-2',
    'VC1': 'VC-1'
  };
  
  const displayCodec = codecMap[codec] || codec || '';
  if (!displayCodec) return '';

  // Add profile if meaningful (Main10 for 10-bit, etc.)
  if (profile && ['Main10', 'High10', 'Main 10'].some(p => profile.includes(p))) {
    return `${displayCodec} 10bit`;
  }
  
  return displayCodec;
}

/**
 * Returns HDR format using ExtendedVideoType enum with fallback to ColorTransfer detection.
 * @param {object} videoStream - The video MediaStream object.
 * @returns {string|null} HDR tag like "HDR10", "HDR10+", "HLG", "DV", or null.
 */
function getHdrTag(videoStream) {
  if (!videoStream) return null;
  
  // Primary detection via ExtendedVideoType enum (most accurate)
  switch(videoStream.ExtendedVideoType) {
    case 'Hdr10': return 'HDR10';
    case 'Hdr10Plus': return 'HDR10+';
    case 'HyperLogGamma': return 'HLG';
    case 'DolbyVision': return 'DV';
    default: break;
  }
  
  // Fallback to ColorTransfer property
  if (videoStream.ColorTransfer === 'smpte2084') return 'HDR10';
  if (videoStream.ColorTransfer === 'arib-std-b67') return 'HLG';
  
  // Legacy IsHDR flag as last resort
  if (videoStream.IsHDR === true) return 'HDR';
  
  return null;
}

/**
 * Returns formatted audio codec with channel layout, preferring default audio stream.
 * @param {object} audioStream - The audio MediaStream object.
 * @returns {string} Formatted audio tag like "AAC 2.0", "TrueHD 7.1", etc.
 */
function getAudioTag(audioStream) {
  if (!audioStream) return '';
  
  const codec = audioStream.Codec?.toUpperCase();
  const channels = audioStream.Channels;
  
  // Map codec names to industry-standard abbreviations
  const codecMap = {
    'AAC': 'AAC',
    'AC3': 'DD',      // Dolby Digital
    'EAC3': 'DD+',    // Dolby Digital Plus
    'DTS': 'DTS',
    'DTSHD': 'DTS-HD',
    'TRUEHD': 'TrueHD',
    'FLAC': 'FLAC',
    'OPUS': 'Opus',
    'MP3': 'MP3',
    'VORBIS': 'Vorbis',
    'PCM': 'PCM'
  };
  
  const displayCodec = codecMap[codec] || codec || '';
  if (!displayCodec && !channels) return '';

  // Format channel count to standard notation
  let channelStr = '';
  if (channels === 1) channelStr = 'Mono';
  else if (channels === 2) channelStr = '2.0';
  else if (channels === 6) channelStr = '5.1';
  else if (channels === 8) channelStr = '7.1';
  else if (channels) channelStr = `${channels}ch`;

  if (displayCodec && channelStr) return `${displayCodec} ${channelStr}`;
  return displayCodec || channelStr;
}

/**
 * Returns uppercase container format.
 * @param {string} container - The container string (e.g., "mkv", "mp4").
 * @returns {string} Uppercase container tag or empty string.
 */
function getContainerTag(container) {
  if (!container) return '';
  return container.toUpperCase();
}

/**
 * Detects if the source is a remux by checking if filename contains "remux".
 * @param {object} source - The MediaSource object.
 * @param {object} videoStream - The video MediaStream object (unused but kept for compatibility).
 * @returns {boolean} True if filename contains "remux", false otherwise.
 */
function isRemux(source, videoStream) {
  if (!source) return false;
  
  // Check filename/path for remux indicator
  const path = source.Path?.toLowerCase() || '';
  const name = source.Name?.toLowerCase() || '';
  
  return path.includes('remux') || name.includes('remux');
}

/**
 * Converts bits per second to human-readable Mbps format.
 * @param {number} bps - Bitrate in bits per second.
 * @returns {string|null} Formatted bitrate like "8.2Mbps" or null if invalid.
 */
function formatBitrate(bps) {
  if (!bps || bps <= 0) return null;
  const mbps = (bps / 1000000).toFixed(1);
  return `${mbps}Mbps`;
}

/**
 * Converts bytes to human-readable format with appropriate unit.
 * @param {number} bytes - File size in bytes.
 * @returns {string|null} Formatted size like "6.9GB" or "1.2MB" or null if invalid.
 */
function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return null;
  
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unitIndex = 0;
  
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  
  // Use 1 decimal place for GB/TB, 0 for smaller units
  const decimals = unitIndex >= 3 ? 1 : 0;
  return `${size.toFixed(decimals)}${units[unitIndex]}`;
}

/**
 * Creates comprehensive description string with all technical details in 4-line format.
 * @param {object} mediaInfo - Enriched media information object.
 * @returns {string} Multi-line description string with all available metadata.
 */
function buildStreamDescription(mediaInfo) {
  const lines = [];
  
  // Line 1: Resolution (Quality tag + Dimensions)
  const resolutionLine = [];
  if (mediaInfo.qualityTag && mediaInfo.qualityTag !== 'Unknown') {
    resolutionLine.push(mediaInfo.qualityTag);
  }
  if (mediaInfo.resolutionDimensions) {
    resolutionLine.push(mediaInfo.resolutionDimensions);
  }
  if (resolutionLine.length > 0) {
    lines.push(resolutionLine.join(' • '));
  }
  
  // Line 2: Type (HDR + Video Codec)
  const typeLine = [];
  if (mediaInfo.hdrTag) {
    typeLine.push(mediaInfo.hdrTag);
  }
  if (mediaInfo.videoTag) {
    typeLine.push(mediaInfo.videoTag);
  }
  if (typeLine.length > 0) {
    lines.push(typeLine.join(' • '));
  }
  
  // Line 3: REMUX (when available)
  if (mediaInfo.isRemux) {
    lines.push('REMUX');
  }
  
  // Line 4: Audio information
  if (mediaInfo.audioTag) {
    lines.push(mediaInfo.audioTag);
  }
  
  // Line 5: Container, Bitrate, Size
  const fileLine = [];
  if (mediaInfo.container) {
    fileLine.push(mediaInfo.container);
  }
  if (mediaInfo.bitrateFormatted) {
    fileLine.push(mediaInfo.bitrateFormatted);
  }
  if (mediaInfo.sizeFormatted) {
    fileLine.push(mediaInfo.sizeFormatted);
  }
  if (fileLine.length > 0) {
    lines.push(fileLine.join(' • '));
  }
  
  // Join all lines with newline character
  return lines.join('\n') || 'Stream Available';
}

/**
 * Safely extracts media information with error handling and fallbacks.
 * @param {object} source - The MediaSource object.
 * @param {object} videoStream - The video MediaStream object.
 * @param {object} audioStream - The audio MediaStream object.
 * @returns {object} Enriched media information object.
 */
function safeExtractMediaInfo(source, videoStream, audioStream) {
  const cleanContainer = normalizeContainer(source?.Container, source?.Path);
  const bitrate = (typeof source?.Bitrate === 'number' && source.Bitrate > 0) ? source.Bitrate : null;
  const size = (typeof source?.Size === 'number' && source.Size > 0) ? source.Size : null;
  try {
    return {
      qualityTag: getQualityTag(videoStream),
      resolutionDimensions: getResolutionDimensions(videoStream),
      videoTag: getVideoTag(videoStream),
      videoCodec: videoStream?.Codec,
      hdrTag: getHdrTag(videoStream),
      audioTag: getAudioTag(audioStream),
      audioCodec: audioStream?.Codec,
      container: getContainerTag(cleanContainer),
      isRemux: isRemux(source, videoStream),
      bitrate,
      bitrateFormatted: formatBitrate(bitrate),
      size,
      sizeFormatted: formatFileSize(size),
      filename: source.Path?.split(/[\\/]/).pop() || source.Name,
      supportsDirectPlay: source.SupportsDirectPlay === true,
      supportsDirectStream: source.SupportsDirectStream === true
    };
  } catch (error) {
    // Return minimal fallback info
    return {
      qualityTag: 'Unknown',
      resolutionDimensions: null,
      videoTag: '',
      hdrTag: null,
      audioTag: '',
      container: getContainerTag(cleanContainer),
      isRemux: false,
      bitrate: null,
      bitrateFormatted: null,
      size: null,
      sizeFormatted: null,
      filename: source?.Path?.split(/[\\/]/).pop() || source?.Name || 'stream',
      supportsDirectPlay: source?.SupportsDirectPlay || false
    };
  }
}

/**
 * Builds a strict technical fingerprint only for probed files with positive byte size
 * and known resolution, so unprobed or .strm files are never mistakenly collapsed.
 * @param {object} stream - Enriched stream object.
 * @returns {string|null} Fingerprint string or null if file is unprobed / size unknown.
 */
function buildStrictStreamFingerprint(stream) {
    const info = stream?.mediaInfo || {};
    if (typeof info.size !== 'number' || info.size <= 0 || !info.qualityTag || info.qualityTag === 'Unknown') {
        return null;
    }
    return [
        info.qualityTag,
        info.resolutionDimensions || '',
        info.hdrTag || '',
        info.videoTag || '',
        info.isRemux ? 'remux' : '',
        info.audioTag || '',
        stream.defaultAudioLanguage || '',
        info.container || '',
        String(info.size),
        String(info.bitrate || '')
    ].join('|');
}

/**
 * Sorts streams by quality (highest first) and safely deduplicates exact duplicates
 * across multiple Emby library folders without dropping distinct quality variants or .strm items.
 * @param {Array<object>} streams - Array of stream objects.
 * @returns {Array<object>} Deduplicated and sorted streams.
 */
function deduplicateAndSortStreams(streams) {
    if (!streams || streams.length === 0) return [];

    // Pass 1: Deduplicate identical media source IDs / URLs
    const uniqueBySource = Array.from(
        new Map(
            streams.map((stream, idx) => [stream.mediaSourceId || stream.directPlayUrl || `__idx_${idx}`, stream])
        ).values()
    );

    // Sort by quality (highest to lowest)
    uniqueBySource.sort((a, b) => {
        // 1. Direct play priority
        const aDirectPlay = a.mediaInfo?.supportsDirectPlay ?? false;
        const bDirectPlay = b.mediaInfo?.supportsDirectPlay ?? false;
        if (aDirectPlay !== bDirectPlay) return bDirectPlay ? 1 : -1;

        // 2. Quality order
        const resOrder = {
            '4K DCI': 0, '4K': 1, '2160p': 2, '1440p': 3, '1080p': 4,
            '720p': 5, '576p': 6, '480p': 7, '360p': 8, 'SD': 9, 'Unknown': 10
        };
        const aRes = resOrder[a.mediaInfo?.qualityTag] ?? 10;
        const bRes = resOrder[b.mediaInfo?.qualityTag] ?? 10;
        if (aRes !== bRes) return aRes - bRes;

        // 3. HDR priority
        const aHdr = a.mediaInfo?.hdrTag ? 1 : 0;
        const bHdr = b.mediaInfo?.hdrTag ? 1 : 0;
        if (aHdr !== bHdr) return bHdr - aHdr;

        // 4. REMUX priority
        const aRemux = a.mediaInfo?.isRemux ? 1 : 0;
        const bRemux = b.mediaInfo?.isRemux ? 1 : 0;
        if (aRemux !== bRemux) return bRemux - aRemux;

        // 5. Bitrate tiebreaker
        const bitrateDiff = (b.mediaInfo?.bitrate || 0) - (a.mediaInfo?.bitrate || 0);
        if (bitrateDiff !== 0) return bitrateDiff;

        // 6. Subtitle count tiebreaker (prefer entry with more subtitles)
        return (b.subtitles?.length || 0) - (a.subtitles?.length || 0);
    });

    // Pass 2: Collapse only proven duplicates (exact file path or byte-identical probed release)
    const seenPaths = new Set();
    const seenFingerprints = new Set();
    const deduped = [];

    for (const stream of uniqueBySource) {
        const normPath = (typeof stream.sourcePath === 'string' && stream.sourcePath.trim())
            ? stream.sourcePath.trim().toLowerCase()
            : null;
        if (normPath && seenPaths.has(normPath)) continue;

        const fp = buildStrictStreamFingerprint(stream);
        if (fp && seenFingerprints.has(fp)) continue;

        if (normPath) seenPaths.add(normPath);
        if (fp) seenFingerprints.add(fp);
        deduped.push(stream);
    }

    return deduped;
}

/**
 * Checks if a stream should be filtered out based on hideStreamTypes config.
 * @param {object} stream - Enriched stream object.
 * @param {Array<string>} hideStreamTypes - Selected types to hide ('4K', '1080p', 'DV', 'HDR').
 * @returns {boolean} True if stream matches ANY selected type to hide.
 */
function shouldFilterStream(stream, hideStreamTypes) {
    if (!hideStreamTypes || hideStreamTypes.length === 0) return false;

    const mediaInfo = stream.mediaInfo || {};
    const qualityTag = mediaInfo.qualityTag || '';
    const hdrTag = mediaInfo.hdrTag || '';

    if (hideStreamTypes.includes('4K') && (qualityTag.includes('4K') || qualityTag === '2160p')) {
        return true;
    }
    if (hideStreamTypes.includes('1080p') && qualityTag === '1080p') {
        return true;
    }
    if (hideStreamTypes.includes('DV') && (hdrTag === 'DV' || hdrTag === 'DolbyVision')) {
        return true;
    }
    if (hideStreamTypes.includes('HDR') && hdrTag && (hdrTag.includes('HDR') || hdrTag === 'HLG' || hdrTag === 'DV' || hdrTag === 'DolbyVision')) {
        return true;
    }

    return false;
}

/**
 * Parses Stremio event extraArgs string into a key-value dictionary.
 * Supports URL-encoded formats and handles malformed strings safely.
 * @param {string} extraArgsStr - Query-string formatted extra arguments.
 * @returns {object} Parsed parameters.
 */
function parseExtraArgs(extraArgsStr) {
    if (!extraArgsStr || typeof extraArgsStr !== 'string') return {};
    try {
        const decoded = decodeURIComponent(extraArgsStr);
        const params = new URLSearchParams(decoded);
        return Object.fromEntries(params.entries());
    } catch {
        try {
            const params = new URLSearchParams(extraArgsStr);
            return Object.fromEntries(params.entries());
        } catch {
            return {};
        }
    }
}

/**
 * Converts milliseconds to Emby/Jellyfin 100-nanosecond ticks.
 * (1 millisecond = 10,000 ticks)
 * @param {number|string} ms - Time in milliseconds.
 * @returns {number} Time in ticks.
 */
function msToTicks(ms) {
    const num = Number(ms);
    return (!isNaN(num) && num > 0) ? Math.round(num * 10000) : 0;
}

/**
 * Generates a deterministic 32-character hex session ID for a given user and media ID.
 * Completely stateless: identical across cluster instances and restarts.
 * @param {string} userId - User identifier.
 * @param {string} videoId - Video or item identifier.
 * @returns {string} 32-character hex string.
 */
function generateDeterministicSessionId(userId, videoId) {
    const crypto = require("crypto");
    return crypto.createHash("md5").update(`${userId || ""}:${videoId || ""}`).digest("hex");
}

// --- Exports ---
module.exports = {
    // Constants
    ITEM_TYPE_MOVIE,
    ITEM_TYPE_EPISODE,
    ITEM_TYPE_SERIES,
    DEFAULT_FIELDS,
    CODEC_FORMAT_MAP,
    BITMAP_SUBTITLE_CODECS,
    
    // Functions
    parseMediaId,
    _isMatchingProviderId,
    normalizeContainer,
    isSupportedTextSubtitle,
    getSubtitleFormat,
    getQualityTag,
    getResolutionDimensions,
    getVideoTag,
    getHdrTag,
    getAudioTag,
    getContainerTag,
    isRemux,
    formatBitrate,
    formatFileSize,
    buildStreamDescription,
    safeExtractMediaInfo,
    buildStrictStreamFingerprint,
    deduplicateAndSortStreams,
    shouldFilterStream,
    parseExtraArgs,
    msToTicks,
    generateDeterministicSessionId
};

