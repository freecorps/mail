// Attachments of a draft: progress while uploading, sending waits for all of them, a failed one blocks until removed,
// removing aborts the upload.
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("@freecorps/ember-react-native", () => ({ useEmberClient: () => ({}) }));

const { useUploads } = await import("../src/lib/uploads");
const { canSchedule } = await import("../src/model/schedule");

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

describe("useUploads", () => {
  it("progress, then ready: attachments carry file id, name and type; busy until all are done", async () => {
    const runs: Array<{ onProgress(n: number): void; done: ReturnType<typeof deferred<string>>; signal: AbortSignal }> = [];
    const uploadOne = vi.fn((o: any) => {
      const done = deferred<string>();
      runs.push({ onProgress: o.onProgress, done, signal: o.signal });
      return done.promise;
    });
    const pick = vi.fn(async () => [
      { uri: "file:///a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 1000 },
      { uri: "file:///b.mov", name: "b.mov", mimeType: null, size: 300 * 1024 * 1024 },
    ]);
    const { result } = renderHook(() => useUploads(uploadOne, pick));
    await act(() => result.current.add());
    expect(result.current.items.map((x) => [x.name, x.type, x.status])).toEqual([
      ["a.pdf", "application/pdf", "uploading"],
      ["b.mov", "application/octet-stream", "uploading"],
    ]);
    expect(result.current.busy).toBe(true);
    act(() => runs[1]!.onProgress(150 * 1024 * 1024));
    expect(result.current.items[1]!.loaded).toBe(150 * 1024 * 1024);
    await act(async () => runs[0]!.done.resolve("_storage_a"));
    expect(result.current.busy).toBe(true);
    await act(async () => runs[1]!.done.resolve("_storage_b"));
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.attachments).toEqual([
      { file: "_storage_a", filename: "a.pdf", contentType: "application/pdf", size: 1000 },
      { file: "_storage_b", filename: "b.mov", contentType: "application/octet-stream", size: 300 * 1024 * 1024 },
    ]);
  });

  it("a restored draft's files keep their stored size, so a send past 10 MB can't be scheduled", () => {
    const { result } = renderHook(() => useUploads(vi.fn(), vi.fn()));
    const big = 11 * 1024 * 1024;
    act(() => result.current.restore([{ file: "f1", filename: "big.pdf", contentType: "application/pdf", size: big }, { file: "f2", filename: "old.txt", contentType: "text/plain" }]));
    expect(result.current.items.map((x) => x.size)).toEqual([big, 0]);
    expect(result.current.attachments).toEqual([
      { file: "f1", filename: "big.pdf", contentType: "application/pdf", size: big },
      { file: "f2", filename: "old.txt", contentType: "text/plain" },
    ]);
    expect(canSchedule(result.current.items)).toEqual({ ok: false, reason: "links", total: big });
  });

  it("retries the original file once without a second picker or duplicate row", async () => {
    const upload = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("stored");
    const pick = vi.fn(async () => [{ uri: "file:///x", name: "x.png", mimeType: "image/png", size: 9 }]);
    const { result } = renderHook(() => useUploads(upload, pick));
    await act(() => result.current.add());
    const id = result.current.items[0]!.id;
    expect(result.current.failed).toBe(true);
    await act(async () => { result.current.retry(id); result.current.retry(id); });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1]![0].uri).toBe("file:///x");
    expect(result.current.items).toHaveLength(1);
    expect(result.current.attachments).toEqual([{ file: "stored", filename: "x.png", contentType: "image/png", size: 9 }]);
  });

  it("a failed upload blocks sending until removed; removing an upload in flight aborts it", async () => {
    const runs: Array<{ done: ReturnType<typeof deferred<string>>; signal: AbortSignal }> = [];
    const uploadOne = vi.fn((o: any) => {
      const done = deferred<string>();
      runs.push({ done, signal: o.signal });
      return done.promise;
    });
    const pick = vi.fn(async () => [{ uri: "file:///x", name: "x.zip", mimeType: "application/zip", size: 10 }]);
    const { result } = renderHook(() => useUploads(uploadOne, pick));
    await act(() => result.current.add());
    await act(async () => runs[0]!.done.reject(new Error("part 3 failed")));
    expect(result.current.items[0]).toMatchObject({ status: "failed", error: "part 3 failed" });
    expect(result.current.failed).toBe(true);
    act(() => result.current.remove(result.current.items[0]!.id));
    expect(result.current.items).toEqual([]);
    expect(result.current.failed).toBe(false);

    await act(() => result.current.add());
    const id = result.current.items[0]!.id;
    act(() => result.current.remove(id));
    expect(runs[1]!.signal.aborted).toBe(true);
    await act(async () => runs[1]!.done.reject(new Error("aborted")));
    expect(result.current.items).toEqual([]);
  });
});
