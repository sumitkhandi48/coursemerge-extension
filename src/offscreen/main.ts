import {
  loadDirectoryHandle,
  writeFileToDirectoryHandle,
} from "@/shared/folderHandleStore";
import type { RuntimeMessage } from "@/shared/types";

const activeBlobUrls = new Set<string>();
const pendingFiles = new Map<string, {
  chunks: Blob[];
  byteLength: number;
  expiryTimer: ReturnType<typeof setTimeout>;
}>();

function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function appendFileChunk(requestId: string, bytesBase64: string): void {
  const chunk = new Blob([base64ToUint8Array(bytesBase64)]);
  const pending = pendingFiles.get(requestId);
  if (pending) clearTimeout(pending.expiryTimer);

  const chunks = pending?.chunks ?? [];
  chunks.push(chunk);
  pendingFiles.set(requestId, {
    chunks,
    byteLength: (pending?.byteLength ?? 0) + chunk.size,
    expiryTimer: setTimeout(() => pendingFiles.delete(requestId), 120_000),
  });
}

function takePendingFile(requestId: string) {
  const pending = pendingFiles.get(requestId);
  if (pending) {
    clearTimeout(pending.expiryTimer);
    pendingFiles.delete(requestId);
  }
  return pending;
}

async function prepareSave(message: Extract<RuntimeMessage, { type: "COURSEMERGE_OFFSCREEN_SAVE" }>) {
  const pending = takePendingFile(message.requestId);
  if ((pending?.byteLength ?? 0) !== message.byteLength) {
    throw new Error("The save page received incomplete file data");
  }
  const file = new Blob(pending?.chunks ?? [], { type: message.mimeType });

  try {
    const handle = await loadDirectoryHandle();
    if (handle && await handle.queryPermission({ mode: "readwrite" }) === "granted") {
      await writeFileToDirectoryHandle(handle, message.relativePath, file);
      return { ok: true, wroteDirect: true };
    }
  } catch {
    // The browser download remains available if access to the linked folder is lost.
  }

  const blobUrl = URL.createObjectURL(file);
  activeBlobUrls.add(blobUrl);
  return { ok: true, blobUrl };
}

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, _sender, sendResponse) => {
    if (message.type === "COURSEMERGE_OFFSCREEN_APPEND_CHUNK") {
      try {
        appendFileChunk(message.requestId, message.bytesBase64);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }

    if (message.type === "COURSEMERGE_OFFSCREEN_SAVE") {
      void prepareSave(message).then(sendResponse, (err: unknown) => {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
      return true;
    }

    if (message.type === "COURSEMERGE_OFFSCREEN_DISCARD") {
      takePendingFile(message.requestId);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "COURSEMERGE_OFFSCREEN_REVOKE_BLOB") {
      if (activeBlobUrls.has(message.blobUrl)) {
        URL.revokeObjectURL(message.blobUrl);
        activeBlobUrls.delete(message.blobUrl);
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  }
);
