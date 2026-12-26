/**
 * SSRF-safe HTTP GET for user-supplied URLs.
 *
 * The free citation tool fetches arbitrary web pages on behalf of anonymous
 * users, so every request is validated:
 *  - only http(s), no credentials in the URL, no odd ports
 *  - the hostname is resolved and rejected if ANY address is private/reserved
 *    (checked at connect time via a custom `lookup`, which defeats DNS rebinding)
 *  - redirects are followed manually and re-validated on every hop
 *  - response size and request time are capped
 */
import axios from "axios";
import dns from "dns";
import http from "http";
import https from "https";
import net from "net";
import { LookupError } from "./types";

const BLOCKED = new net.BlockList();
// IPv4
BLOCKED.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("10.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("100.64.0.0", 10, "ipv4");
BLOCKED.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED.addSubnet("172.16.0.0", 12, "ipv4");
BLOCKED.addSubnet("192.0.0.0", 24, "ipv4");
BLOCKED.addSubnet("192.0.2.0", 24, "ipv4");
BLOCKED.addSubnet("192.168.0.0", 16, "ipv4");
BLOCKED.addSubnet("198.18.0.0", 15, "ipv4");
BLOCKED.addSubnet("198.51.100.0", 24, "ipv4");
BLOCKED.addSubnet("203.0.113.0", 24, "ipv4");
BLOCKED.addSubnet("224.0.0.0", 4, "ipv4");
BLOCKED.addSubnet("240.0.0.0", 4, "ipv4");
// IPv6
BLOCKED.addAddress("::", "ipv6");
BLOCKED.addAddress("::1", "ipv6");
BLOCKED.addSubnet("fc00::", 7, "ipv6");
BLOCKED.addSubnet("fe80::", 10, "ipv6");
BLOCKED.addSubnet("ff00::", 8, "ipv6");
BLOCKED.addSubnet("64:ff9b::", 96, "ipv6");
BLOCKED.addSubnet("2001:db8::", 32, "ipv6");

/** True when the address must never be contacted on behalf of a user. */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) — judge the embedded IPv4 address.
    const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedAddress(mapped[1]);
    return BLOCKED.check(address, "ipv6");
  }
  return BLOCKED.check(address, "ipv4");
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/** DNS lookup that refuses to resolve to private/reserved addresses. */
function guardedLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: LookupCallback,
): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as dns.LookupAddress[];
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      const blocked = new Error("Blocked address") as NodeJS.ErrnoException;
      blocked.code = "EBLOCKED";
      return callback(blocked, "", 0);
    }
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

const httpAgent = new http.Agent({ lookup: guardedLookup as net.LookupFunction });
const httpsAgent = new https.Agent({ lookup: guardedLookup as net.LookupFunction });

export interface SafeGetOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
}

export interface SafeGetResponse {
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
}

const DEFAULT_UA =
  "Mozilla/5.0 (compatible; ColabWizeCitationBot/1.0; +https://app.colabwize.com/citation-generator)";

/** Validate a user-supplied URL and return the parsed form (throws LookupError). */
export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LookupError("That doesn't look like a valid URL.", 400);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new LookupError("Only http(s) URLs can be cited.", 400);
  }
  if (url.username || url.password) {
    throw new LookupError("URLs containing credentials are not supported.", 400);
  }
  if (url.port && !["80", "443", "8080", "8443"].includes(url.port)) {
    throw new LookupError("That URL uses an unsupported port.", 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && isBlockedAddress(host)) {
    throw new LookupError("That address can't be accessed.", 400);
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new LookupError("That address can't be accessed.", 400);
  }
  return url;
}

export async function safeGet(rawUrl: string, options: SafeGetOptions = {}): Promise<SafeGetResponse> {
  const { timeoutMs = 8000, maxBytes = 1_500_000, maxRedirects = 5, headers = {} } = options;
  let current = parsePublicUrl(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let response;
    try {
      response = await axios.get<NodeJS.ReadableStream>(current.toString(), {
        responseType: "stream",
        timeout: timeoutMs,
        maxRedirects: 0,
        validateStatus: () => true,
        httpAgent,
        httpsAgent,
        headers: {
          "User-Agent": DEFAULT_UA,
          Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5",
          "Accept-Language": "en",
          ...headers,
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EBLOCKED") throw new LookupError("That address can't be accessed.", 400);
      throw new LookupError("We couldn't reach that page. Check the URL and try again.", 502);
    }

    const status = response.status;
    if (status >= 300 && status < 400 && response.headers.location) {
      (response.data as unknown as { destroy?: () => void }).destroy?.();
      current = parsePublicUrl(new URL(String(response.headers.location), current).toString());
      continue;
    }

    const contentType = String(response.headers["content-type"] ?? "");
    const body = await readCapped(response.data, maxBytes);
    return { finalUrl: current.toString(), status, contentType, body };
  }

  throw new LookupError("That page redirected too many times.", 502);
}

function readCapped(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > maxBytes) {
        // Metadata lives in <head>; a truncated body is fine.
        chunks.push(buf.subarray(0, Math.max(0, buf.length - (size - maxBytes))));
        (stream as unknown as { destroy?: () => void }).destroy?.();
        finish();
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}
