chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "convert-tab-to-epub") {
    return;
  }

  convertTabToEpub(message.tabId)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "EPUB action failed."
      });
    });

  return true;
});

async function convertTabToEpub(tabId) {
  const prepared = await prepareTabEpub(tabId);
  const url = await blobToDataUrl(prepared.epubBlob);

  await chrome.downloads.download({
    url,
    filename: prepared.filename,
    saveAs: true
  });

  return { filename: prepared.filename };
}

async function prepareTabEpub(tabId) {
  const tab = await chrome.tabs.get(tabId);

  if (!tab?.id) {
    throw new Error("The selected tab is no longer available.");
  }

  if (!tab.url || !/^https?:/i.test(tab.url)) {
    throw new Error("Only regular web pages can be converted.");
  }

  const extraction = await extractPageFromTab(tab.id);
  if (!extraction?.ok || !extraction.payload) {
    throw new Error(extraction?.error || "Could not extract page content.");
  }

  const epubBlob = await buildEpub(extraction.payload);
  const filename = `${safeFileName(extraction.payload.title || "page")}.epub`;

  return {
    tab,
    payload: extraction.payload,
    epubBlob,
    filename
  };
}

async function extractPageFromTab(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: "extract-page" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missingReceiver = /Receiving end does not exist|Could not establish connection/i.test(message);

    if (!missingReceiver) {
      throw error;
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["defuddle.js", "content.js"]
    });

    return chrome.tabs.sendMessage(tabId, { type: "extract-page" });
  }
}

function normalizeUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function isSafeRemoteImageUrl(imageUrl, pageUrl) {
  let resourceUrl;
  try {
    resourceUrl = new URL(imageUrl);
  } catch {
    return false;
  }

  if (!/^https?:$/i.test(resourceUrl.protocol)) {
    return false;
  }

  const resourceHost = normalizeHostname(resourceUrl.hostname);
  let pageHost = "";
  if (pageUrl) {
    try {
      pageHost = normalizeHostname(new URL(pageUrl).hostname);
    } catch {
      pageHost = "";
    }
  }
  if (pageHost && resourceHost === pageHost) {
    return true;
  }

  return !isPrivateOrLocalHostname(resourceHost);
}

function normalizeHostname(hostname) {
  return String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
}

function isPrivateOrLocalHostname(hostname) {
  if (!hostname) {
    return true;
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    (!hostname.includes(".") && !hostname.includes(":"))
  ) {
    return true;
  }

  if (isPrivateIpv4(hostname) || isPrivateIpv6(hostname)) {
    return true;
  }

  return false;
}

function isPrivateIpv4(hostname) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return false;
  }

  const octets = hostname.split(".").map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }

  const [a, b] = octets;
  if (a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 0) {
    return true;
  }

  return false;
}

function isPrivateIpv6(hostname) {
  if (!hostname.includes(":")) {
    return false;
  }

  return (
    hostname === "::1" ||
    hostname === "0:0:0:0:0:0:0:1" ||
    /^fe[89ab][0-9a-f]:/i.test(hostname) ||
    /^f[cd][0-9a-f]{2}:/i.test(hostname)
  );
}

const MAX_IMAGES = 150;
const MAX_IMAGE_BYTES = 60 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1600;
const IMAGE_FETCH_CONCURRENCY = 6;

async function buildEpub(payload) {
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const identifier = `urn:uuid:${crypto.randomUUID()}`;
  const language = sanitizeLanguage(payload.language);
  const title = payload.title || "Untitled page";
  const author = payload.author || "";
  const pageUrl = payload.sourceUrl || "";
  const siteName = payload.siteName || hostnameOf(pageUrl);
  const sourceSections = normalizeSections(payload);

  const imageStore = createImageStore(pageUrl);
  const [coverArt, embeddedContents] = await Promise.all([
    payload.coverImageUrl ? imageStore.fetchRaw(payload.coverImageUrl) : Promise.resolve(null),
    embedImages(sourceSections.map((section) => section.contentXhtml), imageStore)
  ]);

  const coverImage = await makeCoverImage({ title, author, siteName, art: coverArt });

  const sections = sourceSections.map((section, index) => {
    const number = String(index + 1).padStart(3, "0");
    const contentXhtml = embeddedContents[index];
    return {
      id: `section-${number}`,
      title: section.title || `Section ${index + 1}`,
      headings: Array.isArray(section.headings) ? section.headings : [],
      href: `text/section-${number}.xhtml`,
      path: `OEBPS/text/section-${number}.xhtml`,
      contentXhtml,
      properties: detectContentProperties(contentXhtml)
    };
  });

  const images = imageStore.images();
  const files = [
    { path: "mimetype", data: "application/epub+zip", store: true },
    {
      path: "META-INF/container.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
    },
    {
      path: "OEBPS/content.opf",
      data: makePackageDocument({
        identifier,
        title,
        author,
        language,
        description: payload.description || "",
        published: payload.published || "",
        publisher: siteName,
        sourceUrl: pageUrl,
        modified,
        coverImage,
        images,
        sections
      })
    },
    { path: "OEBPS/nav.xhtml", data: makeNavDocument(title, language, sections, Boolean(coverImage)) },
    { path: "OEBPS/styles/book.css", data: makeStylesheet() },
    ...(coverImage ? [
      { path: "OEBPS/text/cover.xhtml", data: makeCoverDocument(title, language, coverImage) },
      { path: coverImage.path, data: coverImage.data, store: true }
    ] : []),
    ...sections.map((section) => ({ path: section.path, data: section.contentXhtml })),
    ...images.map((image) => ({ path: image.path, data: image.data, store: true }))
  ];

  return createZip(files);
}

function normalizeSections(payload) {
  const sections = Array.isArray(payload.sections)
    ? payload.sections.filter((section) => section?.contentXhtml)
    : [];

  if (!sections.length) {
    throw new Error("No readable content was found on this page.");
  }

  return sections;
}

function detectContentProperties(contentXhtml) {
  const properties = [];
  if (/<math[\s>]/.test(contentXhtml)) {
    properties.push("mathml");
  }
  if (/<svg[\s>]/.test(contentXhtml)) {
    properties.push("svg");
  }
  return properties;
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

// Fetches each distinct image once and hands out stable file names.
function createImageStore(pageUrl) {
  const byUrl = new Map();
  const stored = [];
  let totalBytes = 0;

  return {
    async fetchRaw(url) {
      if (!isSafeRemoteImageUrl(url, pageUrl)) {
        return null;
      }
      return fetchImageBlob(url);
    },

    async get(url) {
      if (!byUrl.has(url)) {
        byUrl.set(url, (async () => {
          if (stored.length >= MAX_IMAGES || totalBytes >= MAX_IMAGE_BYTES || !isSafeRemoteImageUrl(url, pageUrl)) {
            return null;
          }

          const blob = await fetchImageBlob(url);
          const prepared = blob ? await prepareImageForBook(blob) : null;
          if (!prepared || totalBytes + prepared.data.length > MAX_IMAGE_BYTES || stored.length >= MAX_IMAGES) {
            return null;
          }

          const index = stored.length + 1;
          const relativePath = `images/image-${String(index).padStart(3, "0")}.${extensionForMediaType(prepared.mediaType)}`;
          const image = {
            id: `image-${index}`,
            path: `OEBPS/${relativePath}`,
            relativePath,
            mediaType: prepared.mediaType,
            data: prepared.data
          };
          stored.push(image);
          totalBytes += prepared.data.length;
          return image;
        })());
      }
      return byUrl.get(url);
    },

    images() {
      return stored;
    }
  };
}

async function fetchImageBlob(url) {
  try {
    const response = await fetch(url, { credentials: "omit" });
    if (!response.ok) {
      return null;
    }
    const blob = await response.blob();
    return blob.size ? blob : null;
  } catch {
    return null;
  }
}

// Returns { mediaType, data } in a format every reader supports, converting WebP/AVIF
// and shrinking oversized images.
async function prepareImageForBook(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sniffed = sniffImageType(bytes) || normalizeMimeType(blob.type);

  if (!sniffed) {
    return null;
  }

  if (sniffed === "image/svg+xml") {
    const text = new TextDecoder().decode(bytes);
    if (/<script[\s>]|<foreignObject[\s>]|\bxlink:href="https?:|\bhref="https?:/i.test(text)) {
      return rasterizeImage(blob, "image/png");
    }
    return { mediaType: sniffed, data: bytes };
  }

  if (sniffed === "image/gif") {
    return { mediaType: sniffed, data: bytes };
  }

  const isCoreRaster = sniffed === "image/jpeg" || sniffed === "image/png";
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return isCoreRaster ? { mediaType: sniffed, data: bytes } : null;
  }

  const tooLarge = Math.max(bitmap.width, bitmap.height) > MAX_IMAGE_DIMENSION;
  bitmap.close();

  // Tiny images are usually tracking pixels or icons.
  if (!tooLarge && isCoreRaster) {
    return { mediaType: sniffed, data: bytes };
  }

  return rasterizeImage(blob, sniffed === "image/png" ? "image/png" : "image/jpeg");
}

async function rasterizeImage(blob, targetType) {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");

    if (targetType === "image/jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const output = await canvas.convertToBlob({ type: targetType, quality: 0.85 });
    return { mediaType: targetType, data: new Uint8Array(await output.arrayBuffer()) };
  } catch {
    return null;
  }
}

function sniffImageType(bytes) {
  const startsWith = (...values) => values.every((value, index) => bytes[index] === value);
  if (startsWith(0xff, 0xd8, 0xff)) {
    return "image/jpeg";
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47)) {
    return "image/png";
  }
  if (startsWith(0x47, 0x49, 0x46, 0x38)) {
    return "image/gif";
  }
  if (startsWith(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (String.fromCharCode(...bytes.subarray(4, 12)).match(/^ftyp(avif|avis|heic|mif1)/)) {
    return "image/avif";
  }
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    return "image/svg+xml";
  }
  return "";
}

function normalizeMimeType(type) {
  const value = String(type || "").toLowerCase().split(";")[0].trim();
  return value.startsWith("image/") ? value : "";
}

async function embedImages(contents, imageStore) {
  const pattern = /<img\b[^>]*?\ssrc="([^"]+)"[^>]*>/gi;
  const urls = new Set();
  for (const content of contents) {
    for (const match of content.matchAll(pattern)) {
      const src = decodeXmlEntities(match[1]);
      if (/^https?:/i.test(src)) {
        urls.add(src);
      }
    }
  }

  // Fetch in document order with limited parallelism so numbering follows reading order.
  const queue = Array.from(urls);
  const resolved = new Map();
  for (let index = 0; index < queue.length; index += IMAGE_FETCH_CONCURRENCY) {
    const batch = queue.slice(index, index + IMAGE_FETCH_CONCURRENCY);
    const results = await Promise.all(batch.map((url) => imageStore.get(url)));
    batch.forEach((url, offset) => resolved.set(url, results[offset]));
  }

  return contents.map((content) => content.replace(pattern, (wholeTag, rawSrc) => {
    const src = decodeXmlEntities(rawSrc);
    const alt = decodeXmlEntities(extractAttribute(wholeTag, "alt"));
    const embedded = resolved.get(src);

    if (src.startsWith("data:") && /^data:image\/(png|jpeg|gif)[;,]/i.test(src)) {
      return wholeTag;
    }

    if (embedded) {
      return wholeTag.replace(rawSrc, escapeAttribute(`../${embedded.relativePath}`));
    }

    return alt ? `<span class="image-note">${escapeXml(`[Image: ${alt}]`)}</span>` : "";
  }));
}

// Draws a simple typographic cover so the book looks right in library views,
// with the page's lead image when it has one.
async function makeCoverImage({ title, author, siteName, art }) {
  try {
    const width = 1200;
    const height = 1800;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    const margin = 110;

    context.fillStyle = "#f4efe6";
    context.fillRect(0, 0, width, height);
    context.fillStyle = "#1d1a16";
    context.fillRect(0, 0, width, 24);

    let bitmap = null;
    if (art) {
      try {
        bitmap = await createImageBitmap(art);
      } catch {
        bitmap = null;
      }
    }

    const artTop = 1010;
    const textBottom = bitmap ? artTop - 70 : height - 260;

    context.fillStyle = "#8a7a64";
    context.font = "600 38px Helvetica, Arial, sans-serif";
    context.textBaseline = "alphabetic";
    context.fillText(truncateToWidth(context, (siteName || "").toUpperCase(), width - margin * 2), margin, 190);

    let fontSize = 104;
    let lines = [];
    for (; fontSize >= 52; fontSize -= 6) {
      context.font = `700 ${fontSize}px Georgia, "Times New Roman", serif`;
      lines = wrapText(context, title, width - margin * 2);
      if (290 + lines.length * fontSize * 1.18 < textBottom - 120 && lines.length <= 7) {
        break;
      }
    }
    lines = lines.slice(0, 7);
    context.fillStyle = "#1d1a16";
    lines.forEach((line, index) => {
      context.fillText(line, margin, 290 + fontSize + index * fontSize * 1.18);
    });

    if (author) {
      context.fillStyle = "#5a4e40";
      context.font = "italic 46px Georgia, serif";
      const authorY = 290 + fontSize + lines.length * fontSize * 1.18 + 50;
      context.fillText(truncateToWidth(context, author, width - margin * 2), margin, authorY);
    }

    if (bitmap) {
      const boxWidth = width - margin * 2;
      const boxHeight = height - artTop - margin;
      const scale = Math.max(boxWidth / bitmap.width, boxHeight / bitmap.height);
      const drawWidth = bitmap.width * scale;
      const drawHeight = bitmap.height * scale;
      context.save();
      context.beginPath();
      context.rect(margin, artTop, boxWidth, boxHeight);
      context.clip();
      context.drawImage(bitmap, margin + (boxWidth - drawWidth) / 2, artTop + (boxHeight - drawHeight) / 2, drawWidth, drawHeight);
      context.restore();
      bitmap.close();
    } else {
      context.fillStyle = "#1d1a16";
      context.fillRect(margin, height - 200, 160, 8);
    }

    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
    return {
      id: "cover-image",
      path: "OEBPS/images/cover.jpg",
      relativePath: "images/cover.jpg",
      mediaType: "image/jpeg",
      data: new Uint8Array(await blob.arrayBuffer())
    };
  } catch {
    return null;
  }
}

function wrapText(context, text, maxWidth) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (context.measureText(candidate).width <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) {
    lines.push(line);
  }
  return lines.map((value) => truncateToWidth(context, value, maxWidth));
}

function truncateToWidth(context, text, maxWidth) {
  let value = text;
  if (context.measureText(value).width <= maxWidth) {
    return value;
  }
  while (value.length > 1 && context.measureText(`${value}…`).width > maxWidth) {
    value = value.slice(0, -1);
  }
  return `${value.trimEnd()}…`;
}

function makeStylesheet() {
  // Colours are left to the reading app (so night modes work); only structure is styled.
  return `@charset "UTF-8";

body {
  margin: 0 3%;
  line-height: 1.5;
  orphans: 2;
  widows: 2;
}

.chapter {
  margin: 0;
  padding: 0;
}

.title-block {
  margin: 1.5em 0 2em;
  padding-bottom: 1em;
  border-bottom: 1px solid #999;
}

.title-block h1 {
  margin: 0 0 0.4em;
  font-size: 1.8em;
  line-height: 1.15;
}

.title-block p {
  margin: 0.2em 0;
  font-size: 0.9em;
  opacity: 0.75;
  text-indent: 0;
}

.title-block .source a {
  text-decoration: none;
}

h1, h2, h3, h4, h5, h6 {
  line-height: 1.25;
  margin: 1.6em 0 0.6em;
  page-break-after: avoid;
  break-after: avoid;
  page-break-inside: avoid;
  break-inside: avoid;
}

h1 { font-size: 1.6em; }
h2 { font-size: 1.35em; }
h3 { font-size: 1.15em; }
h4, h5, h6 { font-size: 1em; }

p {
  margin: 0 0 0.9em;
}

a {
  color: inherit;
  text-decoration: underline;
}

img {
  max-width: 100%;
  height: auto;
}

p > img:only-child,
a > img:only-child,
div > img,
figure img {
  display: block;
  margin: 1em auto;
}

figure {
  margin: 1.4em 0;
  text-align: center;
  page-break-inside: avoid;
  break-inside: avoid;
}

figcaption {
  margin-top: 0.4em;
  font-size: 0.85em;
  opacity: 0.75;
}

.image-note {
  display: block;
  margin: 0.6em 0;
  font-size: 0.85em;
  font-style: italic;
  opacity: 0.7;
}

blockquote {
  margin: 1.2em 0;
  padding: 0 0 0 1em;
  border-left: 3px solid #999;
}

ul, ol {
  margin: 0 0 1em;
  padding-left: 1.6em;
}

li {
  margin: 0.25em 0;
}

li > p {
  margin: 0.3em 0;
}

dt {
  font-weight: bold;
  margin-top: 0.6em;
}

dd {
  margin: 0 0 0.6em 1.5em;
}

pre {
  margin: 1em 0;
  padding: 0.6em 0.8em;
  border: 1px solid #aaa;
  border-radius: 4px;
  font-size: 0.8em;
  line-height: 1.4;
  white-space: pre-wrap;
  word-wrap: break-word;
  overflow-wrap: break-word;
}

code, kbd, samp {
  font-family: "Menlo", "Consolas", "Courier New", monospace;
  font-size: 0.88em;
}

pre code {
  font-size: 1em;
}

table {
  width: 100%;
  margin: 1em 0;
  border-collapse: collapse;
  font-size: 0.85em;
}

th, td {
  padding: 0.35em 0.5em;
  border: 1px solid #aaa;
  text-align: left;
  vertical-align: top;
}

caption {
  margin-bottom: 0.4em;
  font-size: 0.9em;
  font-style: italic;
}

hr {
  margin: 2em 25%;
  border: 0;
  border-top: 1px solid #999;
}

sup, sub {
  font-size: 0.7em;
  line-height: 0;
}

details, summary {
  display: block;
}

summary {
  font-weight: bold;
  margin: 0.8em 0 0.4em;
}

math[display="block"] {
  display: block;
  margin: 1em 0;
}

.cover-page {
  margin: 0;
  padding: 0;
  text-align: center;
}

.cover-page img {
  display: block;
  max-width: 100%;
  max-height: 100%;
  margin: 0 auto;
}
`;
}

function makeNavDocument(title, language, sections, hasCover) {
  const renderHeadings = (section, headings) => {
    const items = [];
    const topLevel = Math.min(...headings.map((heading) => heading.level));
    let current = null;
    for (const heading of headings) {
      if (heading.level <= topLevel || !current) {
        current = { heading, children: [] };
        items.push(current);
      } else {
        current.children.push(heading);
      }
    }
    if (!items.length) {
      return "";
    }
    const link = (heading) => `<a href="${escapeAttribute(`${section.href}#${heading.id}`)}">${escapeXml(heading.title)}</a>`;
    return `<ol>${items.map((item) => {
      const children = item.children.length
        ? `<ol>${item.children.map((child) => `<li>${link(child)}</li>`).join("")}</ol>`
        : "";
      return `<li>${link(item.heading)}${children}</li>`;
    }).join("")}</ol>`;
  };

  let navItems;
  if (sections.length === 1) {
    // Single-file book: the headings are the table of contents.
    const section = sections[0];
    navItems = `<li><a href="${escapeAttribute(section.href)}">${escapeXml(title)}</a></li>`;
    const headingList = renderHeadings(section, section.headings);
    if (headingList) {
      navItems += headingList.replace(/^<ol>|<\/ol>$/g, "");
    }
  } else {
    navItems = sections.map((section) => {
      const subHeadings = section.headings.filter((heading) => heading.level > 2 || sections.length < 6);
      const children = renderHeadings(section, subHeadings.map((heading) => ({ ...heading, level: 2 })));
      return `<li><a href="${escapeAttribute(section.href)}">${escapeXml(section.title)}</a>${children}</li>`;
    }).join("\n        ");
  }

  const landmarks = [
    hasCover ? `<li><a epub:type="cover" href="text/cover.xhtml">Cover</a></li>` : "",
    `<li><a epub:type="bodymatter" href="${escapeAttribute(sections[0].href)}">Start of content</a></li>`
  ].join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeAttribute(language)}" xml:lang="${escapeAttribute(language)}">
  <head>
    <title>${escapeXml(title)}</title>
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>Contents</h1>
      <ol>
        ${navItems}
      </ol>
    </nav>
    <nav epub:type="landmarks" id="landmarks" hidden="hidden">
      <ol>${landmarks}</ol>
    </nav>
  </body>
</html>`;
}

function makeCoverDocument(title, language, coverImage) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeAttribute(language)}" xml:lang="${escapeAttribute(language)}">
  <head>
    <title>Cover</title>
    <link rel="stylesheet" type="text/css" href="../styles/book.css"/>
  </head>
  <body class="cover-page" epub:type="cover">
    <img src="../${escapeAttribute(coverImage.relativePath)}" alt="${escapeAttribute(title)}"/>
  </body>
</html>`;
}

function makePackageDocument({ identifier, title, author, language, description, published, publisher, sourceUrl, modified, coverImage, images, sections }) {
  const optionalMeta = [
    author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : "",
    description ? `<dc:description>${escapeXml(description)}</dc:description>` : "",
    published ? `<dc:date>${escapeXml(published)}</dc:date>` : "",
    publisher ? `<dc:publisher>${escapeXml(publisher)}</dc:publisher>` : "",
    sourceUrl ? `<dc:source>${escapeXml(sourceUrl)}</dc:source>` : "",
    coverImage ? `<meta name="cover" content="${escapeAttribute(coverImage.id)}"/>` : ""
  ].filter(Boolean).map((line) => `\n    ${line}`).join("");

  const manifest = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="css" href="styles/book.css" media-type="text/css"/>`,
    ...(coverImage ? [
      `<item id="cover-page" href="text/cover.xhtml" media-type="application/xhtml+xml"/>`,
      `<item id="${escapeAttribute(coverImage.id)}" href="${escapeAttribute(coverImage.relativePath)}" media-type="${escapeAttribute(coverImage.mediaType)}" properties="cover-image"/>`
    ] : []),
    ...sections.map((section) => {
      const properties = section.properties.length ? ` properties="${section.properties.join(" ")}"` : "";
      return `<item id="${escapeAttribute(section.id)}" href="${escapeAttribute(section.href)}" media-type="application/xhtml+xml"${properties}/>`;
    }),
    ...images.map((image) => {
      return `<item id="${escapeAttribute(image.id)}" href="${escapeAttribute(image.relativePath)}" media-type="${escapeAttribute(image.mediaType)}"/>`;
    })
  ].map((line) => `\n    ${line}`).join("");

  const spine = [
    ...(coverImage ? [`<itemref idref="cover-page"/>`] : []),
    ...sections.map((section) => `<itemref idref="${escapeAttribute(section.id)}"/>`)
  ].map((line) => `\n    ${line}`).join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" unique-identifier="bookid" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(identifier)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>${escapeXml(language)}</dc:language>${optionalMeta}
    <meta property="dcterms:modified">${escapeXml(modified)}</meta>
  </metadata>
  <manifest>${manifest}
  </manifest>
  <spine>${spine}
  </spine>
</package>`;
}

function sanitizeLanguage(value) {
  return value && /^[a-z]{2,3}(-[A-Za-z0-9]+)?$/i.test(value) ? value : "en";
}

function extensionForMediaType(mediaType) {
  switch (mediaType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    default:
      return "bin";
  }
}

function safeFileName(value) {
  return (value || "page")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "page";
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeAttribute(value) {
  return escapeXml(value);
}

function extractAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`, "i"));
  return match ? match[1] : "";
}

function decodeXmlEntities(value) {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function createZip(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = dateToDosTime(now);
  const dosDate = dateToDosDate(now);

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path);
    const dataBytes = entry.data instanceof Uint8Array ? entry.data : encoder.encode(entry.data);
    const crc = crc32(dataBytes);

    // The mimetype entry must be stored; already-compressed images gain nothing.
    let method = 0;
    let stored = dataBytes;
    if (!entry.store) {
      const compressed = await deflateRaw(dataBytes);
      if (compressed.length < dataBytes.length) {
        method = 8;
        stored = compressed;
      }
    }

    const localHeader = new ArrayBuffer(30);
    const localView = new DataView(localHeader);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, method, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, stored.length, true);
    localView.setUint32(22, dataBytes.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);

    localParts.push(new Uint8Array(localHeader), nameBytes, stored);

    const centralHeader = new ArrayBuffer(46);
    const centralView = new DataView(centralHeader);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, method, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, stored.length, true);
    centralView.setUint32(24, dataBytes.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);

    centralParts.push(new Uint8Array(centralHeader), nameBytes);
    offset += 30 + nameBytes.length + stored.length;
  }

  const centralDirectory = concatUint8Arrays(centralParts);
  const endRecord = new ArrayBuffer(22);
  const endView = new DataView(endRecord);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralDirectory.length, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true);

  const output = concatUint8Arrays([
    ...localParts,
    centralDirectory,
    new Uint8Array(endRecord)
  ]);

  return new Blob([output], { type: "application/epub+zip" });
}

function concatUint8Arrays(parts) {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : new Uint8Array(part)));
  const size = arrays.reduce((sum, item) => sum + item.length, 0);
  const merged = new Uint8Array(size);
  let offset = 0;

  for (const item of arrays) {
    merged.set(item, offset);
    offset += item.length;
  }

  return merged;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dateToDosTime(date) {
  return ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
}

function dateToDosDate(date) {
  const year = Math.max(date.getFullYear(), 1980);
  return (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const base64 = bytesToBase64(bytes);
  const mimeType = blob.type || "application/octet-stream";
  return `data:${mimeType};base64,${base64}`;
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}
