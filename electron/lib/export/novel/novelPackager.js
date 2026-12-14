/**
 * Đóng gói truyện chữ (mỗi chương 1 file .txt trong <Truyện>/<Chương>/) thành 1 file EPUB.
 *
 * EPUB dùng được cho Kindle qua "Send to Kindle" (email / app / web), Kobo, Apple Books,
 * Google Play Books… File ghi vào thư mục truyện: <Truyện>/<Tên truyện>.epub.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const archiver = require('archiver');

const MAX_CHAPTER_BYTES = 5 * 1024 * 1024;
const COVER_NAMES = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp'];

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeFileBase(raw, fallback = 'truyen') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 150)
    .trim();
  return cleaned || fallback;
}

/** Số chương từ "Chương 12: …", "Chương 12.5 …" hoặc tên thư mục "Chap 012". */
function chapterSortKey(fileName, dirName) {
  const fromFile = String(fileName).match(/ch(?:ươ|uo)ng\s*(\d+(?:\.\d+)?)/i);
  if (fromFile) return Number(fromFile[1]);
  const fromDir = String(dirName).match(/(\d+(?:\.\d+)?)/);
  if (fromDir) return Number(fromDir[1]);
  return Number.POSITIVE_INFINITY;
}

/**
 * Đọc các chương .txt trong thư mục truyện, sắp theo số chương.
 * @returns {{ number:number, title:string, paragraphs:string[], file:string }[]}
 */
function collectNovelChapters(mangaDir) {
  const chapters = [];
  let entries = [];
  try {
    entries = fs.readdirSync(mangaDir, { withFileTypes: true });
  } catch {
    return chapters;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(mangaDir, entry.name);
    let files = [];
    try {
      files = fs.readdirSync(dirPath).filter((f) => f.toLowerCase().endsWith('.txt'));
    } catch {
      continue;
    }
    for (const file of files) {
      const filePath = path.join(dirPath, file);
      let st;
      try {
        st = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_CHAPTER_BYTES) continue;
      const text = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
      const lines = text.split('\n').map((l) => l.trim());
      const firstIdx = lines.findIndex(Boolean);
      if (firstIdx < 0) continue;
      const title = lines[firstIdx];
      const paragraphs = lines.slice(firstIdx + 1).filter(Boolean);
      // File .txt từ bản cũ có thể lặp tiêu đề ở dòng đầu nội dung.
      const norm = (s) => s.replace(/\s+/g, ' ').toLowerCase();
      if (paragraphs.length && norm(paragraphs[0]) === norm(title)) paragraphs.shift();
      chapters.push({ number: chapterSortKey(file, entry.name), title, paragraphs, file: filePath });
    }
  }
  chapters.sort((a, b) => a.number - b.number || a.title.localeCompare(b.title, 'vi'));
  return chapters;
}

function findCover(mangaDir) {
  for (const name of COVER_NAMES) {
    const p = path.join(mangaDir, name);
    try {
      const st = fs.lstatSync(p);
      if (st.isFile() && st.size > 0) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

function coverMediaType(coverPath) {
  const ext = path.extname(coverPath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

const STYLE_CSS = `body { margin: 0 4%; line-height: 1.55; font-family: serif; }
h1, h2 { text-align: center; line-height: 1.3; margin: 1.2em 0 1em; }
h2 { font-size: 1.3em; }
p { text-indent: 1.5em; margin: 0 0 0.55em; text-align: justify; }
.meta { text-align: center; text-indent: 0; }
.cover { text-align: center; margin: 0; padding: 0; }
.cover img { max-width: 100%; max-height: 100%; }
`;

function xhtmlPage(title, bodyInner) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="vi" lang="vi">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(title)}</title>
  <link rel="stylesheet" type="text/css" href="../style.css"/>
</head>
<body>
${bodyInner}
</body>
</html>
`;
}

/**
 * Tạo EPUB 3 (kèm toc.ncx để tương thích EPUB 2 / Kindle).
 * @param {object} opts
 * @param {string} opts.mangaDir  Thư mục truyện chứa các thư mục chương.
 * @param {string} opts.title
 * @param {string} [opts.author]
 * @param {string} [opts.description]
 * @param {string} [opts.sourceUrl]
 * @param {string} [opts.outputPath] Mặc định <mangaDir>/<title>.epub
 * @returns {Promise<{ ok:boolean, path?:string, chapterCount?:number, error?:string }>}
 */
async function buildNovelEpub(opts) {
  const { mangaDir, title, author = '', description = '', sourceUrl = '' } = opts || {};
  if (!mangaDir || !title) return { ok: false, error: 'Thiếu thư mục hoặc tên truyện.' };
  const chapters = collectNovelChapters(mangaDir);
  if (!chapters.length) return { ok: false, error: 'Chưa có chương .txt nào để đóng gói.' };

  const outputPath = opts.outputPath || path.join(mangaDir, `${safeFileBase(title)}.epub`);
  const tmpPath = `${outputPath}.part-${process.pid}-${Date.now()}`;
  const coverPath = findCover(mangaDir);
  const bookId = `urn:uuid:${crypto
    .createHash('sha1')
    .update(sourceUrl || title)
    .digest('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')}`;
  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const chapterItems = chapters.map((ch, i) => ({
    ...ch,
    id: `c${String(i + 1).padStart(5, '0')}`,
    href: `text/c${String(i + 1).padStart(5, '0')}.xhtml`,
  }));

  const manifest = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
    '<item id="titlepage" href="text/title.xhtml" media-type="application/xhtml+xml"/>',
  ];
  const spine = [];
  if (coverPath) {
    const coverHref = `images/cover${path.extname(coverPath).toLowerCase() || '.jpg'}`;
    manifest.push(
      `<item id="cover-image" href="${coverHref}" media-type="${coverMediaType(coverPath)}" properties="cover-image"/>`,
      '<item id="coverpage" href="text/cover.xhtml" media-type="application/xhtml+xml"/>',
    );
    spine.push('<itemref idref="coverpage" linear="no"/>');
  }
  spine.push('<itemref idref="titlepage"/>');
  for (const ch of chapterItems) {
    manifest.push(`<item id="${ch.id}" href="${ch.href}" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${ch.id}"/>`);
  }

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="vi">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(bookId)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>vi</dc:language>
    ${author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : ''}
    ${description ? `<dc:description>${escapeXml(description)}</dc:description>` : ''}
    ${sourceUrl ? `<dc:source>${escapeXml(sourceUrl)}</dc:source>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
    ${coverPath ? '<meta name="cover" content="cover-image"/>' : ''}
  </metadata>
  <manifest>
    ${manifest.join('\n    ')}
  </manifest>
  <spine toc="ncx">
    ${spine.join('\n    ')}
  </spine>
</package>
`;

  const navList = chapterItems
    .map((ch) => `      <li><a href="${ch.href}">${escapeXml(ch.title)}</a></li>`)
    .join('\n');
  const nav = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="vi" lang="vi">
<head><meta charset="utf-8"/><title>Mục lục</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Mục lục</h1>
    <ol>
${navList}
    </ol>
  </nav>
</body>
</html>
`;

  const ncxPoints = chapterItems
    .map(
      (ch, i) => `    <navPoint id="np${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(ch.title)}</text></navLabel>
      <content src="${ch.href}"/>
    </navPoint>`,
    )
    .join('\n');
  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="vi">
  <head>
    <meta name="dtb:uid" content="${escapeXml(bookId)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>
${ncxPoints}
  </navMap>
</ncx>
`;

  const container = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  const titlePage = xhtmlPage(
    title,
    `<h1>${escapeXml(title)}</h1>
${author ? `<p class="meta">${escapeXml(author)}</p>` : ''}
<p class="meta">${chapters.length} chương</p>
${description
  .split(/\n+/)
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => `<p>${escapeXml(l)}</p>`)
  .join('\n')}`,
  );

  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath);
    const zip = archiver('zip', { zlib: { level: 9 } });
    out.on('close', resolve);
    out.on('error', reject);
    zip.on('error', reject);
    zip.pipe(out);
    // mimetype phải là file đầu tiên và không nén (chuẩn OCF).
    zip.append('application/epub+zip', { name: 'mimetype', store: true });
    zip.append(container, { name: 'META-INF/container.xml' });
    zip.append(opf, { name: 'OEBPS/content.opf' });
    zip.append(nav, { name: 'OEBPS/nav.xhtml' });
    zip.append(ncx, { name: 'OEBPS/toc.ncx' });
    zip.append(STYLE_CSS, { name: 'OEBPS/style.css' });
    zip.append(titlePage, { name: 'OEBPS/text/title.xhtml' });
    if (coverPath) {
      const coverHref = `images/cover${path.extname(coverPath).toLowerCase() || '.jpg'}`;
      zip.append(fs.createReadStream(coverPath), { name: `OEBPS/${coverHref}` });
      zip.append(
        xhtmlPage(title, `<div class="cover"><img src="../${coverHref}" alt="${escapeXml(title)}"/></div>`),
        { name: 'OEBPS/text/cover.xhtml' },
      );
    }
    for (const ch of chapterItems) {
      const body = `<h2>${escapeXml(ch.title)}</h2>\n${ch.paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join('\n')}`;
      zip.append(xhtmlPage(ch.title, body), { name: `OEBPS/${ch.href}` });
    }
    zip.finalize();
  }).catch((err) => {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  });

  fs.renameSync(tmpPath, outputPath);
  return { ok: true, path: outputPath, chapterCount: chapters.length };
}

// ── Tự đóng gói sau khi tải (debounce theo thư mục truyện) ─────────────────────

const PACK_DELAY_MS = 10_000;
const jobs = new Map(); // mangaDir -> { timer, running, rerun, opts }

function schedulePackNovel(opts) {
  const mangaDir = opts && opts.mangaDir;
  if (!mangaDir) return;
  let job = jobs.get(mangaDir);
  if (!job) {
    job = { timer: null, running: false, rerun: false, opts };
    jobs.set(mangaDir, job);
  }
  job.opts = { ...job.opts, ...opts };
  if (job.running) {
    job.rerun = true;
    return;
  }
  if (job.timer) clearTimeout(job.timer);
  job.timer = setTimeout(() => runJob(mangaDir), PACK_DELAY_MS);
  job.timer.unref?.();
}

async function runJob(mangaDir) {
  const job = jobs.get(mangaDir);
  if (!job) return;
  job.timer = null;
  job.running = true;
  job.rerun = false;
  const { onLog, resolveMeta, ...base } = job.opts;
  const log = (msg, level = 'info') => {
    try {
      if (typeof onLog === 'function') onLog(msg, level);
    } catch {
      /* sender may be gone */
    }
  };
  try {
    let meta = {};
    if (typeof resolveMeta === 'function') {
      try {
        meta = (await resolveMeta()) || {};
      } catch {
        meta = {};
      }
    }
    const res = await buildNovelEpub({ ...base, ...meta, mangaDir });
    if (res.ok) log(`📚 Đã đóng gói EPUB (${res.chapterCount} chương): ${res.path}`, 'success');
    else log(`Không đóng gói được EPUB: ${res.error}`, 'warn');
  } catch (err) {
    log(`Lỗi đóng gói EPUB: ${err?.message || err}`, 'error');
  } finally {
    job.running = false;
    if (job.rerun) schedulePackNovel({ mangaDir });
    else jobs.delete(mangaDir);
  }
}

module.exports = {
  escapeXml,
  safeFileBase,
  chapterSortKey,
  collectNovelChapters,
  buildNovelEpub,
  schedulePackNovel,
  PACK_DELAY_MS,
};
