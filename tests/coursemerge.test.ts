import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { JSDOM } from "jsdom";
import { PDFArray, PDFDocument, PDFName, PDFRawStream, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { runUnitMergeJob } from "@/background/jobRunner";
import {
  parseHandlerRequestFromSource,
  resolveMaterialFiles,
} from "@/background/materialResolver";
import { extractUnitSnapshotFromDocument } from "@/content/pesuDom";
import { inspectPdfOutlines } from "@/lib/pdfMerge";
import { redactUrlForDebug } from "@/shared/debugRedactor";
import { looksLikeLoginPage } from "@/shared/fileClassifier";
import type { CapturedUnitSnapshot, MergeJobState } from "@/shared/types";

function toBody(bytes: Uint8Array): BodyInit {
  return Buffer.from(bytes);
}

function responseAt(response: Response, url: string): Response {
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function readStoredZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const archive = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map<string, Uint8Array>();
  let offset = 0;
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const size = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const name = archive.toString("utf8", offset + 30, offset + 30 + nameLength);
    const dataStart = offset + 30 + nameLength + extraLength;
    entries.set(name, archive.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return entries;
}

async function makeLabeledPdf(pageLabels: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const label of pageLabels) {
    const page = doc.addPage([400, 300]);
    page.drawText(label, { x: 32, y: 240, size: 16, font });
  }
  return doc.save();
}

function makeFakePptxBytes(): Uint8Array {
  // PK\x03\x04 ZIP header + "ppt/presentation.xml" marker inspected by fileClassifier
  const header = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00];
  const marker = Buffer.from("ppt/presentation.xml\x00PK\x05\x06", "latin1");
  return new Uint8Array([...header, ...marker]);
}

function decodePdfStreamText(raw: string): string {
  // pdf-lib encodes Helvetica strings as hex <434C41...> or literal (CLASS...)
  const parts: string[] = [];
  for (const m of raw.matchAll(/<([0-9a-fA-F]+)>\s*Tj|\(([^)]*)\)\s*Tj/g)) {
    if (m[1]) {
      parts.push(Buffer.from(m[1], "hex").toString("latin1"));
    } else if (m[2]) {
      parts.push(m[2]);
    }
  }
  return parts.join(" ") || raw;
}

function extractRawPageStreamText(
  page: ReturnType<PDFDocument["getPages"]>[number]
): string {
  const contents = page.node.get(PDFName.of("Contents"));
  if (!contents) return "";

  const refs =
    contents instanceof PDFArray
      ? Array.from({ length: contents.size() }, (_, i) => contents.get(i))
      : [contents];

  const chunks: string[] = [];
  for (const ref of refs) {
    const resolved = page.doc.context.lookup(ref);
    if (resolved instanceof PDFRawStream) {
      const filter = resolved.dict.get(PDFName.of("Filter"));
      const rawBytes = resolved.getContents();
      const plain =
        filter?.toString() === "/FlateDecode"
          ? zlib.inflateSync(rawBytes)
          : rawBytes;
      chunks.push(decodePdfStreamText(Buffer.from(plain).toString("latin1")));
    }
  }
  return chunks.join("\n");
}

describe("CourseMerge PESU Unit Merger", () => {
  it("keeps routing information in diagnostics and drops signed query values and session IDs", () => {
    const rawUrl = "https://www.pesuacademy.com/Academy/a/referenceMeterials/downloadcoursedoc/" +
      "00000000-0000-4000-8000-000000000001;jsessionid=private-session" +
      "?actionType=44&token=private-token&X-Amz-Signature=private-signature&subType=private-value";
    expect(redactUrlForDebug(rawUrl)).toBe(
      "https://www.pesuacademy.com/Academy/a/referenceMeterials/downloadcoursedoc/<uuid>?actionType=44"
    );
  });

  it("extracts PESU table snapshot in displayed class order and strict intra-class column order", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="breadcrumb">My Courses &gt; UE24CS351A : Database Management System</div>
        <ul class="nav-tabs">
          <li class="active"><a href="#unit-1">Unit 1: Introduction to Database Management and SQL</a></li>
          <li><a href="#unit-2">Unit 2: Advanced SQL</a></li>
        </ul>
        <div id="unit-1" class="tab-pane active">
          <table>
            <thead>
              <tr>
                <th>Class</th>
                <th>AV Summary</th>
                <th>Assignments</th>
                <th>Notes</th>
                <th>Slides</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td title="Introduction, Purpose">Introduction, Pur...</td>
                <td><a href="/video/1">2</a></td>
                <td><a href="/assign/1">1</a></td>
                <td><a href="/notes/1">1</a></td>
                <td><a href="/slides/1">1</a></td>
              </tr>
              <tr>
                <td>E-R Model</td>
                <td>-</td>
                <td>-</td>
                <td>-</td>
                <td><a href="/slides/2">1</a></td>
              </tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin",
      ["Assignments", "Slides", "Notes"]
    );

    expect(snapshot).not.toBeNull();
    expect(snapshot!.courseCode).toBe("UE24CS351A");
    expect(snapshot!.unitName).toBe(
      "Unit 1: Introduction to Database Management and SQL"
    );
    // Selected columns sorted strictly: Slides -> Notes -> Assignments
    expect(snapshot!.selectedColumns).toEqual(["Slides", "Notes", "Assignments"]);
    expect(snapshot!.classes[0].classTitle).toBe("Introduction, Purpose");
    expect(snapshot!.classes[0].materials.map((m) => m.column)).toEqual([
      "Slides",
      "Notes",
      "Assignments",
    ]);
  });

  it.each(["separate", "zip"] as const)("fetches in parallel and saves and merges mixed materials in order in %s mode", async (saveMode) => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="breadcrumb">My Courses &gt; UE24CS351A : Database Management System</div>
        <ul class="nav-tabs">
          <li class="active"><a href="#unit-1">Unit 1: Database Foundations</a></li>
        </ul>
        <div id="unit-1" class="tab-pane active">
          <table>
            <thead>
              <tr>
                <th>Class</th>
                <th>Slides</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Introduction, Purpose</td>
                <td><a href="/detail/c0-slides">1</a></td>
                <td><a href="/files/c0-notes.pdf">1</a></td>
              </tr>
              <tr>
                <td>E-R Model</td>
                <td><a href="/files/c1-slides.pptx">1</a></td>
                <td><a href="/files/c1-notes.pdf">1</a></td>
              </tr>
              <tr>
                <td>Introduction, Purpose</td>
                <td><a href="/files/c2-slides.pdf">1</a></td>
                <td>-</td>
              </tr>
              <tr>
                <td>SQL Overview</td>
                <td><a href="/files/c3-missing.pdf">1</a></td>
                <td>-</td>
              </tr>
              <tr>
                <td>Relational Algebra</td>
                <td><a href="/detail/c4-mixed">1</a></td>
                <td>-</td>
              </tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin",
      ["Slides", "Notes"]
    )!;
    snapshot.saveMode = saveMode;
    snapshot.classes.reverse().forEach((cls) => cls.materials.reverse());
    snapshot.pageContext = {
      secondaryHandlerMap: {
        loadIframe: `function loadIframe(id) { $.ajax({ url: "viewerWrap", type: "GET", data: { id: id } }); }`,
      },
    };

    const c0Slides = await makeLabeledPdf(["CLASS0_SLIDES_P1", "CLASS0_SLIDES_P2"]);
    const c0Notes = await makeLabeledPdf(["CLASS0_NOTES_P1"]);
    const c1Pptx = makeFakePptxBytes();
    const c1Notes = await makeLabeledPdf(["CLASS1_NOTES_P1"]);
    const c2Slides = await makeLabeledPdf(["CLASS2_SLIDES_P1"]);
    const c4SlidesPdf = await makeLabeledPdf(["CLASS4_SLIDES_P1"]);
    const c4Appendix = await makeLabeledPdf(["CLASS4_APPENDIX_P1"]);
    const c4Pptx = makeFakePptxBytes();

    const origin = "https://www.pesuacademy.com";
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let releaseFirstDownload!: () => void;
    const waitForLaterClass = new Promise<void>((resolve) => {
      releaseFirstDownload = resolve;
    });

    const mockResponse = async (url: string): Promise<Response> => {
      // Earlier responses are deliberately slower than later responses.
      if (url === `${origin}/detail/c0-slides`) {
        await waitForLaterClass;
        return new Response(
          `<html><body>
            <a href="/files/c0-slides.pdf">Introduction, Purpose</a>
          </body></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (url === `${origin}/files/c0-slides.pdf`) {
        await delay(50);
        return new Response(toBody(c0Slides), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === `${origin}/files/c0-notes.pdf`) {
        await delay(10);
        return new Response(toBody(c0Notes), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === `${origin}/files/c1-slides.pptx`) {
        await delay(25);
        return new Response(toBody(c1Pptx), {
          status: 200,
          headers: {
            "content-type":
              "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          },
        });
      }
      if (url === `${origin}/files/c1-notes.pdf`) {
        await delay(15);
        return new Response(toBody(c1Notes), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === `${origin}/files/c2-slides.pdf`) {
        await delay(5);
        return new Response(toBody(c2Slides), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === `${origin}/files/c3-missing.pdf`) {
        return new Response("Not Found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url === `${origin}/detail/c4-mixed`) {
        return new Response(
          `<html><body>
            <script>const deckUrl = "/files/c4-deck.pptx";</script>
            <a href="/files/c4-handout.pdf">Relational Algebra Handout</a>
            <div class="link-preview" onclick="loadIframe('appendix')">Relational Algebra Appendix</div>
            <iframe src="https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(`${origin}/files/c4-deck.pptx`)}"></iframe>
          </body></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      if (url === `${origin}/files/c4-deck.pptx`) {
        return new Response(toBody(c4Pptx), {
          status: 200,
          headers: {
            "content-type":
              "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          },
        });
      }
      if (url === `${origin}/files/c4-handout.pdf`) {
        return new Response(toBody(c4SlidesPdf), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === `${origin}/Academy/s/viewerWrap?id=appendix`) {
        return new Response(toBody(c4Appendix), { headers: { "content-type": "application/pdf" } });
      }
      return new Response("Unexpected URL", { status: 404 });
    };

    const transferEvents: string[] = [];
    let activeTransfers = 0;
    let peakTransfers = 0;
    const fetchImpl = async (url: string) => {
      const route = url.slice(origin.length);
      transferEvents.push(`start ${route}`);
      activeTransfers += 1;
      peakTransfers = Math.max(peakTransfers, activeTransfers);
      const response = await mockResponse(url);
      const readBody = response.arrayBuffer.bind(response);
      response.arrayBuffer = async () => {
        const body = await readBody();
        transferEvents.push(`finish ${route}`);
        activeTransfers -= 1;
        if (route === "/files/c1-slides.pptx") releaseFirstDownload();
        return body;
      };
      return response;
    };
    const savedFiles = new Map<string, { bytes: Uint8Array; mimeType: string }>();
    const snapshotsObserved: MergeJobState[] = [];

    const finalState = await runUnitMergeJob(snapshot, {
      fetchImpl,
      saveFile: async ({ bytes, mimeType, relativePath }) => {
        savedFiles.set(relativePath, { bytes, mimeType });
      },
      onStateChange: (s) => {
        snapshotsObserved.push(s);
      },
    });

    expect(finalState.status).toBe("completed");
    expect(finalState.phase).toBe("done");
    expect(peakTransfers).toBe(2);
    expect(activeTransfers).toBe(0);
    expect(transferEvents.indexOf("finish /files/c1-slides.pptx")).toBeLessThan(
      transferEvents.indexOf("finish /detail/c0-slides")
    );
    expect(transferEvents.slice().sort()).toEqual([
      "/detail/c0-slides",
      "/files/c0-slides.pdf",
      "/files/c0-notes.pdf",
      "/files/c1-slides.pptx",
      "/files/c1-notes.pdf",
      "/files/c2-slides.pdf",
      "/files/c3-missing.pdf",
      "/detail/c4-mixed",
      "/files/c4-handout.pdf",
      "/Academy/s/viewerWrap?id=appendix",
      "/files/c4-deck.pptx",
    ].flatMap((route) => [`start ${route}`, `finish ${route}`]).sort());
    const attachments = [
      "/detail/c4-mixed", "/files/c4-handout.pdf", "/Academy/s/viewerWrap?id=appendix", "/files/c4-deck.pptx",
    ].flatMap((route) => [`start ${route}`, `finish ${route}`]);
    expect(transferEvents.filter((event) => attachments.includes(event))).toEqual(attachments);

    const folder = "CourseMerge/UE24CS351A/Unit 1 Database Foundations";

    // Individual PDFs named by page titles, with collision suffix ONLY on duplicate
    expect(finalState.outputs.individualPdfPaths).toEqual([
      `${folder}/Introduction, Purpose.pdf`,
      `${folder}/Introduction, Purpose - Notes.pdf`,
      `${folder}/E-R Model - Notes.pdf`,
      `${folder}/Introduction, Purpose (2).pdf`,
      `${folder}/Relational Algebra Handout.pdf`,
      `${folder}/Relational Algebra Appendix.pdf`,
    ]);

    // PPT/PPTX saved separately inside ppt/, never merged
    expect(finalState.outputs.pptPaths).toEqual([
      `${folder}/ppt/E-R Model.pptx`,
      `${folder}/ppt/Relational Algebra.pptx`,
    ]);

    // Missing file skipped cleanly without aborting rest of unit
    expect(finalState.outputs.skipped).toHaveLength(1);
    expect(finalState.outputs.skipped[0]).toMatchObject({
      classTitle: "SQL Overview",
      column: "Slides",
    });

    // Combined PDF exists and passes deep PDF inspection
    const combinedPath = finalState.outputs.combinedPdfPath!;
    expect(combinedPath).toBe(
      `${folder}/UE24CS351A_Unit 1 Database Foundations_Combined.pdf`
    );
    let originalsAndCombined: Map<string, Uint8Array>;
    if (saveMode === "zip") {
      expect([...savedFiles.keys()]).toEqual([finalState.outputs.zipArchivePath]);
      const zip = readStoredZip(savedFiles.get(finalState.outputs.zipArchivePath!)!.bytes);
      originalsAndCombined = new Map([...zip].map(([name, bytes]) => [`${folder}/${name}`, bytes]));
    } else {
      originalsAndCombined = new Map([...savedFiles].map(([name, file]) => [name, file.bytes]));
    }
    expect([...originalsAndCombined.keys()]).toEqual([
      `${folder}/Introduction, Purpose.pdf`,
      `${folder}/Introduction, Purpose - Notes.pdf`,
      `${folder}/ppt/E-R Model.pptx`,
      `${folder}/E-R Model - Notes.pdf`,
      `${folder}/Introduction, Purpose (2).pdf`,
      `${folder}/Relational Algebra Handout.pdf`,
      `${folder}/Relational Algebra Appendix.pdf`,
      `${folder}/ppt/Relational Algebra.pptx`,
      combinedPath,
    ]);
    const combinedBytes = originalsAndCombined.get(combinedPath)!;

    // Persist combined test artifact for manual inspection if needed
    const outDir = path.resolve(import.meta.dirname, "../.test-output");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, "combined-test.pdf"), combinedBytes);

    // Open combined PDF and verify exact page count, page order, and outline bookmarks
    const opened = await PDFDocument.load(combinedBytes);
    const pages = opened.getPages();
    expect(pages).toHaveLength(7);

    const expectedOrder = [
      "CLASS0_SLIDES_P1",
      "CLASS0_SLIDES_P2",
      "CLASS0_NOTES_P1",
      "CLASS1_NOTES_P1",
      "CLASS2_SLIDES_P1",
      "CLASS4_SLIDES_P1",
      "CLASS4_APPENDIX_P1",
    ];
    pages.forEach((p, idx) => {
      const contentText = extractRawPageStreamText(p);
      expect(contentText).toContain(expectedOrder[idx]);
    });

    const outlines = await inspectPdfOutlines(combinedBytes);
    expect(outlines).toEqual([
      { title: "Introduction, Purpose", targetPageNumber: 1 },
      { title: "E-R Model", targetPageNumber: 4 },
      { title: "Introduction, Purpose", targetPageNumber: 5 },
      { title: "Relational Algebra", targetPageNumber: 6 },
    ]);

    expect(snapshotsObserved.some((s) => s.status === "running")).toBe(true);
  });

  it("cancels the other active download and halts the queue when PESU requests sign-in", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="breadcrumb">My Courses &gt; UE24CS351A : Database Management System</div>
        <ul class="nav-tabs"><li class="active"><a href="#u1">Unit 1</a></li></ul>
        <div id="u1">
          <table>
            <thead><tr><th>Class</th><th>Slides</th></tr></thead>
            <tbody>
              <tr><td>Topic 1</td><td><a href="/files/expired.pdf">1</a></td></tr>
              <tr><td>Topic 2</td><td><a href="/files/in-flight.pdf">1</a></td></tr>
              <tr><td>Topic 3</td><td><a href="/files/never-called.pdf">1</a></td></tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin",
      ["Slides"]
    )!;

    const fetchedUrls: string[] = [];
    const savedPaths: string[] = [];
    let peerAborted = false;
    let markPeerStarted!: () => void;
    const peerStarted = new Promise<void>((resolve) => { markPeerStarted = resolve; });

    const finalState = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname;
        fetchedUrls.push(path);
        if (path === "/files/in-flight.pdf") {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              peerAborted = true;
              reject(init.signal!.reason);
            }, { once: true });
            markPeerStarted();
          });
        }
        await peerStarted;
        return new Response(
          `<!doctype html><html><body>
            <form action="j_spring_security_check" method="post">
              <input type="text" name="j_username" />
              <input type="password" name="j_password" />
              <button type="submit">Sign In</button>
            </form>
          </body></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      },
      saveFile: async ({ relativePath }) => {
        savedPaths.push(relativePath);
      },
      onStateChange: () => {},
    });

    expect(finalState.status).toBe("session_expired");
    expect(finalState.phase).toBe("halted");
    expect(finalState.errorMessage).toMatch(/session expired/i);
    expect(fetchedUrls.sort()).toEqual(["/files/expired.pdf", "/files/in-flight.pdf"]);
    expect(peerAborted).toBe(true);
    expect(finalState.classes.map((cls) => cls.items[0].status)).toEqual([
      "session_expired", "pending", "pending",
    ]);
    expect(savedPaths).toHaveLength(0);
    expect(finalState.outputs.combinedPdfPath).toBeUndefined();
  });

  it.each([
    { status: 403, viaCdn: false },
    { status: 403, viaCdn: true },
    { status: 401, viaCdn: false },
  ])("keeps merging after a document-level HTTP $status (CDN: $viaCdn)", async ({ status, viaCdn }) => {
    const origin = "https://www.pesuacademy.com";
    const pageUrl = `${origin}/Academy/s/studentProfilePESUAdmin`;
    const downloadPath = "/Academy/a/referenceMeterials/downloadcoursedoc/";
    const titles = [
      "Introduction and Course Mechanics",
      "Basic Cryptographic Primitives",
      "CIA Triads",
      "Classical Ciphers - 1",
      "Classical Ciphers - 2",
    ];
    const dom = new JSDOM(`
      <ul id="courselistunit"><li class="active"><a href="#u1">Unit 1</a></li></ul>
      <div id="u1"><table>
        <thead><tr><th>Class</th><th>Slides</th></tr></thead>
        <tbody>${titles.map((title, i) => {
          const link = i === 3
            ? `<a href="javascript:void(0)" onclick="handleclasscoursecontentunit('unit-1','subject-1','class-4','4',2,event)">1</a>`
            : `<a href="${downloadPath}doc-${i}">1</a>`;
          return `<tr><td>${title}</td><td>${link}</td></tr>`;
        }).join("")}</tbody>
      </table></div>`, { url: pageUrl });
    const snapshot = extractUnitSnapshotFromDocument(dom.window.document, pageUrl, ["Slides"])!;
    snapshot.saveMode = "zip";
    const pdf = await makeLabeledPdf(["VALID_PAGE"]);
    const requested: string[] = [];
    const saved: Uint8Array[] = [];

    const state = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url) => {
        requested.push(new URL(url).pathname);
        if (url.includes("actionType=44")) {
          return new Response(`<a href="${downloadPath}doc-3">Ciphers slides</a>`, {
            headers: { "content-type": "text/html" },
          });
        }
        if (url.endsWith("doc-3")) {
          return responseAt(
            new Response("<Error><Code>AccessDenied</Code></Error>", { status }),
            viaCdn ? "https://files.pesuacademy.com/signed.pdf" : url
          );
        }
        return new Response(toBody(pdf), { headers: { "content-type": "application/pdf" } });
      },
      saveFile: async ({ bytes }) => { saved.push(bytes); },
      onStateChange: () => {},
    });

    expect(state.status).toBe("completed");
    expect(state.outputs.combinedPageCount).toBe(4);
    expect(state.outputs.individualPdfPaths).toHaveLength(4);
    expect(state.outputs.skipped).toEqual([
      { classTitle: titles[3], column: "Slides", pageTitle: titles[3], reason: `HTTP ${status} while downloading file` },
    ]);
    expect(requested.slice().sort()).toEqual([
      ...titles.slice(0, 3).map((_, i) => `${downloadPath}doc-${i}`),
      "/Academy/s/studentProfilePESUAdmin",
      `${downloadPath}doc-3`, `${downloadPath}doc-4`,
    ].sort());
    expect(saved).toHaveLength(1);
    expect([...readStoredZip(saved[0]).keys()]).toEqual([
      ...titles.filter((_, i) => i !== 3).map((title) => `${title}.pdf`),
      state.outputs.combinedPdfPath!.split("/").at(-1),
    ]);
    expect(Buffer.from(saved[0]).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  });

  it("detects login redirects at the document hop and keeps same-origin requests credentialed", async () => {
    const origin = "https://www.pesuacademy.com";
    const actionUrl = `${origin}/Academy/s/studentProfilePESUAdmin?actionType=44`;
    const fileUrl = `${origin}/Academy/a/referenceMeterials/downloadcoursedoc/example`;
    const material = {
      id: "c0-slides", classIndex: 0, classTitle: "Slides", pageTitle: "Slides",
      column: "Slides" as const, columnOrder: 0,
      action: { kind: "pesu-detail" as const, url: actionUrl },
    };
    const signal = new AbortController().signal;
    const detailResponse = () => new Response(`<a href="${fileUrl}">Slides</a>`, {
      headers: { "content-type": "text/html" },
    });
    const result = await resolveMaterialFiles(material, origin, async (url) => {
      if (url === actionUrl) return detailResponse();
      expect(url).toBe(fileUrl);
      return responseAt(new Response("Sign in", { status: 200 }), `${origin}/Academy/login`);
    }, signal);
    expect(result.stage).toBe("session_expired");
    expect(result.debugInfo).toContain("step=download_file");

    const credentials: Array<RequestCredentials | undefined> = [];
    const networkFailure = await resolveMaterialFiles(material, origin, async (url, init) => {
      credentials.push(init?.credentials);
      if (url === actionUrl) return detailResponse();
      throw new TypeError("NetworkError");
    }, signal);
    expect(networkFailure.stage).toBe("file_fetch_failed");
    expect(credentials).toEqual(["include", "include"]);
  });

  it("skips corrupted PDF bytes cleanly while still merging valid classes and setting accurate bookmarks", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="breadcrumb">My Courses &gt; UE24CS351A : Database Management System</div>
        <ul class="nav-tabs"><li class="active"><a href="#u1">Unit 2</a></li></ul>
        <div id="u1">
          <table>
            <thead><tr><th>Class</th><th>Slides</th></tr></thead>
            <tbody>
              <tr><td>Corrupt Deck</td><td><a href="/files/bad.pdf">1</a></td></tr>
              <tr><td>Valid Deck</td><td><a href="/files/good.pdf">1</a></td></tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin",
      ["Slides"]
    )!;

    const goodPdf = await makeLabeledPdf(["VALID_PAGE_1", "VALID_PAGE_2"]);
    const saved = new Map<string, Uint8Array>();

    const finalState = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url) => {
        if (url.endsWith("bad.pdf")) {
          return new Response(toBody(Buffer.from("%PDF-1.7\ncorrupted-body")), {
            status: 200,
            headers: { "content-type": "application/pdf" },
          });
        }
        return new Response(toBody(goodPdf), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      },
      saveFile: async ({ bytes, relativePath }) => {
        saved.set(relativePath, bytes);
      },
      onStateChange: () => {},
    });

    expect(finalState.status).toBe("completed");
    expect(finalState.outputs.skipped).toHaveLength(1);
    expect(finalState.outputs.skipped[0].classTitle).toBe("Corrupt Deck");
    expect(finalState.outputs.individualPdfPaths).toEqual([
      "CourseMerge/UE24CS351A/Unit 2/Valid Deck.pdf",
    ]);

    const combined = saved.get(finalState.outputs.combinedPdfPath!)!;
    const outlines = await inspectPdfOutlines(combined);
    expect(outlines).toEqual([{ title: "Valid Deck", targetPageNumber: 1 }]);
  });

  it("does not false-positive session_expired on signed-in PESU pages with inline timeout scripts or password modals", () => {
    const signedInFragment = `
      <!doctype html>
      <html>
        <body>
          <script>
            function checkTimeout() { alert("Session expired, please login"); }
          </script>
          <form id="changePasswordModal">
            <input type="password" name="oldPassword" />
          </form>
          <div id="courselistunit">
            <a href="/Academy/s/referenceMeterials/downloadslide/abc">Slides</a>
          </div>
        </body>
      </html>
    `;
    expect(
      looksLikeLoginPage(
        signedInFragment,
        "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin"
      )
    ).toBe(false);

    const realLoginHtml = `
      <!doctype html>
      <html>
        <body>
          <form action="/Academy/j_spring_security_check" method="post">
            <input type="text" name="j_username" />
            <input type="password" name="j_password" />
          </form>
        </body>
      </html>
    `;
    expect(
      looksLikeLoginPage(
        realLoginHtml,
        "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin"
      )
    ).toBe(true);
  });

  it("parses unquoted numeric contentType from live PESU handleclasscoursecontentunit onclick and builds id=2 Slides request", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="breadcrumb">My Courses &gt; UE24CS351A : Database Management System</div>
        <ul class="nav-tabs"><li class="active"><a href="#u1">Unit 1</a></li></ul>
        <div id="u1">
          <table>
            <thead><tr><th>Class</th><th>Slides</th></tr></thead>
            <tbody>
              <tr>
                <td>Introduction, Purpose</td>
                <td>
                  <a href="javascript:void(0)" onclick="handleclasscoursecontentunit('00000000-0000-4000-8000-000000000001', '10001', '10002', '1', 2, event)">1</a>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESU" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESU",
      ["Slides"]
    )!;

    expect(snapshot.classes[0].materials[0].action.args).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "10001",
      "10002",
      "1",
      "2",
    ]);

    const pdfBytes = await makeLabeledPdf(["SLIDE_1"]);
    const requestedUrls: string[] = [];
    const saved = new Map<string, Uint8Array>();

    const state = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.includes("actionType=44")) {
          const parsed = new URL(url);
          expect(parsed.searchParams.get("type")).toBe("2");
          expect(parsed.searchParams.get("coursecontentid")).toBe("10002");
          expect(parsed.searchParams.get("subjectid")).toBe("10001");
          return new Response(
            `<div class="link-preview" onclick="downloadcoursedoc('doc-999')"><span>Introduction, Purpose, View of data</span></div>`,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }
        return new Response(toBody(pdfBytes), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      },
      saveFile: async ({ relativePath, bytes }) => {
        saved.set(relativePath, bytes);
      },
      onStateChange: () => {},
    });

    expect(state.status).toBe("completed");
    expect(state.outputs.individualPdfPaths).toHaveLength(1);
    expect(requestedUrls.some((u) => u.includes("downloadcoursedoc/doc-999"))).toBe(
      true
    );
  });

  it("extracts exact request URL, method, and query params from live PESU handler source", () => {
    const fnSrc = `function handleclasscoursecontentunit(e,t,a,n,s,l){l.stopPropagation();var o={controllerMode:6403,actionType:44,courseunitid:e,subjectid:t,coursecontentid:a,classNo:n,type:s,menuId:menuId,subType:$("#subType").val()};doAjaxCall("studentProfilePESUAdmin","GET",o,function(e){$("#StudentProfilePESUContent").html(e)})}`;
    const parsed = parseHandlerRequestFromSource(
      fnSrc,
      ["00000000-0000-4000-8000-000000000001", "10001", "10002", "1", "2"],
      "https://www.pesuacademy.com",
      { menuId: "653", subType: "" }
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.method).toBe("GET");
    const u = new URL(parsed!.url);
    expect(u.pathname).toBe("/Academy/s/studentProfilePESUAdmin");
    expect(u.searchParams.get("controllerMode")).toBe("6403");
    expect(u.searchParams.get("actionType")).toBe("44");
    expect(u.searchParams.get("courseunitid")).toBe(
      "00000000-0000-4000-8000-000000000001"
    );
    expect(u.searchParams.get("subjectid")).toBe("10001");
    expect(u.searchParams.get("coursecontentid")).toBe("10002");
    expect(u.searchParams.get("classNo")).toBe("1");
    expect(u.searchParams.get("type")).toBe("2");
    expect(u.searchParams.get("menuId")).toBe("653");
    expect(u.searchParams.get("subType")).toBe("");
  });

  it("ignores PESU Back-to-Units navigation URLs (/Academy/s/6403/60/1/10001) and extracts real document links or inline script URLs", async () => {
    const html = `
      <div>
        <div class="link-preview" onclick="downloadslide('slide-uuid-123')">
          <span>Introduction to Machine Learning</span>
        </div>
        <a href="/Academy/s/6403/60/1/10001"><i class="fa fa-angle-left"></i> Back to Units</a>
        <script>
          var docUrl = "/Academy/s/referenceMeterials/downloadcoursedoc/doc-uuid-456";
        </script>
      </div>
    `;
    const { extractFileLinksFromDetailHtml } = await import(
      "@/shared/htmlDetailParser"
    );
    const links = extractFileLinksFromDetailHtml(
      html,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESUAdmin"
    );
    expect(links.map((l) => l.url)).toEqual([
      "https://www.pesuacademy.com/Academy/s/referenceMeterials/downloadslide/slide-uuid-123",
      "https://www.pesuacademy.com/Academy/s/referenceMeterials/downloadcoursedoc/doc-uuid-456",
    ]);
  });

  it("distinguishes empty_slides_view, unresolved_handler, file_fetch_failed, and session_expired stages with redacted debug info", async () => {
    const baseMat = {
      id: "c0-slides",
      classIndex: 0,
      classTitle: "Topic",
      column: "Slides" as const,
      columnOrder: 0,
      pageTitle: "Topic",
      action: {
        kind: "onclick-js" as const,
        rawOnclick:
          "handleclasscoursecontentunit('00000000-0000-4000-8000-000000000001','10001','10002','1',2,event)",
        args: [
          "00000000-0000-4000-8000-000000000001",
          "10001",
          "10002",
          "1",
          "2",
        ],
      },
    };
    const origin = "https://www.pesuacademy.com";
    const ctrl = new AbortController();

    // 1. Empty Slides view
    const emptyRes = await resolveMaterialFiles(
      baseMat,
      origin,
      async () =>
        new Response(
          `<div><h2>No Slides Content to Display</h2></div>`,
          { status: 200, headers: { "content-type": "text/html" } }
        ),
      ctrl.signal
    );
    expect(emptyRes.stage).toBe("empty_slides_view");
    expect(emptyRes.candidateCount).toBe(0);
    expect(emptyRes.debugInfo).toContain("stage=empty_slides_view");
    expect(emptyRes.debugInfo).not.toContain("00000000-0000-4000-8000-000000000001");

    // 2. Unresolved click handler (redacted)
    const unresolvedRes = await resolveMaterialFiles(
      baseMat,
      origin,
      async () =>
        new Response(
          `<div class="link-preview" onclick="customViewer('00000000-0000-4000-8000-000000000001', '99999')">Slide Deck</div>`,
          { status: 200, headers: { "content-type": "text/html" } }
        ),
      ctrl.signal
    );
    expect(unresolvedRes.stage).toBe("unresolved_handler");
    expect(unresolvedRes.candidateCount).toBe(1);
    expect(unresolvedRes.debugInfo).toContain("stage=unresolved_handler");
    expect(unresolvedRes.debugInfo).toContain("unresolved=[customViewer]");
    expect(unresolvedRes.debugInfo).not.toContain("00000000-0000-4000-8000-000000000001");

    // 3. Failed file fetch (candidate resolved, download failed 404)
    const fetchFailedRes = await resolveMaterialFiles(
      baseMat,
      origin,
      async (url) => {
        if (url.includes("actionType=44")) {
          return new Response(
            `<a href="referenceMeterials/downloadslide/abc123">Deck</a>`,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }
        return new Response("Missing", { status: 404 });
      },
      ctrl.signal
    );
    expect(fetchFailedRes.stage).toBe("file_fetch_failed");
    expect(fetchFailedRes.candidateCount).toBe(1);
    expect(fetchFailedRes.debugInfo).toContain("stage=file_fetch_failed");

    // 4. Secondary handler (loadIframe) + relative extensionless endpoint + viewer-iframe hop
    const pdfBytes = await makeLabeledPdf(["HOP_SLIDE_P1"]);
    const resolvedViaSecondary = await resolveMaterialFiles(
      baseMat,
      origin,
      async (url) => {
        if (url.includes("actionType=44")) {
          return new Response(
            `<div class="link-preview" onclick="loadIframe('deck-token-77')">View Deck</div>`,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }
        if (url.endsWith("/Academy/s/viewerWrap?id=deck-token-77")) {
          return new Response(
            `<iframe src="referenceMeterials/downloadcoursedoc/deck-token-77"></iframe>`,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }
        if (url.endsWith("/Academy/s/referenceMeterials/downloadcoursedoc/deck-token-77")) {
          return new Response(toBody(pdfBytes), {
            status: 200,
            headers: { "content-type": "application/pdf" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
      ctrl.signal,
      undefined,
      {
        secondaryHandlerMap: {
          loadIframe: `function loadIframe(id) { $.ajax({ url: "viewerWrap", type: "GET", data: { id: id } }); }`,
        },
      }
    );
    expect(resolvedViaSecondary.stage).toBe("resolved");
    expect(resolvedViaSecondary.documents).toHaveLength(1);
    expect(resolvedViaSecondary.documents[0].kind).toBe("pdf");
  });

  it("follows confirmed live PESU flow: actionType=44 shell -> actionType=60 Slides tab -> loadIframe /Academy/a/referenceMeterials/downloadslidecoursedoc/<uuid> -> PDF", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="cmc_breadcrum">My Courses &gt; UE24CS352A : Machine Learning</div>
        <ul class="nav-tabs"><li class="active"><a href="#u1">Unit 1: ML Foundations</a></li></ul>
        <div id="u1">
          <table>
            <thead><tr><th>Class</th><th>Slides</th></tr></thead>
            <tbody>
              <tr>
                <td>Introduction to Machine Learning</td>
                <td>
                  <a href="javascript:void(0)" onclick="handleclasscoursecontentunit('00000000-0000-4000-8000-000000000001','10001','10002','1',2,event)">1</a>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESU" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESU",
      ["Slides"]
    )!;
    snapshot.pageContext = { menuId: "653", subType: "3" };

    const slidePdf = await makeLabeledPdf(["ML_MODELS_P1", "ML_MODELS_P2"]);
    const saved = new Map<string, Uint8Array>();
    const requestedUrls: string[] = [];

    const state = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url, init) => {
        requestedUrls.push(url);
        const parsed = new URL(url);
        const headers = (init?.headers as Record<string, string> | undefined) ?? {};

        if (parsed.searchParams.get("actionType") === "44") {
          expect(headers["X-Requested-With"]).toBe("XMLHttpRequest");
          return new Response(
            `
              <input type="hidden" id="courseunitid" value="00000000-0000-4000-8000-000000000001">
              <input type="hidden" id="coursecontentid" value="10002">
              <input type="hidden" id="classno" value="1">
              <input type="hidden" id="subType" name="subType" value="3"/>
              <ul id="courseMaterialContent">
                <li><a data-toggle="tab" id="contentType_2" data-url="6403/60/2/10001" href="#c2">Slides</a></li>
              </ul>
              <div id="CourseContent"></div>
            `,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }

        if (parsed.searchParams.get("actionType") === "60") {
          expect(headers["X-Requested-With"]).toBe("XMLHttpRequest");
          expect(parsed.searchParams.get("selectedData")).toBe("10001");
          expect(parsed.searchParams.get("id")).toBe("2");
          expect(parsed.searchParams.get("unitid")).toBe(
            "00000000-0000-4000-8000-000000000001"
          );
          expect(parsed.searchParams.get("coursecontentid")).toBe("10002");
          expect(parsed.searchParams.get("classno")).toBe("1");
          expect(parsed.searchParams.get("subType")).toBe("3");
          expect(parsed.searchParams.get("menuId")).toBe("653");

          return new Response(
            `
              <div class="tab-content coursecontentnotes" id="content_2fixture">
                <div class="link-preview">
                  <a href="#" onclick="loadIframe('/Academy/a/referenceMeterials/downloadslidecoursedoc/00000000-0000-4000-8000-000000000002#view=FitH&toolbar=0&navpanes=0&scrollbar=0','00000000-0000-4000-8000-000000000002')">
                    ML models <span class="glyphicon glyphicon-eye-open"></span>
                  </a>
                  <iframe id="myIframe00000000-0000-4000-8000-000000000002" style="display:none;"></iframe>
                </div>
              </div>
            `,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }

        if (
          parsed.pathname ===
          "/Academy/a/referenceMeterials/downloadslidecoursedoc/00000000-0000-4000-8000-000000000002"
        ) {
          // Never send X-Requested-With on document downloads (avoids CORS preflight on CDN redirects)
          expect(headers["X-Requested-With"]).toBeUndefined();
          expect(parsed.hash).toBe("");
          return new Response(toBody(slidePdf), {
            status: 200,
            headers: { "content-type": "application/pdf" },
            url: "https://files.pesuacademy.com/elearning/UE24CS352A/slide.pdf",
          } as ResponseInit);
        }

        return new Response("Not Found", { status: 404 });
      },
      saveFile: async ({ relativePath, bytes }) => {
        saved.set(relativePath, bytes);
      },
      onStateChange: () => {},
    });

    expect(state.status).toBe("completed");
    expect(state.outputs.skipped).toHaveLength(0);
    expect(state.outputs.individualPdfPaths).toEqual([
      "CourseMerge/UE24CS352A/Unit 1 ML Foundations/ML models.pdf",
    ]);
    expect(state.outputs.combinedPageCount).toBe(2);

    const combined = saved.get(state.outputs.combinedPdfPath!)!;
    const outlines = await inspectPdfOutlines(combined);
    expect(outlines).toEqual([
      { title: "Introduction to Machine Learning", targetPageNumber: 1 },
    ]);
    expect(requestedUrls.some((u) => u.includes("actionType=60"))).toBe(true);
  });

  it("detects Unit 4 active tab, ignores all.min.css CDN links, and resolves PPTX via /Academy/a/referenceMeterials/downloadcoursedoc/ fallback", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="cmc_breadcrum">My Courses &gt; UE24CS352A : Machine Learning</div>
        <ul class="nav-tabs">
          <li class="active"><a href="#courseUnits">Course Units</a></li>
        </ul>
        <ul id="courselistunit">
          <li><a href="#u1">Unit 1: Intro</a></li>
          <li class="active"><a href="#u4">Unit 4: Unsupervised &amp; RL</a></li>
        </ul>
        <div id="u4" class="tab-pane active">
          <table>
            <thead><tr><th>Class</th><th>Slides</th></tr></thead>
            <tbody>
              <tr>
                <td>L1.1 - Clustering Intro</td>
                <td><a href="javascript:void(0)" onclick="handleclasscoursecontentunit('u4-uuid','10001','10003','1',2,event)">1</a></td>
              </tr>
            </tbody>
          </table>
        </div>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESU" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESU",
      ["Slides"]
    )!;

    expect(snapshot.unitName).toBe("Unit 4: Unsupervised & RL");

    const pptxBytes = makeFakePptxBytes();
    const saved = new Map<string, Uint8Array>();

    const state = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url) => {
        if (url.includes("actionType=44")) {
          return new Response(
            `
              <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css">
              <div class="link-preview" onclick="downloadcoursedoc('ppt-uuid-77')">L1.1 - Clustering Intro</div>
            `,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }
        if (url.endsWith("/Academy/s/referenceMeterials/downloadcoursedoc/ppt-uuid-77")) {
          return new Response("<html>404</html>", {
            status: 404,
            headers: { "content-type": "text/html" },
          });
        }
        if (url.endsWith("/Academy/a/referenceMeterials/downloadcoursedoc/ppt-uuid-77")) {
          return new Response(toBody(pptxBytes), {
            status: 200,
            headers: {
              "content-type":
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
      saveFile: async ({ relativePath, bytes }) => {
        saved.set(relativePath, bytes);
      },
      onStateChange: () => {},
    });

    expect(state.status).toBe("completed");
    expect(state.outputs.skipped).toHaveLength(0);
    expect(state.outputs.pptPaths).toEqual([
      "CourseMerge/UE24CS352A/Unit 4 Unsupervised & RL/ppt/L1.1 - Clustering Intro.pptx",
    ]);
    expect(saved.has("https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css")).toBe(false);
  });

  it.each([
    ["/Academy/s/studentProfilePESU", "/Academy/s/"],
    ["/Academy/s/materials/", "/Academy/s/materials/"],
  ])("downloads a PPTX through the portal's split window.open handler with base %s", async (basePath, directory) => {
    const origin = "https://www.pesuacademy.com";
    const actionUrl = `${origin}/Academy/s/studentProfilePESUAdmin?actionType=44`;
    const pageUrl = `${origin}/Academy/s/studentProfilePESU`;
    const expectedUrl = `${origin}${directory}referenceMeterials/downloadcoursedoc/fixture-deck`;
    const handler = `function downloadcoursedoc(e){var t="referenceMeterials";if(null!=e&&""!=e&&null!=e)t=t+"/downloadcoursedoc/"+e,window.open(t,"null");else showMessage("Document not available!","error")}`;
    const dom = new JSDOM(`
      <ul id="courselistunit"><li class="active"><a href="#u1">Unit 1</a></li></ul>
      <div id="u1"><table>
        <thead><tr><th>Class</th><th>Slides</th></tr></thead>
        <tbody><tr><td>Maths 1 for Cryptography</td><td><a href="${actionUrl}">1</a></td></tr></tbody>
      </table></div>`, { url: pageUrl });
    const snapshot = extractUnitSnapshotFromDocument(dom.window.document, pageUrl, ["Slides"])!;
    snapshot.pageContext = {
      documentBaseUrl: `${origin}${basePath}`,
      secondaryHandlerMap: { downloadcoursedoc: handler },
    };
    snapshot.saveMode = "zip";

    const requested: string[] = [];
    const saved: Array<{ bytes: Uint8Array; mimeType: string }> = [];
    const state = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url, init) => {
        requested.push(url);
        if (url === actionUrl) {
          return new Response(
            `<div href="javascript:void(0)" class="link-preview" onclick="downloadcoursedoc('fixture-deck')"><span class="pesu-icon-unlink"></span> Lecture -4 </div>`,
            { headers: { "content-type": "text/html" } }
          );
        }
        if (url === expectedUrl && init?.method === "GET") {
          return new Response(toBody(makeFakePptxBytes()));
        }
        return new Response("Forbidden", { status: 403 });
      },
      saveFile: async (entry) => { saved.push(entry); },
      onStateChange: () => {},
    });

    expect(requested).toEqual([actionUrl, expectedUrl]);
    expect(state.status).toBe("completed");
    expect(state.outputs.skipped).toHaveLength(0);
    expect(state.outputs.pptPaths).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(saved[0].mimeType).toBe("application/zip");
    expect(Buffer.from(saved[0].bytes).toString("latin1")).toContain("ppt/Maths 1 for Cryptography.pptx");
  });

  it("detects active Unit 3 tab via visual bottom-border / style outlier even without standard .active classes", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="cmc_breadcrum">My Courses &gt; UE24CS352A : Machine Learning</div>
        <ul class="unit-strip">
          <li><a href="javascript:void(0)" style="color: rgb(51, 51, 51);">Unit 1: Intro</a></li>
          <li><a href="javascript:void(0)" style="color: rgb(51, 51, 51);">Unit 2: Supervised</a></li>
          <li><a href="javascript:void(0)" style="color: rgb(0, 145, 205); border-bottom: 2px solid rgb(0, 145, 205);">Unit 3: Neural Networks</a></li>
          <li><a href="javascript:void(0)" style="color: rgb(51, 51, 51);">Unit 4: Unsupervised</a></li>
        </ul>
        <table>
          <thead><tr><th>Class</th><th>Slides</th></tr></thead>
          <tbody>
            <tr><td>Perceptron</td><td><a href="/files/p.pdf">1</a></td></tr>
          </tbody>
        </table>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESU" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESU",
      ["Slides"]
    )!;

    expect(snapshot.unitName).toBe("Unit 3: Neural Networks");
  });

  it("detects active Unit 3 via hidden #courseunitid matching tab onclick even without active class", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div class="cmc_breadcrum">My Courses &gt; UE24CS352A : Machine Learning</div>
        <input type="hidden" id="courseunitid" value="11111111-2222-3333-4444-555555555553" />
        <div class="unit-cards">
          <div><span onclick="loadUnit('aaaaaaaa-0000-0000-0000-000000000001')">Unit 1: Intro</span></div>
          <div><span onclick="loadUnit('11111111-2222-3333-4444-555555555553')">Unit 3: Neural Networks</span></div>
        </div>
        <table>
          <thead><tr><th>Class</th><th>Slides</th></tr></thead>
          <tbody>
            <tr><td>Perceptron</td><td><a href="/files/p.pdf">1</a></td></tr>
          </tbody>
        </table>
      </body></html>`,
      { url: "https://www.pesuacademy.com/Academy/s/studentProfilePESU" }
    );

    const snapshot = extractUnitSnapshotFromDocument(
      dom.window.document,
      "https://www.pesuacademy.com/Academy/s/studentProfilePESU",
      ["Slides"]
    )!;

    expect(snapshot.unitName).toBe("Unit 3: Neural Networks");
  });

  it("packs individual PDFs, ppt/, and Combined PDF into a single Store ZIP in zip saveMode", async () => {
    const pdfBytes = await makeLabeledPdf(["SLIDE_1"]);
    const pptxBytes = makeFakePptxBytes();
    const saved: Array<{ relativePath: string; mimeType: string; bytes: Uint8Array }> = [];

    const snapshot: CapturedUnitSnapshot = {
      origin: "https://www.pesuacademy.com",
      pageUrl: "https://www.pesuacademy.com/Academy/s/studentProfilePESU",
      courseCode: "UE24CS352A",
      courseTitle: "Machine Learning",
      unitName: "Unit 3: Neural Networks",
      selectedColumns: ["Slides"],
      saveMode: "zip",
      classes: [
        {
          classIndex: 0,
          classTitle: "Perceptron",
          materials: [
            {
              id: "c0-slides",
              classIndex: 0,
              classTitle: "Perceptron",
              column: "Slides",
              columnOrder: 0,
              pageTitle: "Perceptron",
              action: {
                kind: "direct",
                url: "https://www.pesuacademy.com/files/perceptron.pdf",
              },
            },
          ],
        },
        {
          classIndex: 1,
          classTitle: "Backprop",
          materials: [
            {
              id: "c1-slides",
              classIndex: 1,
              classTitle: "Backprop",
              column: "Slides",
              columnOrder: 0,
              pageTitle: "Backprop",
              action: {
                kind: "direct",
                url: "https://www.pesuacademy.com/files/backprop.pptx",
              },
            },
          ],
        },
      ],
    };

    const state = await runUnitMergeJob(snapshot, {
      fetchImpl: async (url) => {
        if (url.endsWith("perceptron.pdf")) {
          return new Response(toBody(pdfBytes), {
            status: 200,
            headers: { "content-type": "application/pdf" },
          });
        }
        return new Response(toBody(pptxBytes), {
          status: 200,
          headers: {
            "content-type":
              "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          },
        });
      },
      saveFile: async (entry) => {
        saved.push(entry);
      },
      onStateChange: () => {},
    });

    expect(state.status).toBe("completed");
    expect(saved).toHaveLength(1);
    expect(saved[0].mimeType).toBe("application/zip");
    expect(saved[0].relativePath).toBe(
      "CourseMerge/UE24CS352A_Unit 3 Neural Networks.zip"
    );
    expect(state.outputs.zipArchivePath).toBe(saved[0].relativePath);
    // PK\x03\x04 local header signature and all expected inner archive paths present
    expect(saved[0].bytes[0]).toBe(0x50);
    expect(saved[0].bytes[1]).toBe(0x4b);
    expect(saved[0].bytes[2]).toBe(0x03);
    expect(saved[0].bytes[3]).toBe(0x04);
    const ascii = Buffer.from(saved[0].bytes).toString("latin1");
    expect(ascii).toContain("Perceptron.pdf");
    expect(ascii).toContain("ppt/Backprop.pptx");
    expect(ascii).toContain("UE24CS352A_Unit 3 Neural Networks_Combined.pdf");
  });
});
