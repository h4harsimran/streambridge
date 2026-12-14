const http = require("http");
const https = require("https");
const crypto = require("crypto");
const axios = require("axios");
const common = require("./commonClient");
const { mediaSourceCache, itemLookupCache, hierarchyCache, streamCache, playlistCache } = require("./cache");
const { version } = require("../package.json");

// --- Constants ---
const HEADER_EMBY_TOKEN = 'X-Emby-Token';
const ITEM_TYPE_MOVIE = common.ITEM_TYPE_MOVIE;
const ITEM_TYPE_EPISODE = common.ITEM_TYPE_EPISODE;
const ITEM_TYPE_SERIES = common.ITEM_TYPE_SERIES;
const DEFAULT_FIELDS = common.DEFAULT_FIELDS;

const DEFAULT_DEVICE_ID = 'stremio-addon-device-id';
const MAX_GET_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 250;
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503]);
const RETRYABLE_ERROR_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED']);

// Shared Keep-Alive agents bounded for multi-tenant usage
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 20, maxFreeSockets: 10, timeout: 30000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 20, maxFreeSockets: 10, timeout: 30000 });
const netguard = require("./netguard");
netguard.guardAgents([httpAgent, httpsAgent]);

/**
 * Destroys pooled HTTP/HTTPS agents during graceful shutdown or test teardown.
 */
function closeHttpAgents() {
    httpAgent.destroy();
    httpsAgent.destroy();
}

/**
 * Returns the Emby DeviceId from config or the legacy default.
 * @param {object} config - Configuration object.
 * @returns {string}
 */
function getDeviceId(config) {
    return (typeof config?.deviceId === 'string' && config.deviceId.trim())
        ? config.deviceId.trim()
        : DEFAULT_DEVICE_ID;
}

/**
 * Computes a short tenant-isolation hash from serverUrl, userId, accessToken (and optionally deviceId)
 * so cached responses and stream URLs never bleed across tenants or stale tokens.
 * @param {object} config - Configuration object.
 * @param {boolean} [includeDeviceId=false] - Whether to include deviceId in the tenant hash.
 * @returns {string}
 */
function getTenantKey(config, includeDeviceId = false) {
    const base = `${config?.serverUrl || ''}\0${config?.userId || ''}\0${config?.accessToken || ''}`;
    const payload = includeDeviceId ? `${base}\0${getDeviceId(config)}` : base;
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Normalizes hideStreamTypes into a deterministic key segment for filter-aware caching.
 * @param {object} config - Configuration object.
 * @returns {string}
 */
function getFilterKey(config) {
    if (!Array.isArray(config?.hideStreamTypes) || config.hideStreamTypes.length === 0) {
        return '';
    }
    const normalized = Array.from(
        new Set(
            config.hideStreamTypes
                .filter(v => typeof v === 'string' && v.trim() !== '')
                .map(v => v.trim().toLowerCase())
        )
    ).sort();
    return normalized.join(',');
}

/**
 * Builds a tenant- and stream-filter-isolated cache key for resolved mediaSource entries.
 * @param {object} config - Configuration object.
 * @param {string} idOrExternalId - Stremio media identifier.
 * @returns {string}
 */
function getMediaSourceCacheKey(config, idOrExternalId) {
    const tenantKey = getTenantKey(config);
    const filterKey = getFilterKey(config);
    return filterKey
        ? `${tenantKey}:f=${filterKey}:${idOrExternalId}`
        : `${tenantKey}:${idOrExternalId}`;
}

/**
 * Selects the first stream not excluded by config.hideStreamTypes (falling back to streams[0])
 * and caches its itemId/mediaSourceId under the filter-aware mediaSourceCache key.
 * @param {string} idOrExternalId
 * @param {Array<object>} streams
 * @param {string} fallbackType
 * @param {object} config
 */
function cachePreferredMediaSource(idOrExternalId, streams, fallbackType, config) {
    if (!Array.isArray(streams) || streams.length === 0) return;
    const hideStreamTypes = Array.isArray(config?.hideStreamTypes) ? config.hideStreamTypes : [];
    const preferred = streams.find(s => !common.shouldFilterStream(s, hideStreamTypes)) || streams[0];
    mediaSourceCache.set(getMediaSourceCacheKey(config, idOrExternalId), {
        itemId: preferred.itemId,
        mediaSourceId: preferred.mediaSourceId,
        itemName: preferred.itemName,
        itemType: preferred.itemType || fallbackType
    });
}

/**
 * Returns the first MediaSource on an Emby item not excluded by config.hideStreamTypes,
 * or null if all probed sources are filtered out (or MediaStreams metadata is absent).
 * @param {object} item
 * @param {object} config
 * @returns {object|null}
 */
function getMatchingMediaSource(item, config) {
    const sources = Array.isArray(item?.MediaSources) ? item.MediaSources : [];
    if (sources.length === 0) return null;
    const hideStreamTypes = Array.isArray(config?.hideStreamTypes) ? config.hideStreamTypes : [];
    if (hideStreamTypes.length === 0) return sources[0];

    for (const source of sources) {
        const mediaStreams = Array.isArray(source?.MediaStreams) ? source.MediaStreams : [];
        if (mediaStreams.length === 0) continue;
        const videoStream = mediaStreams.find(ms => ms.Type === 'Video');
        const audioStream = mediaStreams.find(ms => ms.Type === 'Audio' && ms.IsDefault)
                         || mediaStreams.find(ms => ms.Type === 'Audio');
        const mediaInfo = common.safeExtractMediaInfo(source, videoStream, audioStream);
        if (!common.shouldFilterStream({ mediaInfo }, hideStreamTypes)) {
            return source;
        }
    }
    return null;
}

/**
 * Picks the first item candidate with a visible (unfiltered) MediaSource when hideStreamTypes is active.
 * Falls back to items[0] when MediaSources/MediaStreams metadata is absent or all items are filtered.
 * @param {Array<object>} items
 * @param {object} config
 * @returns {object|null}
 */
function selectCandidateItem(items, config) {
    if (!Array.isArray(items) || items.length === 0) return null;
    const hideStreamTypes = Array.isArray(config?.hideStreamTypes) ? config.hideStreamTypes : [];
    if (hideStreamTypes.length === 0 || items.length === 1) {
        return items[0];
    }
    for (const candidate of items) {
        if (getMatchingMediaSource(candidate, config)) {
            return candidate;
        }
    }
    return items[0];
}

// --- Emby Item Finding & API Communication ---

/**
 * Performs an Emby API request with standard headers, Keep-Alive pooling, and error handling.
 * Supports GET (with bounded retry on transient failures), POST, and DELETE methods.
 * @param {string} url - The full URL for the API request.
 * @param {string} [method='get'] - The HTTP method ('get', 'post', 'delete').
 * @param {object} [params={}] - Optional query parameters.
 * @param {object|null} [data=null] - Optional request body for POST/PUT.
 * @param {object} config - Configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<object|boolean|null>} Response data, true for 204 No Content, or null on error.
 */
async function makeApiCall(url, method = 'get', params = {}, data = null, config) {
    const normalizedMethod = String(method || 'get').toLowerCase();
    const isGet = normalizedMethod === 'get';
    const isPostOrPut = normalizedMethod === 'post' || normalizedMethod === 'put';
    const deviceId = getDeviceId(config);
    const headers = {
        [HEADER_EMBY_TOKEN]: config.accessToken,
        'X-Emby-Authorization': `MediaBrowser Client="StreamBridge", Device="Stremio", DeviceId="${deviceId}", Version="${version}", Token="${config.accessToken}"`
    };
    if (isPostOrPut) {
        headers['Content-Type'] = 'application/json';
    }

    const reqConfig = {
        method: normalizedMethod,
        url: url,
        headers: headers,
        params: params,
        timeout: 10000, // 10 seconds timeout
        httpAgent: httpAgent,
        httpsAgent: httpsAgent,
        proxy: netguard.proxySetting()
    };
    if (isPostOrPut && data !== null && data !== undefined) {
        reqConfig.data = data;
    }

    const maxRetries = isGet ? MAX_GET_RETRIES : 0;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const response = await axios(reqConfig);
            return response.data !== undefined && response.data !== '' ? response.data : true;
        } catch (err) {
            const status = err?.response?.status;
            const code = err?.code;
            const isRetryable = isGet && (RETRYABLE_STATUS_CODES.has(status) || RETRYABLE_ERROR_CODES.has(code));
            if (isRetryable && attempt < maxRetries) {
                const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
                await new Promise(resolve => setTimeout(resolve, delay));
                continue;
            }
            return null;
        }
    }
    return null;
}

/**
 * Performs a GET Emby API request (backward-compatible wrapper around makeApiCall).
 * @param {string} url - The full URL for the API request.
 * @param {object} [params] - Optional query parameters.
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<object|null>} The response data object or null if an error occurs.
 */
async function makeApiRequest(url, params = {}, config) {
    return makeApiCall(url, 'get', params, null, config);
}

/**
 * Attempts to find a movie item in Emby using various strategies.
 * @param {string|null} imdbId - The IMDb ID to search for.
 * @param {string|null} tmdbId - The TMDb ID to search for.
 * @param {string|null} tvdbId - The TVDB ID to search for.
 * @param {string|null} anidbId - The AniDB ID to search for.
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<Array<object>>} Array of found Emby movie items.
 */
async function findMovieItem(imdbId, tmdbId, tvdbId, anidbId, config) {
    const primaryId = imdbId || tmdbId || tvdbId || anidbId;
    if (!primaryId) return [];

    // Check item lookup cache first
    const cacheKey = `${getTenantKey(config)}:movie:${primaryId}`;
    const cached = itemLookupCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    let foundItems = [];
    const baseMovieParams = {
        IncludeItemTypes: ITEM_TYPE_MOVIE,
        Recursive: true,
        Fields: DEFAULT_FIELDS,
        Limit: 10, // Limit results per query
        Filters: "IsNotFolder" // Important filter for movies
    };

    // AnyProviderIdEquals Lookup (/Users/{UserId}/Items)
    const anyProviderIdFormats = [];
    if (imdbId) {
        anyProviderIdFormats.push(`imdb.${imdbId}`);
        const numericImdbId = imdbId.replace(/^tt/i, '');
        if (numericImdbId !== imdbId) {
            anyProviderIdFormats.push(`imdb.${numericImdbId}`);
        }
    } else if (tmdbId) {
        anyProviderIdFormats.push(`tmdb.${tmdbId}`);
    } else if (tvdbId) {
        anyProviderIdFormats.push(`tvdb.${tvdbId}`);
    } else if (anidbId) {
        anyProviderIdFormats.push(`anidb.${anidbId}`);
    }

    for (const attemptFormat of anyProviderIdFormats) {
        const altParams = { ...baseMovieParams, AnyProviderIdEquals: attemptFormat };
        const data = await makeApiRequest(`${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/Items`, altParams, config);
        if (data?.Items?.length > 0) {
            const matches = data.Items.filter(i => common._isMatchingProviderId(i.ProviderIds, imdbId, tmdbId, tvdbId, anidbId));
            if (matches.length > 0) {
                foundItems.push(...matches);
                break; // Stop querying additional formats once matches are found
            }
        }
    }

    if (foundItems.length > 0) {
        itemLookupCache.set(cacheKey, foundItems);
    }

    return foundItems;
}

/**
 * Attempts to find a series item in Emby.
 * @param {string|null} imdbId - The IMDb ID of the series.
 * @param {string|null} tmdbId - The TMDb ID of the series.
 * @param {string|null} tvdbId - The TVDB ID of the series.
 * @param {string|null} anidbId - The AniDB ID of the series.
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<Array<object>>} Array of found Emby series items.
 */
async function findSeriesItem(imdbId, tmdbId, tvdbId, anidbId, config) {
    const primaryId = imdbId || tmdbId || tvdbId || anidbId;
    if (!primaryId) return [];

    // Check item lookup cache first
    const cacheKey = `${getTenantKey(config)}:series:${primaryId}`;
    const cached = itemLookupCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    let foundSeries = [];
    const baseSeriesParams = {
        IncludeItemTypes: ITEM_TYPE_SERIES,
        Recursive: true,
        Fields: "ProviderIds,Name,Id,Type", // Only need these fields for series lookup
        Limit: 10
    };

    const anyProviderIdFormats = [];
    if (imdbId) {
        anyProviderIdFormats.push(`imdb.${imdbId}`);
        const numericImdbId = imdbId.replace(/^tt/i, '');
        if (numericImdbId !== imdbId) {
            anyProviderIdFormats.push(`imdb.${numericImdbId}`);
        }
    } else if (tmdbId) {
        anyProviderIdFormats.push(`tmdb.${tmdbId}`);
    } else if (tvdbId) {
        anyProviderIdFormats.push(`tvdb.${tvdbId}`);
    } else if (anidbId) {
        anyProviderIdFormats.push(`anidb.${anidbId}`);
    }

    for (const attemptFormat of anyProviderIdFormats) {
        const seriesLookupParams = { ...baseSeriesParams, AnyProviderIdEquals: attemptFormat };
        const data = await makeApiRequest(`${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/Items`, seriesLookupParams, config);
        if (data?.Items?.length > 0) {
            const matches = data.Items.filter(s => common._isMatchingProviderId(s.ProviderIds, imdbId, tmdbId, tvdbId, anidbId));
            if (matches.length > 0) {
                foundSeries.push(...matches);
                break; // Stop querying once matches are found
            }
        }
    }

    if (foundSeries.length > 0) {
        itemLookupCache.set(cacheKey, foundSeries);
    }

    return foundSeries;
}

/**
 * Finds all matching episode items within a given series and season in Emby.
 * Supports multi-version episodes and multi-episode files (IndexNumberEnd).
 * @param {object} parentSeriesItem - The Emby series item object (must have Id and Name).
 * @param {number} seasonNumber - The season number to look for.
 * @param {number} episodeNumber - The episode number to look for.
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<Array<object>>} Array of matching Emby episode items.
 */
async function findEpisodeItems(parentSeriesItem, seasonNumber, episodeNumber, config) {
    // 1. Check cache for this season's episodes
    const tenantKey = getTenantKey(config);
    const episodesCacheKey = `${tenantKey}:${parentSeriesItem.Id}:s${seasonNumber}:episodes`;
    let episodesData = hierarchyCache.get(episodesCacheKey);

    if (!episodesData) {
        const encodedSeriesId = encodeURIComponent(parentSeriesItem.Id);
        // Direct Season query on /Shows/{Id}/Episodes (1 HTTP call with full MediaSources)
        const episodesParams = {
            Season: seasonNumber,
            UserId: config.userId,
            Fields: DEFAULT_FIELDS
        };
        episodesData = await makeApiRequest(`${config.serverUrl}/Shows/${encodedSeriesId}/Episodes`, episodesParams, config);

        // Fallback: If querying with Season returned no episodes, try the two-step /Seasons route
        if (!episodesData?.Items?.length) {
            const seasonsCacheKey = `${tenantKey}:${parentSeriesItem.Id}:seasons`;
            let seasonsData = hierarchyCache.get(seasonsCacheKey);
            if (!seasonsData) {
                const seasonsParams = { UserId: config.userId, Fields: "Id,IndexNumber,Name" };
                seasonsData = await makeApiRequest(`${config.serverUrl}/Shows/${encodedSeriesId}/Seasons`, seasonsParams, config);
                if (seasonsData?.Items?.length > 0) {
                    hierarchyCache.set(seasonsCacheKey, seasonsData);
                }
            }

            const targetSeason = seasonsData?.Items?.find(s => s.IndexNumber === seasonNumber);
            if (targetSeason) {
                const seasonIdParams = {
                    SeasonId: targetSeason.Id,
                    UserId: config.userId,
                    Fields: DEFAULT_FIELDS
                };
                episodesData = await makeApiRequest(`${config.serverUrl}/Shows/${encodedSeriesId}/Episodes`, seasonIdParams, config);
            }
        }

        if (episodesData?.Items?.length > 0) {
            hierarchyCache.set(episodesCacheKey, episodesData);
        }
    }

    if (!episodesData?.Items?.length) {
        return [];
    }

    // Find all matching episodes (handles separate multi-quality episode entries and multi-episode files)
    return episodesData.Items.filter(ep => {
        const seasonMatches = ep.ParentIndexNumber === seasonNumber || ep.ParentIndexNumber === undefined;
        if (!seasonMatches) return false;
        if (ep.IndexNumber === episodeNumber) return true;
        return typeof ep.IndexNumber === 'number' &&
               typeof ep.IndexNumberEnd === 'number' &&
               episodeNumber >= ep.IndexNumber &&
               episodeNumber <= ep.IndexNumberEnd;
    });
}

/**
 * Finds a single specific episode within a given series and season in Emby.
 * @param {object} parentSeriesItem - The Emby series item object (must have Id and Name).
 * @param {number} seasonNumber - The season number to look for.
 * @param {number} episodeNumber - The episode number to look for.
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<object|null>} The first found Emby episode item or null.
 */
async function findEpisodeItem(parentSeriesItem, seasonNumber, episodeNumber, config) {
    const matches = await findEpisodeItems(parentSeriesItem, seasonNumber, episodeNumber, config);
    return matches[0] || null;
}

/**
 * Gets playback information for an Emby item and generates direct play stream URLs.
 * @param {object} item - The Emby movie or episode item (must have Id, Name, Type).
 * @param {string|null} [seriesName=null] - Optional: The name of the series if item is an episode.
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<Array<object>|null>} An array of stream detail objects or null if no suitable streams are found.
 */
async function getPlaybackStreams(item, seriesName = null, config) {
    const playbackInfoParams = { UserId: config.userId };
    const playbackInfoData = await makeApiRequest(
        `${config.serverUrl}/Items/${encodeURIComponent(item.Id)}/PlaybackInfo`,
        playbackInfoParams,
        config
    );

    if (!playbackInfoData?.MediaSources?.length) {
        return null;
    }

    const streamDetailsArray = [];
    const deviceId = getDeviceId(config);

    // Process ALL available MediaSources (multiple quality options)
    for (const source of playbackInfoData.MediaSources) {
        try {
            if (!source || !source.Id) continue;

            // Extract video stream (primary video track)
            const videoStream = source.MediaStreams?.find(ms => ms.Type === 'Video');
            
            // Extract audio stream (prefer default, fallback to first)
            const audioStream = source.MediaStreams?.find(ms => ms.Type === 'Audio' && ms.IsDefault)
                             || source.MediaStreams?.find(ms => ms.Type === 'Audio');
            
            // Extract supported text subtitle streams (skip bitmap codecs like PGS/VobSub)
            const subtitleStreams = (source.MediaStreams || []).filter(
                ms => ms.Type === 'Subtitle' &&
                      ms.Index !== undefined &&
                      ms.Index !== null &&
                      common.isSupportedTextSubtitle(ms)
            );
            
            // Build enriched media info object using safe extraction
            const mediaInfo = common.safeExtractMediaInfo(source, videoStream, audioStream);
            
            // Build comprehensive description string
            const streamDescription = common.buildStreamDescription(mediaInfo);
            
            // Normalize container extension (handles "mov,mp4,...", "matroska", "mpegts", etc.)
            const container = common.normalizeContainer(source.Container, source.Path);

            // Build Quality Title (preserved for backward compatibility)
            let qualityTitle = "";
            if (videoStream) {
              qualityTitle += videoStream.DisplayTitle || "";
              if (videoStream.Width && videoStream.Height) {
                  if (!qualityTitle.toLowerCase().includes(videoStream.Height + "p") && !qualityTitle.toLowerCase().includes(videoStream.Width + "x" + videoStream.Height)) {
                      qualityTitle = (qualityTitle ? qualityTitle + " " : "") + `${videoStream.Height}p`;
                  }
              }
              if (videoStream.Codec) {
                  if (!qualityTitle.toLowerCase().includes(videoStream.Codec.toLowerCase())) {
                        qualityTitle = (qualityTitle ? qualityTitle + " " : "") + videoStream.Codec.toUpperCase();
                  }
              }
          } else if (container) {
              qualityTitle = container.toUpperCase();
          }
          if (source.Name && !qualityTitle) {
                qualityTitle = source.Name;
          }
          qualityTitle = qualityTitle || 'Direct Play'; // Fallback title

            // Construct direct play URL (Emby format)
            const directPlayUrl = `${config.serverUrl}/Videos/${encodeURIComponent(item.Id)}/stream.${encodeURIComponent(container)}?MediaSourceId=${encodeURIComponent(source.Id)}&Static=true&api_key=${encodeURIComponent(config.accessToken)}&DeviceId=${encodeURIComponent(deviceId)}`;
            
            // Format subtitles for Stremio (sorted & cleanly labeled)
            const subtitles = common.formatSubtitlesForStremio(
                subtitleStreams,
                item.Id,
                source.Id,
                config.serverUrl,
                config.accessToken
            );
            
            // Add enriched stream details (preserve all existing fields for backward compatibility)
            streamDetailsArray.push({
                // Existing fields (preserved for backward compatibility)
                directPlayUrl: directPlayUrl,
                itemName: item.Name,
                seriesName: seriesName,
                seasonNumber: item.Type === ITEM_TYPE_EPISODE ? item.ParentIndexNumber : null,
                episodeNumber: item.Type === ITEM_TYPE_EPISODE ? item.IndexNumber : null,
                itemId: item.Id,
                itemType: item.Type,
                mediaSourceId: source.Id,
                container: container,
                videoCodec: videoStream?.Codec || source.VideoCodec || null,
                audioCodec: audioStream?.Codec || null,
                qualityTitle: qualityTitle,
                embyUrlBase: config.serverUrl,
                apiKey: config.accessToken,
                subtitles: subtitles,
                sourcePath: source.Path || null,
                defaultAudioLanguage: audioStream?.Language?.toLowerCase() || null,
                
                // New enriched fields
                streamDescription: streamDescription,
                mediaInfo: mediaInfo
            });
        } catch {
            // Continue to next source instead of failing completely
            continue;
        }
    }

    if (streamDetailsArray.length === 0) {
        return null;
    }

    return streamDetailsArray;
}

// --- Main Exported Function ---

/**
 * Orchestrates the process of finding an Emby item (movie or episode) based on
 * an external ID and returning direct play stream information, using provided configuration.
 * @param {string} idOrExternalId - The Stremio-style ID (e.g., "tt12345", "tmdb12345:1:2").
 * @param {object} config - The configuration object containing serverUrl, userId, and accessToken.
 * @returns {Promise<Array<object>|null>} An array of stream detail objects or null if unsuccessful.
 */
async function getStream(idOrExternalId, config) {
    // Validate provided configuration
    if (!config.serverUrl || !config.userId || !config.accessToken) {
        return null; // Critical configuration is missing
    }

    // 0. Check stream cache first (instant response for repeat stream requests)
    const streamCacheKey = `${getTenantKey(config, true)}:${idOrExternalId}`;
    const cachedStreams = streamCache.get(streamCacheKey);
    if (cachedStreams) {
        if (!mediaSourceCache.get(getMediaSourceCacheKey(config, idOrExternalId))) {
            cachePreferredMediaSource(idOrExternalId, cachedStreams, cachedStreams[0]?.itemType, config);
        }
        return cachedStreams;
    }

    try {
        // 1. Parse Input ID
        const parsedId = common.parseMediaId(idOrExternalId);
        if (!parsedId) {
            return null;
        }

        // 2. Find the Emby Item & Get Playback Streams
        if (parsedId.itemType === ITEM_TYPE_MOVIE) {
            const items = await findMovieItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
            if (items && items.length > 0) {
                const streamResults = await Promise.all(
                    items.map(singleItem => getPlaybackStreams(singleItem, null, config))
                );
                let allStreams = [];
                for (const streams of streamResults) {
                    if (streams) allStreams.push(...streams);
                }
                if (allStreams.length > 0) {
                    const sorted = common.deduplicateAndSortStreams(allStreams);
                    if (sorted.length > 0) {
                        cachePreferredMediaSource(idOrExternalId, sorted, ITEM_TYPE_MOVIE, config);
                        streamCache.set(streamCacheKey, sorted);
                    }
                    return sorted;
                }
            }
            return null;
        } else if (parsedId.itemType === ITEM_TYPE_EPISODE) {
            const seriesItems = await findSeriesItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
            if (seriesItems && seriesItems.length > 0) {
                // Parallelize episode search across series candidates and fetch all matching versions (capped at 5 per series)
                const episodeResults = await Promise.all(
                    seriesItems.map(async (series) => {
                        const episodes = await findEpisodeItems(series, parsedId.seasonNumber, parsedId.episodeNumber, config);
                        if (!episodes || episodes.length === 0) return [];
                        const limited = episodes.slice(0, 5);
                        const streamLists = await Promise.all(
                            limited.map(ep => getPlaybackStreams(ep, series.Name, config))
                        );
                        return streamLists.filter(Boolean).flat();
                    })
                );

                let allStreams = [];
                for (const streams of episodeResults) {
                    if (streams && streams.length > 0) allStreams.push(...streams);
                }
                if (allStreams.length > 0) {
                    const sorted = common.deduplicateAndSortStreams(allStreams);
                    if (sorted.length > 0) {
                        cachePreferredMediaSource(idOrExternalId, sorted, ITEM_TYPE_EPISODE, config);
                        streamCache.set(streamCacheKey, sorted);
                    }
                    return sorted;
                }
                return null;
            }
            return null;
        }

        return null;

    } catch {
        return null;
    } 
}

// --- Event Handling & Resolution Functions ---

/**
 * Resolves an external ID or video ID to an Emby item and primary MediaSourceId.
 * Checks mediaSourceCache and itemLookupCache before querying Emby.
 * @param {string} idOrVideoId - Stremio ID (e.g. "tt1234567", "tt1234567:1:2").
 * @param {object} config - Configuration object.
 * @param {string} idOrVideoId - Base media identifier (e.g. "tt0092086", "tt0944947", "tt0944947:1:2").
 * @param {object} config - Emby configuration object.
 * @param {string|null} [typeHint=null] - Optional Stremio type ('movie', 'series', 'tv').
 * @returns {Promise<{ itemId: string, mediaSourceId: string, itemName?: string, itemType?: string }|null>}
 */
async function resolveEmbyItem(idOrVideoId, config, typeHint = null) {
    if (!idOrVideoId || !config?.serverUrl || !config?.userId || !config?.accessToken) {
        return null;
    }

    const cacheKey = getMediaSourceCacheKey(config, idOrVideoId);
    const cached = mediaSourceCache.get(cacheKey) || itemLookupCache.get(cacheKey);
    if (cached) {
        if (!cached.itemType && typeHint) {
            cached.itemType = (typeHint === 'series' || typeHint === 'tv') ? ITEM_TYPE_SERIES : ITEM_TYPE_MOVIE;
        }
        return cached;
    }

    const parsedId = common.parseMediaId(idOrVideoId, typeHint);
    if (!parsedId) return null;

    let item = null;
    const isExplicitSeries = (typeHint === 'series' || typeHint === 'tv' || parsedId.itemType === ITEM_TYPE_SERIES);
    const isExplicitEpisode = (parsedId.itemType === ITEM_TYPE_EPISODE);

    if (isExplicitEpisode) {
        const seriesItems = await findSeriesItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
        if (seriesItems?.length > 0) {
            const episodeLists = await Promise.all(
                seriesItems.map(series => findEpisodeItems(series, parsedId.seasonNumber, parsedId.episodeNumber, config))
            );
            const allEpisodes = episodeLists.flat().filter(Boolean);
            item = selectCandidateItem(allEpisodes, config);
            if (item && !item.Type) item.Type = ITEM_TYPE_EPISODE;
        }
    } else if (isExplicitSeries) {
        const seriesItems = await findSeriesItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
        if (seriesItems?.length > 0) {
            item = seriesItems[0];
            if (!item.Type) item.Type = ITEM_TYPE_SERIES;
        } else {
            // Fallback: in case typeHint was wrong or ID belongs to a movie
            const movies = await findMovieItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
            if (movies?.length > 0) {
                item = selectCandidateItem(movies, config);
                if (item && !item.Type) item.Type = ITEM_TYPE_MOVIE;
            }
        }
    } else {
        // Default (or typeHint === 'movie'): check movie first, fallback to series
        const movies = await findMovieItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
        if (movies?.length > 0) {
            item = selectCandidateItem(movies, config);
            if (item && !item.Type) item.Type = ITEM_TYPE_MOVIE;
        } else {
            const seriesItems = await findSeriesItem(parsedId.imdbId, parsedId.tmdbId, parsedId.tvdbId, parsedId.anidbId, config);
            if (seriesItems?.length > 0) {
                item = seriesItems[0];
                if (!item.Type) item.Type = ITEM_TYPE_SERIES;
            }
        }
    }

    if (!item || !item.Id) {
        return null;
    }

    const itemType = item.Type || (isExplicitSeries ? ITEM_TYPE_SERIES : (isExplicitEpisode ? ITEM_TYPE_EPISODE : ITEM_TYPE_MOVIE));
    const matchedSource = (config?.hideStreamTypes?.length > 0 ? getMatchingMediaSource(item, config) : null)
        || item.MediaSources?.[0];
    const mediaSourceId = matchedSource?.Id || `mediasource_${item.Id}`;
    const result = {
        itemId: item.Id,
        mediaSourceId: mediaSourceId,
        itemName: item.Name,
        itemType: itemType
    };

    mediaSourceCache.set(cacheKey, result);
    itemLookupCache.set(cacheKey, result);
    return result;
}

/**
 * Handles Stremio player events (start, pause, stop).
 * Reports playback status directly to Emby server.
 * @param {string} videoID - Video identifier (e.g. "tt0092086", "tt0944947:1:2").
 * @param {string|object} extraArgs - Action and playback parameters.
 * @param {object} config - Configuration object.
 * @param {string|null} [typeHint=null] - Optional Stremio type ('movie', 'series').
 * @returns {Promise<{ success: boolean }>}
 */
async function handlePlayerEvent(videoID, extraArgs, config, typeHint = null) {
    if (!config?.serverUrl || !config?.userId || !config?.accessToken) {
        return { success: false };
    }

    if (config.syncPlayback === false) {
        return { success: true };
    }

    const extra = typeof extraArgs === 'string' ? common.parseExtraArgs(extraArgs) : (extraArgs || {});
    const action = extra.action;
    if (!action || !['start', 'pause', 'stop'].includes(action)) {
        return { success: true };
    }

    const currentTimeMs = Number(extra.currentTime || 0);
    const durationMs = Number(extra.duration || 0);
    const positionTicks = common.msToTicks(currentTimeMs);

    const resolved = await resolveEmbyItem(videoID, config, typeHint);
    if (!resolved?.itemId) {
        return { success: true }; // Item not found on this Emby server; graceful no-op
    }

    const playSessionId = common.generateDeterministicSessionId(config.userId, videoID);

    try {
        if (action === 'start') {
            const res = await makeApiCall(
                `${config.serverUrl}/Sessions/Playing`,
                'post',
                {},
                {
                    ItemId: resolved.itemId,
                    MediaSourceId: resolved.mediaSourceId,
                    PlaySessionId: playSessionId,
                    PlayMethod: "DirectPlay",
                    CanSeek: true,
                    IsPaused: false,
                    PositionTicks: positionTicks
                },
                config
            );
            return { success: res !== null };
        } else if (action === 'pause') {
            const res = await makeApiCall(
                `${config.serverUrl}/Sessions/Playing/Progress`,
                'post',
                {},
                {
                    ItemId: resolved.itemId,
                    MediaSourceId: resolved.mediaSourceId,
                    PlaySessionId: playSessionId,
                    PlayMethod: "DirectPlay",
                    CanSeek: true,
                    IsPaused: true,
                    PositionTicks: positionTicks
                },
                config
            );
            return { success: res !== null };
        } else if (action === 'stop') {
            const stopRes = await makeApiCall(
                `${config.serverUrl}/Sessions/Playing/Stopped`,
                'post',
                {},
                {
                    ItemId: resolved.itemId,
                    MediaSourceId: resolved.mediaSourceId,
                    PlaySessionId: playSessionId,
                    PositionTicks: positionTicks
                },
                config
            );

            let playedOk = true;
            // Stremio specification: Playing past threshold does not send a separate watched event,
            // derive it from currentTime and duration on stop (>= 90% threshold).
            if (durationMs > 0 && (currentTimeMs / durationMs >= 0.90) && config.syncWatched !== false) {
                const playedRes = await makeApiCall(
                    `${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/PlayedItems/${encodeURIComponent(resolved.itemId)}`,
                    'post',
                    {},
                    null,
                    config
                );
                playedOk = playedRes !== null;
            }
            return { success: stopRes !== null && playedOk };
        }
    } catch {
        return { success: false };
    }

    return { success: true };
}

/**
 * Handles Stremio library events (libraryAdd, libraryRemove, watched, unwatched).
 * Synchronizes watch status or favorites with Emby server.
 * @param {string} id - Base media identifier (e.g. "tt0092086").
 * @param {string|object} extraArgs - Action and parameters.
 * @param {object} config - Configuration object.
 * @returns {Promise<{ success: boolean }>}
 */
/**
 * Resolves or auto-creates a playlist by name for the given user.
 * Results are cached in playlistCache to minimize API calls.
 * @param {string} playlistName - Name of the playlist (e.g. "Stremio Movies").
 * @param {object} config - Emby configuration.
 * @returns {Promise<string|null>} Playlist ID or null on failure.
 */
async function getOrCreatePlaylist(playlistName, config) {
    if (!playlistName || !config?.serverUrl || !config?.userId || !config?.accessToken) return null;

    const cacheKey = `playlist:${getTenantKey(config)}:${playlistName.toLowerCase().trim()}`;
    const cachedId = playlistCache.get(cacheKey);
    if (cachedId) return cachedId;

    try {
        // Query existing playlists
        const res = await makeApiCall(`${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/Items`, 'get', {
            IncludeItemTypes: 'Playlist',
            Recursive: true
        }, null, config);

        const items = res?.Items || [];
        const existing = items.find(p => p.Name?.toLowerCase().trim() === playlistName.toLowerCase().trim());
        if (existing?.Id) {
            playlistCache.set(cacheKey, String(existing.Id));
            return String(existing.Id);
        }

        // Auto-create playlist if it does not exist (MediaType required by Emby REST API when Ids are omitted)
        const createRes = await makeApiCall(`${config.serverUrl}/Playlists`, 'post', {
            Name: playlistName,
            UserId: config.userId,
            MediaType: 'Video'
        }, null, config);

        const newId = createRes?.Id ? String(createRes.Id) : null;
        if (newId) {
            playlistCache.set(cacheKey, newId);
            return newId;
        }
    } catch {
        // Silent error
    }

    return null;
}

/**
 * Appends an item to an Emby playlist with duplicate detection.
 * @param {string} playlistId - Emby playlist ID.
 * @param {string} itemId - Emby item ID to add.
 * @param {object} config - Emby configuration.
 * @returns {Promise<{ success: boolean, alreadyExists?: boolean }>}
 */
async function addMediaToPlaylist(playlistId, itemId, config) {
    if (!playlistId || !itemId || !config?.serverUrl || !config?.userId) return { success: false };

    try {
        const encodedPlaylistId = encodeURIComponent(playlistId);
        // Check if item already exists in playlist to avoid duplicates
        const itemsRes = await makeApiCall(`${config.serverUrl}/Playlists/${encodedPlaylistId}/Items`, 'get', {
            UserId: config.userId,
            Fields: 'SeriesId'
        }, null, config);
        if (itemsRes === null) {
            return { success: false };
        }

        const items = itemsRes?.Items || [];
        if (items.some(i => String(i.Id) === String(itemId) || String(i.SeriesId) === String(itemId))) {
            return { success: true, alreadyExists: true };
        }

        const addRes = await makeApiCall(`${config.serverUrl}/Playlists/${encodedPlaylistId}/Items`, 'post', {
            Ids: itemId,
            UserId: config.userId
        }, null, config);

        return { success: addRes !== null };
    } catch {
        return { success: false };
    }
}

/**
 * Removes an item from an Emby playlist by finding its entry ID (PlaylistItemId).
 * Handles both direct items and series (removing all episodes belonging to the series).
 * @param {string} playlistId - Emby playlist ID.
 * @param {string} itemId - Emby item ID to remove.
 * @param {object} config - Emby configuration.
 * @returns {Promise<{ success: boolean }>}
 */
async function removeMediaFromPlaylist(playlistId, itemId, config) {
    if (!playlistId || !itemId || !config?.serverUrl || !config?.userId) return { success: false };

    try {
        const encodedPlaylistId = encodeURIComponent(playlistId);
        const itemsRes = await makeApiCall(`${config.serverUrl}/Playlists/${encodedPlaylistId}/Items`, 'get', {
            UserId: config.userId,
            Fields: 'SeriesId'
        }, null, config);
        if (itemsRes === null) {
            return { success: false };
        }

        const items = itemsRes?.Items || [];
        const matchingEntries = items.filter(i => String(i.Id) === String(itemId) || String(i.SeriesId) === String(itemId));
        if (matchingEntries.length > 0) {
            const entryIds = matchingEntries.map(e => e.PlaylistItemId).filter(Boolean).join(',');
            if (entryIds) {
                const delRes = await makeApiCall(`${config.serverUrl}/Playlists/${encodedPlaylistId}/Items`, 'delete', {
                    EntryIds: entryIds,
                    UserId: config.userId
                }, null, config);
                return { success: delRes !== null };
            }
        }

        return { success: true };
    } catch {
        return { success: false };
    }
}

/**
 * Handles incoming Stremio library event: /library/{type}/{id}/{extraArgs}.json.
 * Synchronizes watch status, favorites, or playlists with Emby server.
 * @param {string} id - Base media identifier (e.g. "tt0092086", "tt0944947").
 * @param {string|object} extraArgs - Action and parameters.
 * @param {object} config - Configuration object.
 * @param {string|null} [typeHint=null] - Optional Stremio type ('movie', 'series', 'tv').
 * @returns {Promise<{ success: boolean }>}
 */
async function handleLibraryEvent(id, extraArgs, config, typeHint = null) {
    if (!config?.serverUrl || !config?.userId || !config?.accessToken) {
        return { success: false };
    }

    const extra = typeof extraArgs === 'string' ? common.parseExtraArgs(extraArgs) : (extraArgs || {});
    const action = extra.action;
    if (!action) return { success: true };

    try {
        // 1. Library add / remove -> Favorites and/or Playlists
        if (action === 'libraryAdd' || action === 'libraryRemove') {
            const resolved = await resolveEmbyItem(id, config, typeHint);
            if (!resolved?.itemId) {
                return { success: true };
            }

            const isMovie = (typeHint === 'movie' || resolved.itemType === ITEM_TYPE_MOVIE || resolved.itemType === 'movie') &&
                            typeHint !== 'series' && typeHint !== 'tv' &&
                            resolved.itemType !== ITEM_TYPE_SERIES && resolved.itemType !== ITEM_TYPE_EPISODE;

            let allOk = true;

            // A. Sync to Emby Favorites
            if (config.syncFavorites === true) {
                const method = (action === 'libraryAdd') ? 'post' : 'delete';
                const favRes = await makeApiCall(
                    `${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/FavoriteItems/${encodeURIComponent(resolved.itemId)}`,
                    method,
                    {},
                    null,
                    config
                );
                if (favRes === null) allOk = false;
            }

            // B. Sync to Emby Playlist(s)
            if (config.syncPlaylist === true) {
                let targetPlaylistId = null;

                if (config.playlistMode === 'existing') {
                    targetPlaylistId = isMovie ? config.moviePlaylistId : config.seriesPlaylistId;
                } else {
                    // Default: 'separate' auto-created playlists
                    const targetName = isMovie
                        ? (config.moviePlaylistName || 'Stremio Movies')
                        : (config.seriesPlaylistName || 'Stremio Shows');
                    targetPlaylistId = await getOrCreatePlaylist(targetName, config);
                }

                if (targetPlaylistId) {
                    const plRes = (action === 'libraryAdd')
                        ? await addMediaToPlaylist(targetPlaylistId, resolved.itemId, config)
                        : await removeMediaFromPlaylist(targetPlaylistId, resolved.itemId, config);
                    if (!plRes?.success) allOk = false;
                } else if (config.playlistMode !== 'existing') {
                    allOk = false;
                }
            }

            return { success: allOk };
        }

        // 2. Watched / Unwatched
        if (action === 'watched' || action === 'unwatched') {
            if (config.syncWatched === false) {
                return { success: true };
            }

            const isWatched = (action === 'watched');
            const method = isWatched ? 'post' : 'delete';

            if (extra.videoId) {
                // Batch episode list (capped at 100 to prevent resource exhaustion)
                const videoIds = extra.videoId.split(',').map(s => s.trim()).filter(Boolean).slice(0, 100);
                const batchSize = 5;
                let allOk = true;
                for (let i = 0; i < videoIds.length; i += batchSize) {
                    const batch = videoIds.slice(i, i + batchSize);
                    const settled = await Promise.allSettled(batch.map(async (vId) => {
                        const resolved = await resolveEmbyItem(vId, config, typeHint);
                        if (resolved?.itemId) {
                            const res = await makeApiCall(
                                `${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/PlayedItems/${encodeURIComponent(resolved.itemId)}`,
                                method,
                                {},
                                null,
                                config
                            );
                            if (res === null) return false;
                        }
                        return true;
                    }));
                    if (settled.some(r => r.status === 'rejected' || r.value === false)) {
                        allOk = false;
                    }
                }
                return { success: allOk };
            } else {
                // Single item (movie or entire show)
                const resolved = await resolveEmbyItem(id, config, typeHint);
                if (resolved?.itemId) {
                    const res = await makeApiCall(
                        `${config.serverUrl}/Users/${encodeURIComponent(config.userId)}/PlayedItems/${encodeURIComponent(resolved.itemId)}`,
                        method,
                        {},
                        null,
                        config
                    );
                    return { success: res !== null };
                }
            }
        }
    } catch {
        return { success: false };
    }

    return { success: true };
}


// --- Exports ---
module.exports = {
    getStream,
    findEpisodeItems,
    resolveEmbyItem,
    handlePlayerEvent,
    handleLibraryEvent,
    getOrCreatePlaylist,
    addMediaToPlaylist,
    removeMediaFromPlaylist,
    httpAgent,
    httpsAgent,
    closeHttpAgents,
    parseMediaId: common.parseMediaId,
    deduplicateAndSortStreams: common.deduplicateAndSortStreams
};

