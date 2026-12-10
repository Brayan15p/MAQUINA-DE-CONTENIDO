/**
 * Where rendered media live after the worker's scratch disk is gone.
 * Keys are content hashes, so an upload is idempotent and a stored object never changes.
 */
import { copyFile, mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface StoredObject { url: string; sizeBytes: number }

/** The only media types the pipeline stores, and the file extension each is stored under. */
export const MEDIA_TYPES = { "video/mp4": "mp4", "image/png": "png" } as const;
export type MediaType = keyof typeof MEDIA_TYPES;

export function extensionFor(contentType: string): string {
  const ext = MEDIA_TYPES[contentType as MediaType];
  if (!ext) throw new Error(`unsupported media type: ${contentType}`);
  return ext;
}

export interface ObjectStore {
  readonly name: string;
  put(key: string, filePath: string, contentType: string): Promise<StoredObject>;
}

/** Local directory; for tests and local runs. */
export class FsObjectStore implements ObjectStore {
  readonly name = "fs";
  constructor(private readonly root: string) {}
  async put(key: string, filePath: string, contentType: string): Promise<StoredObject> {
    const dest = resolve(join(this.root, `${key}.${extensionFor(contentType)}`));
    await mkdir(this.root, { recursive: true });
    await copyFile(filePath, dest);
    return { url: pathToFileURL(dest).href, sizeBytes: (await stat(dest)).size };
  }
}

/**
 * Vercel Blob (see docs/adr/0006-media-worker-and-blob.md). The worker asks the console's
 * /api/upload-token for a short-lived token scoped to one path, so it never holds the store's
 * read-write token. Needs CONSOLE_URL and WORKER_UPLOAD_SECRET.
 */
export class VercelBlobStore implements ObjectStore {
  readonly name = "vercel-blob";
  constructor(private readonly consoleUrl: string, private readonly workerSecret: string) {}
  async put(key: string, filePath: string, contentType: string): Promise<StoredObject> {
    const grant = await fetch(new URL("/api/upload-token", this.consoleUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${this.workerSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ key, contentType }),
    });
    if (!grant.ok) throw new Error(`upload token refused: HTTP ${grant.status}`);
    const { pathname, clientToken } = (await grant.json()) as { pathname: string; clientToken: string };
    const { put } = await import("@vercel/blob/client");
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(filePath);
    const r = await put(pathname, new Blob([bytes], { type: contentType }), { access: "public", token: clientToken, contentType });
    return { url: r.url, sizeBytes: bytes.length };
  }
}
