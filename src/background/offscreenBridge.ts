import type { RuntimeMessage } from "@/shared/types";

// Leave room for base64 expansion and the JSON message envelope.
const SAVE_CHUNK_BYTES = 4 * 1024 * 1024;

let creatingOffscreen: Promise<void> | null = null;

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(""));
}

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  if ("getContexts" in chrome.runtime) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: "offscreen.html",
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification:
        "Generate temporary Blob URLs for saving individual PDFs, PPT decks, and merged unit PDFs.",
    })
    .finally(() => {
      creatingOffscreen = null;
    });

  await creatingOffscreen;
}

function waitForDownloadFinish(downloadId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      chrome.downloads.onChanged.removeListener(listener);
      clearInterval(pollId);
    };

    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const fail = (msg: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(msg));
    };

    const listener = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === "complete") {
        done();
      } else if (delta.state?.current === "interrupted") {
        fail(delta.error?.current ?? "Chrome download was interrupted");
      }
    };

    const checkDownload = () => {
      chrome.downloads.search({ id: downloadId }, (items) => {
        const error = chrome.runtime.lastError?.message;
        if (error) {
          fail(error);
          return;
        }
        const item = items[0];
        if (!item) {
          fail("Chrome could not find the download");
        } else if (item.state === "complete") {
          done();
        } else if (item.state === "interrupted") {
          fail(item.error ?? "Chrome download was interrupted");
        }
      });
    };

    // Keep the worker active while waiting for large downloads or a Save As dialog.
    const pollId = setInterval(checkDownload, 10000);
    chrome.downloads.onChanged.addListener(listener);
    checkDownload();
  });
}

export async function saveBytesViaOffscreenBlob(params: {
  bytes: Uint8Array;
  mimeType: string;
  relativePath: string;
}): Promise<void> {
  await ensureOffscreenDocument();

  const requestId = crypto.randomUUID();
  let blobUrl: string;
  try {
    for (let offset = 0; offset < params.bytes.length; offset += SAVE_CHUNK_BYTES) {
      const ack = (await chrome.runtime.sendMessage({
        type: "COURSEMERGE_OFFSCREEN_APPEND_CHUNK",
        requestId,
        bytesBase64: uint8ArrayToBase64(params.bytes.subarray(offset, offset + SAVE_CHUNK_BYTES)),
      } satisfies RuntimeMessage)) as { ok?: boolean; error?: string } | undefined;
      if (!ack?.ok) {
        throw new Error(ack?.error ?? "The save page stopped receiving file data");
      }
    }

    const result = (await chrome.runtime.sendMessage({
      type: "COURSEMERGE_OFFSCREEN_SAVE",
      requestId,
      mimeType: params.mimeType,
      relativePath: params.relativePath,
      byteLength: params.bytes.length,
    } satisfies RuntimeMessage)) as
      | { ok?: boolean; wroteDirect?: boolean; blobUrl?: string; error?: string }
      | undefined;

    if (result?.ok && result.wroteDirect) return;
    if (!result?.ok || !result.blobUrl) {
      throw new Error(result?.error ?? "The save page could not prepare the download");
    }
    blobUrl = result.blobUrl;
  } catch (err) {
    try {
      await chrome.runtime.sendMessage({
        type: "COURSEMERGE_OFFSCREEN_DISCARD",
        requestId,
      } satisfies RuntimeMessage);
    } catch {
      // The save page can have closed before the transfer could be discarded.
    }
    throw err;
  }

  try {
    const downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: params.relativePath,
      conflictAction: "overwrite",
      saveAs: false,
    });

    if (typeof downloadId !== "number") {
      throw new Error("Chrome downloads API did not return a download ID");
    }

    await waitForDownloadFinish(downloadId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("USER_CANCELED")) {
      throw new Error(
        "USER_CANCELED: Your browser asked where to save each file. Click 'Link save folder (0 prompts)' in CourseMerge or turn off 'Ask where to save each file' in browser Downloads settings."
      );
    }
    throw err;
  } finally {
    setTimeout(() => {
      void chrome.runtime
        .sendMessage({
          type: "COURSEMERGE_OFFSCREEN_REVOKE_BLOB",
          blobUrl,
        })
        .catch(() => {});
    }, 2000);
  }
}
