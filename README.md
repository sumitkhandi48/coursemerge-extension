# CourseMerge

CourseMerge is a Chrome extension that downloads the materials from a selected PESU Academy unit and combines its PDFs in the order shown on the course page. PowerPoint decks are saved in a `ppt/` folder alongside the original PDFs.

## Install from source

Build with Node.js 24 and npm.

```sh
npm ci
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose `dist/`. If you’re installing from a packaged release, extract the ZIP and choose the folder containing `manifest.json`.

## Merge a unit

1. Sign in to PESU Academy and open the course unit you want.
2. Open CourseMerge and choose the material columns to include.
3. Choose **ZIP bundle** for one archive or **Separate files** for individual downloads.
4. Select **Merge unit PDFs**. Review any skipped items in the results.

CourseMerge can fetch two materials at once. The original files, combined PDF pages, and bookmarks follow the displayed class and attachment order. Within a class, selected columns follow Slides → Notes → QB → QA → Assignments. PowerPoint files retain their original format.

## Permissions and data

- CourseMerge reads the course unit shown in your PESU Academy tab and uses your signed-in browser session to request its materials. It processes the files in your browser.
- Chrome’s download permission saves the results. The offscreen extension page prepares files for saving, and Chrome storage keeps preferences and job status. If you link a folder, its handle is stored locally in IndexedDB.
- CourseMerge is an independent project for PESU Academy users.

## Tests

```sh
npm test
```

See [TESTING.md](TESTING.md) for the signed-in browser checks and regression cases. When reporting a problem, describe the issue and review the copied diagnostics before posting them publicly.

## License

This project uses the [MIT License](LICENSE). The packaged build includes separate notices for bundled dependencies.
