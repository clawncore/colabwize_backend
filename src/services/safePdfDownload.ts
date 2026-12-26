import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/** Thrown for problems the user can act on (bad link, not a PDF, too large). */
export class PdfDownloadError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PdfDownloadError";
  }
}

const MAX_REDIRECTS = 4;
const REQUEST_TIMEOUT_MS = 25_000;

function isPrivateIpv4(parts: number[]): boolean {
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 // multicast and reserved
  );
}

/** True for any address that must never be reached from the server. */
export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    return isPrivateIpv4(address.split(".").map(Number));
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIpv4(mapped[1].split(".").map(Number));
    const first = parseInt(lower.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return true; // not an IP at all: refuse
}

interface ResolvedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

async function resolvePublicTarget(rawUrl: string): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PdfDownloadError("IMPORT_BAD_LINK", "That does not look like a valid link.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PdfDownloadError("IMPORT_BAD_LINK", "Only http and https links can be imported.");
  }
  if (url.username || url.password) {
    throw new PdfDownloadError("IMPORT_BAD_LINK", "Links with a username or password are not supported.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");

  const records = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await dns.promises.lookup(hostname, { all: true }).catch(() => []);
  if (records.length === 0) {
    throw new PdfDownloadError("IMPORT_UNREACHABLE", "We could not reach that address.");
  }
  if (records.some((record) => isPrivateAddress(record.address))) {
    throw new PdfDownloadError("IMPORT_BAD_LINK", "That address is not allowed.");
  }
  const chosen = records[0];
  return { url, address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

interface RawResponse {
  status: number;
  location?: string;
  contentLength?: number;
  chunks: Buffer[];
}

/** One request, pinned to the address we already validated (no second DNS lookup). */
function requestOnce(target: ResolvedTarget, maxBytes: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const transport = target.url.protocol === "https:" ? https : http;
    const request = transport.request(
      target.url,
      {
        method: "GET",
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          Accept: "application/pdf,*/*;q=0.5",
          "User-Agent": "ColabWize/1.0 (paper import; support@colabwize.com)",
        },
        lookup: (_hostname, options, callback) => {
          if (options && (options as { all?: boolean }).all) {
            (callback as (err: null, addresses: { address: string; family: number }[]) => void)(null, [
              { address: target.address, family: target.family },
            ]);
          } else {
            callback(null, target.address, target.family);
          }
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          resolve({ status, location: response.headers.location, chunks: [] });
          return;
        }
        const declared = Number(response.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          response.destroy();
          reject(new PdfDownloadError("IMPORT_TOO_LARGE", "That file is larger than your plan allows."));
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        response.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            response.destroy();
            reject(new PdfDownloadError("IMPORT_TOO_LARGE", "That file is larger than your plan allows."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve({ status, chunks }));
        response.on("error", reject);
      },
    );
    request.on("timeout", () => {
      request.destroy();
      reject(new PdfDownloadError("IMPORT_UNREACHABLE", "The site took too long to respond."));
    });
    request.on("error", (error) => {
      reject(
        error instanceof PdfDownloadError
          ? error
          : new PdfDownloadError("IMPORT_UNREACHABLE", "We could not download that file."),
      );
    });
    request.end();
  });
}

/**
 * Downloads a PDF from a public address. It follows a few redirects, checks every
 * hop against private networks, caps the size and confirms the bytes are a PDF.
 */
export async function downloadPublicPdf(rawUrl: string, maxBytes: number): Promise<Buffer> {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const target = await resolvePublicTarget(current);
    const response = await requestOnce(target, maxBytes);

    if (response.status >= 300 && response.status < 400) {
      if (!response.location) {
        throw new PdfDownloadError("IMPORT_UNREACHABLE", "The link redirects somewhere we cannot follow.");
      }
      current = new URL(response.location, target.url).toString();
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw new PdfDownloadError(
        "IMPORT_NOT_OPEN_ACCESS",
        "That paper is behind a paywall or login. Download it yourself and upload the file instead.",
      );
    }
    if (response.status !== 200) {
      throw new PdfDownloadError("IMPORT_UNREACHABLE", `The site answered with an error (${response.status}).`);
    }

    const body = Buffer.concat(response.chunks);
    if (!body.subarray(0, 1024).includes("%PDF-")) {
      throw new PdfDownloadError(
        "IMPORT_NOT_A_PDF",
        "That link does not lead straight to a PDF. Open it, download the PDF and upload the file instead.",
      );
    }
    return body;
  }
  throw new PdfDownloadError("IMPORT_UNREACHABLE", "The link redirects too many times.");
}
