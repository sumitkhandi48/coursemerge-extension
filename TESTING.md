# CourseMerge 1.0.13

## Load the extension

1. Extract the ZIP. In Chrome or Edge, open the extensions page and turn on Developer mode.
2. Disable the old CourseMerge copy if it is still enabled. Select **Load unpacked** and choose the extracted `coursemerge-extension/dist` folder.
3. Check that the extension shows version 1.0.13. Refresh any PESU Academy tabs that were already open.

## Browser checks

| Condition | Expected result |
| --- | --- |
| While signed in, open UE24CS342AA4, Unit 1. Select **Slides** and **ZIP bundle**, then start the merge. | The run finishes. Compare the ZIP with the selected unit and spot-check the combined PDF’s page order, bookmarks and individual slide PDFs. |
| Select multiple columns in a unit with both PDFs and decks. Run ZIP and separate save modes. | Up to two material downloads run at once. The saved originals follow the displayed class and attachment order. Within each class, selected columns follow Slides → Notes → QB → QA → Assignments. The combined PDF and bookmarks follow the same sequence for PDFs. |
| In separate mode, leave a Save As dialog open for more than 20 seconds. | CourseMerge starts the next save only after the current download completes. |
| Check the PowerPoint decks that previously showed HTTP 403, starting with “Maths 1 for Cryptography”. | The extension resolves the portal’s relative `downloadcoursedoc` link using the course page’s base URL. Downloaded PowerPoint decks appear under `ppt/`. |
| Run a unit whose ZIP exceeds 48 MiB, including the unit that previously hit Chrome’s 64 MiB message limit. Try browser Downloads and a linked save folder. | Saving finishes in each mode. The ZIP opens and contains the combined PDF, individual PDFs, and any accessible PowerPoint decks. |
| The browser can open “Classical Ciphers - 1” from the unit, but the extension’s background request to that file receives HTTP 401 or 403. | CourseMerge retries the same URL once through the open PESU tab. If that request returns a PDF, the deck is included. |
| A file or its download server returns HTTP 401 or 403 without presenting the PESU sign-in page. | Only the unavailable file is skipped. Earlier and later available PDFs are included. The item’s reason and **Copy debug** show the HTTP status. |
| A file link legitimately redirects to PESU sign-in during a run. | CourseMerge stops queuing files, cancels the other transfer, and displays **Sign in to PESU Academy**. Sign back in, reopen the course unit, and rerun. |
| A signed-in request fails at the network level. | The affected item reports a fetch failure. Other available items continue to merge. |
| A unit contains both PDFs and presentations. | The combined PDF contains the PDF pages. PPT and PPTX files appear under `ppt/` in the ZIP. |

For the live Unit 1 run, open “Classical Ciphers - 1” in PESU itself if it is skipped. If it opens there but still fails in CourseMerge, copy the extension’s diagnostics and record the HTTP status and final hostname from Chrome DevTools. Remove any signed URL query string before sharing the result.

## Automated checks

From the extracted project folder, with Node.js 24:

```sh
npm ci
npm test
npm run build
```

The fixtures verify a two-transfer limit, out-of-order finishes, original file order in both modes, PDF pages and bookmarks, large file transfers, the relative PowerPoint download handler, file-level HTTP 401/403, and cancellation on a portal sign-in redirect. The browser checks exercise your PESU session and course materials.
