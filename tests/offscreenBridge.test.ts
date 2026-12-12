import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveBytesViaOffscreenBlob } from "@/background/offscreenBridge";
import type { RuntimeMessage } from "@/shared/types";

const folder = vi.hoisted(() => ({
  loadDirectoryHandle: vi.fn(),
  writeFileToDirectoryHandle: vi.fn(),
}));
vi.mock("@/shared/folderHandleStore", () => folder);

type MessageListener = (
  message: RuntimeMessage,
  sender: unknown,
  reply: (response: unknown) => void
) => boolean;

const archivePath = "CourseMerge/CRYPTO_Unit 1.zip";
const maxMessageBytes = 64 * 1024 * 1024;

async function connectSavePage(initialDownloadState = "complete") {
  let listener: MessageListener;
  let downloadState = initialDownloadState;
  const chunkLengths: number[] = [];
  const download = vi.fn(async ({ url }: { url: string }) => {
    downloaded = await (await fetch(url)).blob();
    return 1;
  });
  let downloaded: Blob | undefined;

  const sendMessage = vi.fn((message: RuntimeMessage) => {
    if (message.type === "COURSEMERGE_OFFSCREEN_APPEND_CHUNK") {
      const size = Buffer.byteLength(JSON.stringify(message));
      if (size > maxMessageBytes) throw new Error("Message exceeds 64 MiB");
      chunkLengths.push(size);
    }
    return new Promise((resolve) => listener(message, {}, resolve));
  });

  vi.stubGlobal("chrome", {
    runtime: {
      ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
      getContexts: async () => [{}],
      getURL: (path: string) => `chrome-extension://fixture/${path}`,
      onMessage: { addListener: (fn: MessageListener) => { listener = fn; } },
      sendMessage,
    },
    downloads: {
      download,
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      search: (_query: unknown, callback: (items: unknown[]) => void) => {
        callback([{ state: downloadState }]);
      },
    },
  });
  await import("@/offscreen/main");

  return {
    sendMessage, chunkLengths, download, downloaded: () => downloaded,
    finishDownload: () => { downloadState = "complete"; },
  };
}

describe("CourseMerge save bridge", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("saves an archive whose base64 form exceeds 64 MiB via Chrome Downloads", async () => {
    const { chunkLengths, downloaded, download } = await connectSavePage();
    const bytes = new Uint8Array(49 * 1024 * 1024 + 17).fill(42);
    for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
      bytes[offset] = offset / (1024 * 1024);
    }
    bytes[bytes.length - 1] = 101;
    expect(Math.ceil(bytes.length / 3) * 4).toBeGreaterThan(maxMessageBytes);

    await saveBytesViaOffscreenBlob({ bytes, mimeType: "application/zip", relativePath: archivePath });

    expect(chunkLengths.length).toBeGreaterThan(1);
    expect(Math.max(...chunkLengths)).toBeLessThan(6 * 1024 * 1024);
    expect(download).toHaveBeenCalledWith(expect.objectContaining({ filename: archivePath }));
    const blob = downloaded()!;
    expect(blob.type).toBe("application/zip");
    const received = Buffer.from(await blob.arrayBuffer());
    expect(received.equals(Buffer.from(bytes.buffer))).toBe(true);
  });

  it("saves the reassembled Blob in a linked folder without starting a browser download", async () => {
    const { download } = await connectSavePage();
    const handle = { queryPermission: async () => "granted" };
    folder.loadDirectoryHandle.mockResolvedValue(handle);
    const bytes = new Uint8Array(5 * 1024 * 1024).fill(17);

    await saveBytesViaOffscreenBlob({ bytes, mimeType: "application/zip", relativePath: archivePath });

    expect(folder.writeFileToDirectoryHandle).toHaveBeenCalledOnce();
    const [actualHandle, path, blob] = folder.writeFileToDirectoryHandle.mock.calls[0];
    expect(actualHandle).toBe(handle);
    expect(path).toBe(archivePath);
    expect(Buffer.from(await (blob as Blob).arrayBuffer()).equals(Buffer.from(bytes.buffer))).toBe(true);
    expect(download).not.toHaveBeenCalled();
  });

  it("rejects an incomplete transfer instead of saving a truncated file", async () => {
    const { sendMessage, download } = await connectSavePage();
    await sendMessage({ type: "COURSEMERGE_OFFSCREEN_APPEND_CHUNK", requestId: "partial", bytesBase64: "AQ==" });
    const result = await sendMessage({
      type: "COURSEMERGE_OFFSCREEN_SAVE",
      requestId: "partial",
      mimeType: "application/zip",
      relativePath: archivePath,
      byteLength: 2,
    });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("incomplete") });
    expect(folder.writeFileToDirectoryHandle).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it("waits for Chrome to finish a download before allowing the next save", async () => {
    const { download, finishDownload } = await connectSavePage("in_progress");
    const order: string[] = [];
    const save = (filename: string) => saveBytesViaOffscreenBlob({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "application/pdf",
      relativePath: filename,
    });
    const sequence = (async () => {
      await save("First.pdf");
      order.push("First saved");
      await save("Second.pdf");
      order.push("Second saved");
    })();

    await vi.advanceTimersByTimeAsync(25_000);
    expect(download.mock.calls).toHaveLength(1);
    expect(order).toEqual([]);
    finishDownload();
    await vi.advanceTimersByTimeAsync(5_000);
    await sequence;
    expect(order).toEqual(["First saved", "Second saved"]);
  });
});
