import {
  getDirectoryHandleStatus,
  saveDirectoryHandle,
} from "@/shared/folderHandleStore";

const pickBtn = document.getElementById("pick-btn") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLDivElement;
const errorEl = document.getElementById("error") as HTMLDivElement;

async function refreshStatus() {
  const st = await getDirectoryHandleStatus();
  if (st.linked && st.granted && st.name) {
    statusEl.hidden = false;
    statusEl.textContent = `Linked folder: "${st.name}". You can close this tab and run Merge unit PDFs without Save As prompts.`;
  }
}

pickBtn.addEventListener("click", () => {
  void (async () => {
    errorEl.hidden = true;
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker?: (opts?: {
            mode?: "read" | "readwrite";
          }) => Promise<FileSystemDirectoryHandle>;
        }
      ).showDirectoryPicker;

      if (!picker) {
        throw new Error(
          "Your browser does not support folder selection here. Disable 'Ask where to save each file' in browser Settings -> Downloads."
        );
      }

      const handle = await picker({ mode: "readwrite" });
      const perm = await (
        handle as FileSystemDirectoryHandle & {
          requestPermission: (opts: {
            mode: "readwrite";
          }) => Promise<PermissionState>;
        }
      ).requestPermission({ mode: "readwrite" });

      if (perm !== "granted") {
        throw new Error("Write permission was not granted for that folder.");
      }

      await saveDirectoryHandle(handle);
      await refreshStatus();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      errorEl.hidden = false;
      errorEl.textContent =
        err instanceof Error ? err.message : "Could not link folder.";
    }
  })();
});

void refreshStatus();
