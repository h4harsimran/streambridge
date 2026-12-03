/**
 * Escapes special RegExp characters in a literal string.
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redact server URL for safe logging. Never log user's host, domain, path,
 * or any credentials that might appear in the URL (e.g. user:pass@host).
 * @param {string} url - Raw URL (e.g. serverUrl from request).
 * @returns {string} Always "[SERVER]" for any URL-like or invalid input.
 */
function redactServerUrl(url) {
  if (url == null || typeof url !== "string") return "[SERVER]";
  const trimmed = url.trim();
  if (trimmed === "") return "[SERVER]";
  // Redact entire URL so we never leak host, port, path, or userinfo (user:pass@host)
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return "[SERVER]";
  }
  return "[SERVER]";
}

/**
 * Redacts explicit secret values (tokens, passwords, server URLs/hosts) as well as
 * common credential patterns (api_key/token/pw query params, auth headers, URL userinfo).
 * @param {string|Error|unknown} input - Arbitrary message or Error object.
 * @param {Array<string>} [knownSecrets=[]] - Known secret values to strip before regex pass.
 * @returns {string} Redacted string safe for logs and HTTP error responses.
 */
function redactSecrets(input, knownSecrets = []) {
  let text = input instanceof Error ? input.message : String(input ?? "");

  const expanded = new Set();
  for (const raw of (knownSecrets || [])) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length < 4) continue;
    expanded.add(trimmed);
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.host && parsed.host.length >= 4) expanded.add(parsed.host);
        if (parsed.hostname && parsed.hostname.length >= 4) expanded.add(parsed.hostname);
      } catch {
        // Ignore unparseable URL
      }
    }
  }

  const secrets = Array.from(expanded).sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    text = text.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }

  // Redact query parameters commonly carrying credentials
  text = text.replace(/([?&](?:api_key|token|access_token|x-emby-token|password|pw)=)[^&\s"'`]+/gi, "$1[REDACTED]");

  // Redact Token="..." inside MediaBrowser/X-Emby-Authorization headers
  text = text.replace(/(Token=")[^"]*(")/gi, "$1[REDACTED]$2");

  // Redact X-Emby-Token or Bearer header-like strings
  text = text.replace(/(X-Emby-Token\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
  text = text.replace(/(Authorization\s*[:=]\s*Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]");

  // Redact userinfo in URLs (http://user:pass@host)
  text = text.replace(/(https?:\/\/)([^/\s:@]+:[^/\s@]+@)/gi, "$1[REDACTED]@");

  return text;
}

module.exports = { redactServerUrl, redactSecrets };
