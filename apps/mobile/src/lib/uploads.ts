// Attachments being uploaded for a reply or a new conversation. Each picked file goes straight to R2 with a ticket
// from `inbox:generateUploadUrl` (Ember's `client.files.upload`: one presigned PUT, or parallel multipart parts above
// 32 MiB), while the member keeps typing; sending waits until every file is ready. The bytes never pass through JS
// memory as a whole: `fetch(uri).blob()` is a native Blob, sliced per part.
import { useEmberClient } from "@freecorps/ember-react-native";
import * as DocumentPicker from "expo-document-picker";
import { useCallback, useEffect, useRef, useState } from "react";

/** A file of a send or draft. `size`: its bytes when known (a draft's files carry the server's; the server ignores a client's). */
export type AttachmentArg = { file: string; filename: string; contentType: string; size?: number };

export type Upload = {
  id: string;
  name: string;
  type: string;
  size: number;
  loaded: number;
  status: "uploading" | "ready" | "failed";
  file?: string;
  error?: string;
};

/** Uploads one picked file; resolves to its file id. Injectable for tests. */
export type UploadOne = (o: { uri: string; contentType: string; onProgress(loaded: number): void; signal: AbortSignal }) => Promise<string>;

export function useUploadOne(): UploadOne {
  const client = useEmberClient() as any;
  return useCallback(
    async ({ uri, contentType, onProgress, signal }) => {
      const blob = await (await fetch(uri)).blob();
      const r = await client.files.upload(blob, { mutation: "inbox:generateUploadUrl", contentType, sha256: false, onProgress: (p: { loaded: number }) => onProgress(p.loaded), signal });
      if (r.state !== "ready") throw new Error(`upload not confirmed (${r.state})`);
      return r.storageId as string;
    },
    [client],
  );
}

export type PickedFile = { uri: string; name: string; mimeType?: string | null; size?: number | null };

export async function pickFiles(): Promise<PickedFile[]> {
  const r = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
  return r.canceled ? [] : r.assets;
}

/** The uploads of one draft: add picked files, remove one (aborts it), and what to send once all are ready. */
export function useUploads(uploadOne: UploadOne, pick: () => Promise<PickedFile[]> = pickFiles) {
  const [items, setItems] = useState<Upload[]>([]);
  const aborts = useRef(new Map<string, AbortController>());
  const seq = useRef(0);
  useEffect(() => () => aborts.current.forEach((a) => a.abort()), []);
  const patch = (id: string, p: Partial<Upload>) => setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...p } : x)));

  const sources = useRef(new Map<string, PickedFile>());
  const start = useCallback((id: string, f: PickedFile) => {
    if (aborts.current.has(id)) return;
    const type = f.mimeType || "application/octet-stream";
    const ac = new AbortController();
    aborts.current.set(id, ac);
    sources.current.set(id, f);
    const item: Upload = { id, name: f.name, type, size: f.size ?? 0, loaded: 0, status: "uploading" };
    setItems((xs) => xs.some((x) => x.id === id) ? xs.map((x) => x.id === id ? item : x) : [...xs, item]);
    void uploadOne({ uri: f.uri, contentType: type, onProgress: (loaded) => patch(id, { loaded }), signal: ac.signal })
      .then((file) => {
        sources.current.delete(id);
        if (!ac.signal.aborted) patch(id, { status: "ready", file, loaded: f.size ?? 0 });
      })
      .catch((e: unknown) => {
        if (!ac.signal.aborted) patch(id, { status: "failed", error: e instanceof Error ? e.message : String(e) });
      })
      .finally(() => aborts.current.delete(id));
  }, [uploadOne]);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; sources.current.clear(); };
  }, []);
  const add = useCallback(async (picker = pick) => {
    const files = await picker();
    if (!live.current) return;
    for (const f of files) start(`u${++seq.current}`, f);
  }, [pick, start]);
  const retry = useCallback((id: string) => {
    const file = sources.current.get(id);
    if (file) start(id, file);
  }, [start]);

  const remove = useCallback((id: string) => {
    sources.current.delete(id);
    aborts.current.get(id)?.abort();
    setItems((xs) => xs.filter((x) => x.id !== id));
  }, []);
  /** Files already uploaded (a restored draft, an undone send): shown as ready. */
  const restore = useCallback((files: readonly AttachmentArg[]) => {
    if (!files.length) return;
    setItems((xs) => {
      const have = new Set(xs.map((x) => x.file));
      const more = files.filter((f) => !have.has(f.file)).map((f) => ({ id: `u${++seq.current}`, name: f.filename, type: f.contentType, size: f.size ?? 0, loaded: f.size ?? 0, status: "ready" as const, file: f.file }));
      return [...xs, ...more];
    });
  }, []);
  const clear = useCallback(() => {
    aborts.current.forEach((a) => a.abort());
    sources.current.clear();
    setItems([]);
  }, []);

  const busy = items.some((x) => x.status === "uploading");
  const failed = items.some((x) => x.status === "failed");
  // With the size when known (a draft's stored one, or the picked file's), so a restored draft or an undone send
  // knows whether it may be scheduled.
  const attachments: AttachmentArg[] = items.filter((x) => x.status === "ready").map((x) => ({ file: x.file!, filename: x.name, contentType: x.type, ...(x.size ? { size: x.size } : {}) }));
  return { items, add, retry, remove, restore, clear, busy, failed, attachments };
}
