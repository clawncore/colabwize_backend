import crypto from "crypto";
import logger from "../monitoring/logger";

const REGION = "auto";
const SERVICE = "s3";

export interface R2ObjectConfig {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

function readConfig(): R2ObjectConfig | null {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = process.env.R2_BUCKET?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  return { accountId, accessKeyId, secretAccessKey, bucket };
}

function sha256(value: Buffer | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return crypto.createHmac("sha256", key).update(value).digest();
}

function encodePath(value: string): string {
  return value
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function signingKey(secret: string, dateStamp: string): Buffer {
  const dateKey = hmac(`AWS4${secret}`, dateStamp);
  const regionKey = hmac(dateKey, REGION);
  const serviceKey = hmac(regionKey, SERVICE);
  return hmac(serviceKey, "aws4_request");
}

function canonicalQuery(query: Record<string, string>): string {
  return Object.keys(query)
    .sort()
    .map((key) => `${awsEncode(key)}=${awsEncode(query[key])}`)
    .join("&");
}

interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

function signRequest(
  config: R2ObjectConfig,
  method: string,
  key: string,
  query: Record<string, string>,
  headers: Record<string, string>,
  payloadHash: string,
): SignedRequest {
  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const signedHeaderMap: Record<string, string> = {
    ...headers,
    host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
  };
  const signedHeaderNames = Object.keys(signedHeaderMap).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${signedHeaderMap[name].trim()}\n`)
    .join("");
  const canonicalUri = key
    ? `/${encodePath(config.bucket)}/${encodePath(key)}`
    : `/${encodePath(config.bucket)}`;
  const queryString = canonicalQuery(query);
  const canonicalRequest = [
    method,
    canonicalUri,
    queryString,
    canonicalHeaders,
    signedHeaderNames.join(";"),
    payloadHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256(canonicalRequest),
  ].join("\n");
  const signature = crypto
    .createHmac("sha256", signingKey(config.secretAccessKey, dateStamp))
    .update(stringToSign)
    .digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`;
  return {
    url: `https://${host}${canonicalUri}${queryString ? `?${queryString}` : ""}`,
    headers: {
      ...signedHeaderMap,
      Authorization: authorization,
    },
  };
}

function errorCode(xml: string): string | null {
  return xml.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? null;
}

/**
 * Stable app URL for an object. The handler redirects to a short-lived R2
 * link, so a manuscript can keep this address without making the bucket public.
 */
export function mediaUrlForKey(key: string): string {
  const base = (process.env.BACKEND_URL || "http://localhost:3001").replace(
    /\/$/,
    "",
  );
  return `${base}/api/media/${encodePath(key)}`;
}

export function isSafeObjectKey(key: string): boolean {
  if (!key || key.length > 1024) return false;
  if (key.startsWith("/") || key.includes("..") || key.includes("\\")) {
    return false;
  }
  return /^[A-Za-z0-9._~()+\- /]+$/.test(key);
}

export class R2Storage {
  static enabled(): boolean {
    return readConfig() !== null;
  }

  static async put(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    const config = readConfig();
    if (!config) throw new Error("R2 is not configured");
    const payloadHash = sha256(body);
    const signed = signRequest(
      config,
      "PUT",
      key,
      {},
      { "content-type": contentType || "application/octet-stream" },
      payloadHash,
    );
    const response = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: new Uint8Array(body),
    });
    if (!response.ok) {
      const code = errorCode(await response.text());
      logger.error("R2 upload failed", { key, status: response.status, code });
      throw new Error(`R2 upload failed (${code || response.status})`);
    }
  }

  static async get(key: string): Promise<Buffer | null> {
    const config = readConfig();
    if (!config) return null;
    const signed = signRequest(config, "GET", key, {}, {}, sha256(""));
    const response = await fetch(signed.url, { method: "GET", headers: signed.headers });
    if (response.status === 404) return null;
    if (!response.ok) {
      const code = errorCode(await response.text());
      logger.error("R2 download failed", { key, status: response.status, code });
      throw new Error(`R2 download failed (${code || response.status})`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  static async exists(key: string): Promise<boolean> {
    const config = readConfig();
    if (!config) return false;
    const signed = signRequest(config, "HEAD", key, {}, {}, sha256(""));
    const response = await fetch(signed.url, { method: "HEAD", headers: signed.headers });
    if (response.status === 404) return false;
    if (!response.ok) {
      logger.error("R2 head failed", { key, status: response.status });
      return false;
    }
    return true;
  }

  /** True only when this call removed an object. A missing object returns false. */
  static async delete(key: string): Promise<boolean> {
    const config = readConfig();
    if (!config) return false;
    const signed = signRequest(config, "DELETE", key, {}, {}, sha256(""));
    const response = await fetch(signed.url, {
      method: "DELETE",
      headers: signed.headers,
    });
    if (response.status === 204 || response.status === 200) return true;
    if (response.status === 404) return false;
    logger.error("R2 delete failed", { key, status: response.status });
    return false;
  }

  /** Lets browsers follow a signed GET. The bucket stays private. */
  static async ensureCors(): Promise<void> {
    const config = readConfig();
    if (!config) return;
    const body = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>*</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>`,
    );
    const signed = signRequest(
      config,
      "PUT",
      "",
      { cors: "" },
      { "content-type": "application/xml" },
      sha256(body),
    );
    const response = await fetch(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: new Uint8Array(body),
    });
    if (!response.ok) {
      const code = errorCode(await response.text());
      logger.warn("R2 CORS was not updated", { status: response.status, code });
    }
  }

  static async presignGet(
    key: string,
    expiresInSeconds: number,
    downloadName?: string,
  ): Promise<string> {
    const config = readConfig();
    if (!config) throw new Error("R2 is not configured");
    const expires = Math.min(Math.max(expiresInSeconds, 1), 60 * 60 * 24 * 7);
    const host = `${config.accountId}.r2.cloudflarestorage.com`;
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const credentialScope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
    const query: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${config.accessKeyId}/${credentialScope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(expires),
      "X-Amz-SignedHeaders": "host",
    };
    if (downloadName) {
      const safeName = downloadName.replace(/["\r\n]/g, "");
      query["response-content-disposition"] = `attachment; filename="${safeName}"`;
    }
    const canonicalUri = `/${encodePath(config.bucket)}/${encodePath(key)}`;
    const queryString = canonicalQuery(query);
    const canonicalRequest = [
      "GET",
      canonicalUri,
      queryString,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256(canonicalRequest),
    ].join("\n");
    const signature = crypto
      .createHmac("sha256", signingKey(config.secretAccessKey, dateStamp))
      .update(stringToSign)
      .digest("hex");
    return `https://${host}${canonicalUri}?${queryString}&X-Amz-Signature=${signature}`;
  }
}
