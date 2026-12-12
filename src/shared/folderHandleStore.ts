const DB_NAME = "coursemerge_fs";
const STORE_NAME = "handles";
const DIR_KEY = "save_root_dir";

type LinkedDirectoryHandle = FileSystemDirectoryHandle & {
  queryPermission: (opts: { mode: "readwrite" }) => Promise<PermissionState>;
};

function openHandlesDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

export async function saveDirectoryHandle(
  handle: FileSystemDirectoryHandle
): Promise<void> {
  const db = await openHandlesDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(handle, DIR_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed saving folder handle"));
    };
  });
}

export async function loadDirectoryHandle(): Promise<LinkedDirectoryHandle | null> {
  const db = await openHandlesDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(DIR_KEY);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as LinkedDirectoryHandle | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error ?? new Error("Failed reading folder handle"));
    };
  });
}

export async function clearDirectoryHandle(): Promise<void> {
  const db = await openHandlesDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(DIR_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed clearing folder handle"));
    };
  });
}

export async function getDirectoryHandleStatus(): Promise<{
  linked: boolean;
  granted: boolean;
  name?: string;
}> {
  try {
    const handle = await loadDirectoryHandle();
    if (!handle) return { linked: false, granted: false };
    const perm = await handle.queryPermission({ mode: "readwrite" });
    return {
      linked: true,
      granted: perm === "granted",
      name: handle.name,
    };
  } catch {
    return { linked: false, granted: false };
  }
}

export async function writeFileToDirectoryHandle(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string,
  file: Blob
): Promise<void> {
  const segments = relativePath.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error("Empty relative path");
  }

  let dir = rootHandle;
  for (let i = 0; i < segments.length - 1; i++) {
    dir = await dir.getDirectoryHandle(segments[i], { create: true });
  }

  const filename = segments[segments.length - 1];
  const fileHandle = await dir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(file);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}
