/**
 * Upload-token broker for the media worker. The worker never holds the Blob read-write token:
 * it proves itself with WORKER_UPLOAD_SECRET and receives a short-lived token that can write
 * exactly one content-addressed path (media/<sha256>.mp4 or .png), of that one media type.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { generateClientTokenFromReadWriteToken } from "@vercel/blob/client";

const same = (a: string, b: string) => {
  const h = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(h(a), h(b));
};

export function workerAuthorized(header: string | undefined): boolean {
  const secret = process.env.WORKER_UPLOAD_SECRET;
  if (!secret || secret.length < 32) return false; // fail closed on a missing or weak secret
  return same((header ?? "").replace(/^Bearer\s+/i, ""), secret);
}

export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
/** Self-contained (this file deploys as a function on its own): mirrors MEDIA_TYPES in src/storage. */
export const UPLOAD_TYPES: Record<string, string> = { "video/mp4": "mp4", "image/png": "png" };

type Req = { method?: string; headers: Record<string, string | string[] | undefined>; body?: unknown };
type Res = { setHeader(k: string, v: string): void; statusCode: number; end(b: string): void };

export default async function handler(req: Req, res: Res) {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  const reply = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  const auth = req.headers.authorization;
  if (!workerAuthorized(Array.isArray(auth) ? auth[0] : auth)) return reply(401, { error: "unauthorized" });
  const body = (req.body as { key?: unknown; contentType?: unknown } | undefined) ?? {};
  const { key } = body;
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return reply(400, { error: "key must be a sha256 hex string" });
  // Older workers send no type and only ever upload video.
  const contentType = body.contentType ?? "video/mp4";
  const ext = typeof contentType === "string" ? UPLOAD_TYPES[contentType] : undefined;
  if (!ext) return reply(400, { error: `contentType must be one of ${Object.keys(UPLOAD_TYPES).join(", ")}` });
  const pathname = `media/${key}.${ext}`;
  try {
    const clientToken = await generateClientTokenFromReadWriteToken({
      pathname,
      allowedContentTypes: [contentType as string],
      maximumSizeInBytes: MAX_UPLOAD_BYTES,
      validUntil: Date.now() + 10 * 60_000,
      addRandomSuffix: false,
      allowOverwrite: true,
    });
    return reply(200, { pathname, clientToken });
  } catch (err) {
    console.error(err);
    return reply(503, { error: "blob storage unavailable" });
  }
}
