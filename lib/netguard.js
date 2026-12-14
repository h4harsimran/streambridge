"use strict";

/**
 * Outbound address guard.
 *
 * The server URL comes from the user, so without a check the addon can be
 * pointed at loopback, private networks, link-local metadata services or the
 * host's own internal services. This refuses any connection whose destination
 * is not a public unicast address. The check runs on the address actually
 * connected to (after DNS), so DNS rebinding and redirects are covered as well.
 *
 * Self-hosting next to your server on a home network? Set
 * ALLOW_PRIVATE_ADDRESSES=true to switch the guard off.
 */

const net = require("net");
const dns = require("dns");
const http = require("http");
const https = require("https");

// Separate lists: a single BlockList matches IPv4 addresses against the
// IPv4-mapped IPv6 rules too, which would refuse every IPv4 address.
const blocked4 = new net.BlockList();
const blocked6 = new net.BlockList();

const IPV4_BLOCKED = [
  ["0.0.0.0", 8],        // "this" network
  ["10.0.0.0", 8],       // private
  ["100.64.0.0", 10],    // carrier-grade NAT
  ["127.0.0.0", 8],      // loopback
  ["169.254.0.0", 16],   // link-local, cloud metadata
  ["172.16.0.0", 12],    // private
  ["192.0.0.0", 24],     // IETF protocol assignments
  ["192.0.2.0", 24],     // documentation
  ["192.88.99.0", 24],   // 6to4 relay anycast
  ["192.168.0.0", 16],   // private
  ["198.18.0.0", 15],    // benchmarking
  ["198.51.100.0", 24],  // documentation
  ["203.0.113.0", 24],   // documentation
  ["224.0.0.0", 4],      // multicast
  ["240.0.0.0", 4]       // reserved, broadcast
];

// IPv6 is allowlisted: only global unicast (2000::/3) can pass, which already
// excludes loopback, unspecified, IPv4-mapped/translated/compatible, NAT64,
// discard, unique local, link-local, site-local and multicast. These are the
// special-purpose ranges that sit inside 2000::/3.
const IPV6_GLOBAL_UNICAST = ["2000::", 3];
const IPV6_BLOCKED = [
  ["2001::", 23],        // IETF protocol assignments (Teredo, benchmarking, ORCHID, ...)
  ["2001:db8::", 32],    // documentation
  ["2002::", 16],        // 6to4
  ["3fff::", 20]         // documentation
];

for (const [addr, prefix] of IPV4_BLOCKED) blocked4.addSubnet(addr, prefix, "ipv4");
const allowed6 = new net.BlockList();
allowed6.addSubnet(IPV6_GLOBAL_UNICAST[0], IPV6_GLOBAL_UNICAST[1], "ipv6");
for (const [addr, prefix] of IPV6_BLOCKED) blocked6.addSubnet(addr, prefix, "ipv6");

function stripBrackets(host) {
  return String(host || "").replace(/^\[/, "").replace(/\]$/, "");
}

/**
 * True when the address must not be connected to. Anything that does not parse
 * as an IP address is refused (fail closed).
 * @param {string} address
 * @returns {boolean}
 */
function isBlockedAddress(address) {
  const ip = stripBrackets(address);
  if (ip.includes("%")) return true; // zoned IPv6, always link-local scope
  const family = net.isIP(ip);
  if (family === 4) return blocked4.check(ip, "ipv4");
  if (family === 6) return !allowed6.check(ip, "ipv6") || blocked6.check(ip, "ipv6");
  return true;
}

// The message never names the destination: after a redirect it could be a
// private hostname the user should not learn.
function refusal() {
  const err = new Error("Refusing to connect: the server address must be public");
  err.code = "ERR_ADDRESS_NOT_PUBLIC";
  return err;
}

/**
 * dns.lookup replacement that refuses a name if ANY of its addresses is
 * blocked, so a name cannot mix a public and a private answer.
 */
function guardedLookup(hostname, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = {};
  } else if (typeof options === "number") {
    options = { family: options };
  } else {
    options = options || {};
  }

  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return callback(refusal());
    }
    if (addresses.some(a => isBlockedAddress(a.address))) {
      return callback(refusal());
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/**
 * Opt-out for self-hosted installs that reach the media server on a private
 * network. Read on every connection rather than at startup, so a value loaded
 * later from .env is honoured.
 */
function privateAddressesAllowed() {
  return /^(1|true|yes)$/i.test(String(process.env.ALLOW_PRIVATE_ADDRESSES || "").trim());
}

/**
 * Wraps an http(s).Agent so every new socket is checked: literal IP hosts
 * directly (Node skips lookup for them), names through guardedLookup.
 * @param {http.Agent} agent
 */
function guardAgent(agent) {
  if (!agent || agent.__addressGuarded) return agent;
  const original = agent.createConnection;
  agent.createConnection = function guardedCreateConnection(options, callback) {
    if (privateAddressesAllowed()) return original.call(this, options, callback);
    const host = stripBrackets(options && (options.host || options.hostname));
    if (net.isIP(host)) {
      if (isBlockedAddress(host)) {
        // Agent#addRequest has already created an empty pool entry for this
        // destination; no socket will ever close to remove it, so drop it here.
        const key = options && options._agentKey;
        if (key && Array.isArray(this.sockets[key]) && this.sockets[key].length === 0) {
          delete this.sockets[key];
        }
        const err = refusal();
        if (typeof callback === "function") {
          process.nextTick(callback, err);
          return undefined;
        }
        throw err;
      }
      return original.call(this, options, callback);
    }
    return original.call(this, { ...options, lookup: guardedLookup }, callback);
  };
  Object.defineProperty(agent, "__addressGuarded", { value: true });
  return agent;
}

/**
 * Guards the agents used for media-server requests. Process-wide networking
 * (global agents, proxy settings) is left alone.
 * @param {http.Agent[]} agents
 */
function guardAgents(agents = []) {
  for (const agent of agents) guardAgent(agent);
}

/**
 * The axios `proxy` setting for media-server requests. A proxy would make the
 * connection to the proxy rather than the server, so the guard would check the
 * wrong address: with the guard on, requests go direct. With the opt-out set,
 * axios keeps its usual proxy handling.
 * @returns {false|undefined}
 */
function proxySetting() {
  return privateAddressesAllowed() ? undefined : false;
}

module.exports = { guardAgents, guardAgent, guardedLookup, isBlockedAddress, privateAddressesAllowed, proxySetting };
