/* global Defuddle */

// Articles shorter than this (in characters) stay in a single XHTML file and use
// heading anchors for the table of contents; longer ones are split into chapters.
const SPLIT_THRESHOLD_CHARS = 40000;

const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "caption", "dd", "details", "div", "dl", "dt",
  "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup",
  "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td",
  "tfoot", "th", "thead", "tr", "ul"
]);

// Elements whose content model only allows phrasing content.
const PHRASING_ONLY_TAGS = new Set([
  "abbr", "b", "bdi", "bdo", "cite", "code", "data", "dfn", "em", "h1", "h2", "h3", "h4", "h5",
  "h6", "i", "kbd", "label", "mark", "p", "pre", "q", "s", "samp", "small", "span", "strong",
  "sub", "summary", "sup", "time", "u", "var"
]);

// Transparent elements take the content model of their parent.
const TRANSPARENT_TAGS = new Set(["a", "del", "ins"]);

// Everything else is unwrapped (children kept) during cleanup.
const ALLOWED_TAGS = new Set([
  ...BLOCK_TAGS, ...PHRASING_ONLY_TAGS, ...TRANSPARENT_TAGS,
  "br", "col", "colgroup", "img", "math", "svg", "wbr", "ruby", "rt", "rp"
]);

const REMOVED_TAGS = [
  "audio", "button", "canvas", "dialog", "embed", "fieldset", "form", "iframe", "input", "link",
  "map", "meta", "noscript", "object", "script", "select", "source", "style", "template",
  "textarea", "track", "video"
].join(",");

const RENAMED_TAGS = {
  acronym: "abbr",
  big: "span",
  center: "div",
  strike: "s",
  tt: "code",
  listing: "pre",
  xmp: "pre",
  plaintext: "pre"
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "extract-page") {
    return;
  }

  extractPagePayload()
    .then((payload) => sendResponse({ ok: true, payload }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "Page extraction failed."
      });
    });

  return true;
});

async function extractPagePayload() {
  const extracted = extractWithDefuddle();
  const metadata = collectMetadata(extracted);
  const articleRoot = createArticleRoot(extracted.content, metadata);
  const sections = buildSections(articleRoot, metadata);

  return {
    title: metadata.title,
    author: metadata.author,
    description: metadata.description,
    language: metadata.language,
    published: metadata.published,
    siteName: metadata.siteName,
    coverImageUrl: metadata.coverImageUrl,
    sourceUrl: window.location.href,
    sections
  };
}

function extractWithDefuddle() {
  if (typeof Defuddle !== "function") {
    throw new Error("Extractor library failed to load.");
  }

  const parser = new DOMParser();
  const snapshot = parser.parseFromString(document.documentElement.outerHTML, "text/html");
  Object.defineProperty(snapshot, "URL", {
    value: window.location.href,
    configurable: true
  });

  prepareSnapshot(snapshot);

  const defuddle = new Defuddle(snapshot, {
    url: window.location.href,
    useAsync: false
  });

  return defuddle.parse();
}

// Fix up the page copy before Defuddle sees it.
function prepareSnapshot(snapshot) {
  // Wikipedia hides its MathML (display:none) behind an image fallback, so Defuddle
  // would only keep the raw LaTeX. Replace the wrapper with the real MathML.
  for (const wrapper of snapshot.querySelectorAll(".mwe-math-element")) {
    const math = wrapper.querySelector("math");
    if (!math) {
      continue;
    }

    if (wrapper.querySelector(".mwe-math-mathml-display")) {
      math.setAttribute("display", "block");
    }
    wrapper.replaceWith(math);
  }

  // Resolve lazy-loaded images, using what the live page actually loaded where possible.
  const liveSources = new Map();
  for (const image of document.images) {
    const key = imageKey(image);
    if (key && image.currentSrc && !isPlaceholderSource(image.currentSrc)) {
      liveSources.set(key, image.currentSrc);
    }
  }

  for (const image of snapshot.querySelectorAll("img")) {
    const best = liveSources.get(imageKey(image)) || pickImageSource(image);
    if (best) {
      image.setAttribute("src", best);
    }
    image.removeAttribute("srcset");
    image.removeAttribute("data-srcset");
    image.removeAttribute("loading");
  }
}

function imageKey(image) {
  return [
    image.getAttribute("src"),
    image.getAttribute("srcset"),
    image.getAttribute("data-src"),
    image.getAttribute("data-srcset"),
    image.getAttribute("alt")
  ].join("\n");
}

function pickImageSource(image) {
  const src = image.getAttribute("src") || "";
  const lazy = ["data-src", "data-lazy-src", "data-original", "data-url", "data-hi-res-src"]
    .map((name) => image.getAttribute(name))
    .find((value) => value && !isPlaceholderSource(value));
  const srcsets = [
    image.getAttribute("data-srcset"),
    image.getAttribute("srcset"),
    ...Array.from(image.closest("picture")?.querySelectorAll("source") || [], (source) => {
      return source.getAttribute("srcset") || source.getAttribute("data-srcset");
    })
  ].filter(Boolean);

  if (src && !isPlaceholderSource(src)) {
    return src;
  }

  if (lazy) {
    return lazy;
  }

  for (const srcset of srcsets) {
    const candidate = pickFromSrcset(srcset);
    if (candidate) {
      return candidate;
    }
  }

  return src;
}

function isPlaceholderSource(value) {
  const src = String(value || "").trim();
  if (!src) {
    return true;
  }

  if (src.startsWith("data:")) {
    return src.length < 400;
  }

  return /(^|[/_.-])(blank|placeholder|spacer|pixel|transparent|lazy|loading)([/_.-]|$)/i.test(src);
}

function pickFromSrcset(srcset) {
  const candidates = srcset
    .split(/,\s+(?=\S)/)
    .map((part) => {
      const [url, descriptor = "1x"] = part.trim().split(/\s+/);
      const value = parseFloat(descriptor) || 1;
      return { url, width: descriptor.endsWith("w") ? value : value * 1000 };
    })
    .filter((candidate) => candidate.url && !isPlaceholderSource(candidate.url))
    .sort((a, b) => a.width - b.width);

  if (!candidates.length) {
    return "";
  }

  // Largest image that is still a sensible size for an e-reader.
  const fitting = candidates.filter((candidate) => candidate.width <= 1600);
  return (fitting.length ? fitting[fitting.length - 1] : candidates[0]).url;
}

function collectMetadata(extracted) {
  const siteName = collapseWhitespace(
    extracted?.site ||
    readMeta('meta[property="og:site_name"]') ||
    window.location.hostname.replace(/^www\./, "")
  );

  const rawTitle = collapseWhitespace(
    extracted?.title ||
    readMeta('meta[property="og:title"]') ||
    readMeta('meta[name="twitter:title"]') ||
    document.title ||
    "Untitled page"
  );

  const author = collapseWhitespace(
    extracted?.author ||
    readMeta('meta[name="author"]') ||
    readMeta('meta[property="article:author"]') ||
    document.querySelector('[rel="author"]')?.textContent ||
    ""
  );

  const description = collapseWhitespace(
    extracted?.description ||
    readMeta('meta[name="description"]') ||
    readMeta('meta[property="og:description"]') ||
    ""
  );

  const language = sanitizeLanguage(
    extracted?.language ||
    document.documentElement.lang ||
    "en"
  );

  return {
    title: stripSiteSuffix(rawTitle, siteName) || "Untitled page",
    author: /^https?:/i.test(author) ? "" : author,
    description,
    coverImageUrl: findCoverImageUrl(extracted),
    language,
    published: normalizeDate(
      extracted?.published ||
      readMeta('meta[property="article:published_time"]') ||
      document.querySelector("time[datetime]")?.getAttribute("datetime") ||
      ""
    ),
    siteName
  };
}

// "EPUB - Wikipedia" -> "EPUB", "A Complete Guide to useEffect — overreacted" -> "A Complete Guide to useEffect"
function stripSiteSuffix(title, siteName) {
  const host = window.location.hostname.replace(/^www\./, "").toLowerCase();
  const site = siteName.toLowerCase();
  const match = title.match(/^(.{2,}?)\s+[-–—|·:»]\s+([^-–—|·:»]{2,60})$/);
  if (!match) {
    return title;
  }

  const suffix = match[2].trim().toLowerCase();
  const compactSuffix = suffix.replace(/[^a-z0-9]/g, "");
  const prefix = normalizeForCompare(match[1]);
  const pageHeadline = [
    readMeta('meta[property="og:title"]'),
    ...Array.from(document.querySelectorAll("h1, h2"), (heading) => heading.textContent || "").slice(0, 20)
  ].map(normalizeForCompare);
  const looksLikeSite =
    pageHeadline.includes(prefix) ||
    suffix === site ||
    site.includes(suffix) ||
    suffix.includes(site) ||
    (compactSuffix.length >= 3 && host.replace(/[^a-z0-9]/g, "").includes(compactSuffix));

  return looksLikeSite ? match[1].trim() : title;
}

function normalizeDate(value) {
  const text = String(value || "").trim();
  if (!text) {
    return "";
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime()) || parsed.getFullYear() < 1990) {
    return "";
  }

  return parsed.toISOString().slice(0, 10);
}

function readMeta(selector) {
  const element = document.querySelector(selector);
  return element?.getAttribute("content")?.trim() || "";
}

function findCoverImageUrl(extracted) {
  const candidates = [
    extracted?.image || "",
    readMeta('meta[property="og:image"]'),
    readMeta('meta[name="twitter:image"]'),
    readMeta('meta[name="twitter:image:src"]')
  ];

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }

    try {
      const absolute = new URL(candidate, window.location.href).href;
      if (/^https?:/i.test(absolute)) {
        return absolute;
      }
    } catch {
      continue;
    }
  }

  return "";
}

function createArticleRoot(contentHtml, metadata) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(contentHtml || "", "text/html");
  const root = doc.body;

  for (const element of root.querySelectorAll(REMOVED_TAGS)) {
    element.remove();
  }

  normalizeElements(root);
  resolveUrls(root, window.location.href);
  removeUiElements(root);
  fixNesting(root);
  fixLists(root);
  paragraphize(root);
  removeEmptyElements(root);
  sanitizeText(root);
  removeLeadingTitle(root, metadata.title);
  dedupeIds(root);

  return root;
}

function normalizeElements(root) {
  const doc = root.ownerDocument;

  for (const picture of root.querySelectorAll("picture")) {
    const image = picture.querySelector("img");
    if (image) {
      picture.replaceWith(image);
    } else {
      picture.remove();
    }
  }

  for (const element of Array.from(root.querySelectorAll("*")).reverse()) {
    const tagName = element.tagName.toLowerCase();

    if (element.namespaceURI === "http://www.w3.org/1998/Math/MathML") {
      if (tagName === "math") {
        normalizeMath(element);
      }
      continue;
    }

    if (element.namespaceURI === "http://www.w3.org/2000/svg") {
      if (tagName === "svg") {
        normalizeSvg(element);
      }
      continue;
    }

    if (RENAMED_TAGS[tagName]) {
      renameElement(element, RENAMED_TAGS[tagName]);
      continue;
    }

    if (!ALLOWED_TAGS.has(tagName)) {
      unwrap(element);
      continue;
    }

    cleanAttributes(element);
  }

  // Standalone images read better as their own block.
  for (const image of root.querySelectorAll("img")) {
    if (!image.getAttribute("alt")) {
      image.setAttribute("alt", "");
    }
  }

  return doc;
}

function normalizeMath(math) {
  for (const attr of Array.from(math.attributes)) {
    if (!["display", "xmlns", "alttext"].includes(attr.name)) {
      math.removeAttribute(attr.name);
    }
  }

  // Defuddle falls back to raw LaTeX text inside <math>, which is invalid MathML.
  // Wrap it so readers at least show the formula source.
  const hasElementChildren = math.children.length > 0;
  if (!hasElementChildren) {
    const latex = collapseWhitespace(math.textContent || "")
      .replace(/^\{\\displaystyle\s*(.*)\}$/, "$1");
    const doc = math.ownerDocument;
    const replacement = doc.createElement("code");
    replacement.textContent = latex;
    math.replaceWith(replacement);
    return;
  }

  for (const annotation of math.querySelectorAll("annotation, annotation-xml")) {
    annotation.remove();
  }
}

function normalizeSvg(svg) {
  // Icons and decorative SVGs add nothing in a book.
  const text = collapseWhitespace(svg.textContent || "");
  const width = parseFloat(svg.getAttribute("width") || "0");
  if ((!text && width && width < 48) || svg.querySelector("foreignObject, script")) {
    svg.remove();
    return;
  }

  for (const element of [svg, ...svg.querySelectorAll("*")]) {
    for (const attr of Array.from(element.attributes)) {
      if (/^on/i.test(attr.name) || /^data-/i.test(attr.name) || attr.name === "class" || attr.name === "style") {
        element.removeAttribute(attr.name);
      }
    }
  }
}

function cleanAttributes(element) {
  const tagName = element.tagName.toLowerCase();
  const allowedAttrs = new Set(["title", "lang", "id", "dir"]);

  if (tagName === "a") {
    allowedAttrs.add("href");
  }

  if (tagName === "img") {
    allowedAttrs.add("src");
    allowedAttrs.add("alt");
  }

  if (["td", "th"].includes(tagName)) {
    allowedAttrs.add("colspan");
    allowedAttrs.add("rowspan");
    allowedAttrs.add("scope");
  }

  if (["ol"].includes(tagName)) {
    allowedAttrs.add("start");
    allowedAttrs.add("reversed");
  }

  if (tagName === "time") {
    allowedAttrs.add("datetime");
  }

  for (const attr of Array.from(element.attributes)) {
    if (!allowedAttrs.has(attr.name.toLowerCase())) {
      element.removeAttribute(attr.name);
    }
  }

  const id = element.getAttribute("id");
  if (id !== null && !/^[A-Za-z_][\w.:-]*$/.test(id)) {
    element.setAttribute("id", `id-${id.replace(/[^\w.:-]+/g, "-")}`);
  }
}

function resolveUrls(root, baseUrl) {
  const pageUrl = new URL(baseUrl);
  pageUrl.hash = "";

  for (const link of root.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href").trim();

    try {
      const resolved = new URL(href, baseUrl);
      const withoutHash = new URL(resolved.href);
      withoutHash.hash = "";

      if (!/^(https?|mailto):$/i.test(resolved.protocol)) {
        link.removeAttribute("href");
      } else if (withoutHash.href === pageUrl.href && resolved.hash) {
        // Same-page link: kept as a fragment and remapped to a book file later.
        link.setAttribute("href", resolved.hash);
      } else {
        link.setAttribute("href", resolved.href);
      }
    } catch {
      link.removeAttribute("href");
    }
  }

  for (const image of root.querySelectorAll("img")) {
    const src = image.getAttribute("src");
    if (!src) {
      image.remove();
      continue;
    }

    try {
      image.setAttribute("src", new URL(src, baseUrl).href);
    } catch {
      image.remove();
    }
  }
}

// Defuddle already removes most page chrome; this catches leftovers like share bars
// and "related articles" blocks. Only small elements are removed so a mislabelled
// wrapper can never take the article with it.
function removeUiElements(root) {
  const totalText = collapseWhitespace(root.textContent || "").length;

  for (const element of root.querySelectorAll("nav, aside, footer, header, [role]")) {
    if (!root.contains(element)) {
      continue;
    }

    const role = element.getAttribute("role") || "";
    const tagName = element.tagName.toLowerCase();
    const isChrome = ["nav", "aside", "footer"].includes(tagName) ||
      /^(navigation|banner|contentinfo|search|toolbar|menu|menubar|complementary)$/i.test(role);
    const text = collapseWhitespace(element.textContent || "").length;

    if (isChrome && text < Math.max(400, totalText * 0.1)) {
      element.remove();
    } else if (tagName === "header" || tagName === "footer" || tagName === "aside" || tagName === "nav") {
      unwrap(element);
    }
  }

  for (const element of root.querySelectorAll("[role]")) {
    element.removeAttribute("role");
  }
}

// Repair block elements nested inside phrasing-only elements (e.g. <p> inside <summary>
// or <p> inside <a> inside <p>), which is invalid XHTML and breaks some readers.
function fixNesting(root) {
  for (let pass = 0; pass < 10; pass += 1) {
    let changed = false;

    for (const element of root.querySelectorAll("*")) {
      if (!root.contains(element) || !BLOCK_TAGS.has(element.tagName.toLowerCase())) {
        continue;
      }

      const container = nearestContentModelAncestor(element, root);
      if (!container) {
        continue;
      }

      const containerTag = container.tagName.toLowerCase();
      if (!PHRASING_ONLY_TAGS.has(containerTag)) {
        continue;
      }

      if (/^(h[1-6]|summary|pre)$/.test(containerTag)) {
        unwrap(element, true);
      } else {
        renameElement(container, "div");
      }
      changed = true;
    }

    if (!changed) {
      break;
    }
  }
}

function nearestContentModelAncestor(element, root) {
  let current = element.parentElement;
  while (current && current !== root) {
    if (!TRANSPARENT_TAGS.has(current.tagName.toLowerCase())) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function fixLists(root) {
  for (const list of root.querySelectorAll("ul, ol")) {
    let previousItem = null;

    for (const child of Array.from(list.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE && child.tagName.toLowerCase() === "li") {
        previousItem = child;
        continue;
      }

      if (child.nodeType === Node.TEXT_NODE && !collapseWhitespace(child.textContent || "")) {
        continue;
      }

      if (!previousItem) {
        previousItem = list.ownerDocument.createElement("li");
        list.insertBefore(previousItem, child);
      }
      previousItem.appendChild(child);
    }
  }
}

// Wrap loose text in paragraphs, and turn <br><br>-separated text into real paragraphs
// (common on older hand-written sites like paulgraham.com).
function paragraphize(root) {
  const containers = [root, ...root.querySelectorAll("div, section, article, main, blockquote, details")];

  for (const container of containers) {
    const children = Array.from(container.childNodes);
    const hasBlockChild = children.some(isBlockElement);
    const hasDoubleBreak = hasConsecutiveBreaks(children);

    if (container !== root && !hasBlockChild && !hasDoubleBreak) {
      continue;
    }

    let run = [];
    const flush = () => {
      trimBreaks(run);
      if (run.length && run.some(hasMeaningfulContent)) {
        const paragraph = container.ownerDocument.createElement("p");
        run[0].parentNode.insertBefore(paragraph, run[0]);
        for (const node of run) {
          paragraph.appendChild(node);
        }
      }
      run = [];
    };

    for (let index = 0; index < children.length; index += 1) {
      const node = children[index];

      if (isBlockElement(node)) {
        flush();
        continue;
      }

      if (isBreak(node)) {
        const next = nextNonWhitespace(children, index);
        if (next && isBreak(next.node)) {
          flush();
          node.remove();
          next.node.remove();
          index = next.index;
          continue;
        }
      }

      run.push(node);
    }
    flush();
  }
}

function hasConsecutiveBreaks(nodes) {
  return nodes.some((node, index) => isBreak(node) && isBreak(nextNonWhitespace(nodes, index)?.node));
}

function nextNonWhitespace(nodes, index) {
  for (let next = index + 1; next < nodes.length; next += 1) {
    const node = nodes[next];
    if (node.nodeType === Node.TEXT_NODE && !collapseWhitespace(node.textContent || "")) {
      continue;
    }
    return { node, index: next };
  }
  return null;
}

function trimBreaks(run) {
  while (run.length && (isBreak(run[0]) || isBlankText(run[0]))) {
    const node = run.shift();
    if (isBreak(node)) {
      node.remove();
    }
  }
  while (run.length && (isBreak(run[run.length - 1]) || isBlankText(run[run.length - 1]))) {
    const node = run.pop();
    if (isBreak(node)) {
      node.remove();
    }
  }
}

function isBreak(node) {
  return node?.nodeType === Node.ELEMENT_NODE && node.tagName.toLowerCase() === "br";
}

function isBlankText(node) {
  return node.nodeType === Node.TEXT_NODE && !collapseWhitespace(node.textContent || "");
}

function isBlockElement(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return false;
  }

  const tagName = node.tagName.toLowerCase();
  if (tagName === "math") {
    return node.getAttribute("display") === "block";
  }

  return BLOCK_TAGS.has(tagName) || (tagName === "svg" && node.parentElement?.children.length === 1);
}

function hasMeaningfulContent(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    return collapseWhitespace(node.textContent || "").length > 0;
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return false;
  }

  return collapseWhitespace(node.textContent || "").length > 0 ||
    Boolean(node.matches("img, svg, math") || node.querySelector("img, svg, math"));
}

function removeEmptyElements(root) {
  for (const element of Array.from(root.querySelectorAll("p, div, span, h1, h2, h3, h4, h5, h6, li, blockquote, figure, figcaption, a, strong, em, b, i")).reverse()) {
    if (element.id && root.querySelector(`a[href="#${CSS.escape(element.id)}"]`)) {
      continue;
    }

    if (!hasMeaningfulContent(element)) {
      element.remove();
    }
  }

  for (const list of root.querySelectorAll("ul, ol")) {
    if (!list.querySelector("li")) {
      list.remove();
    }
  }

  // Trailing/leading rules add nothing.
  while (root.firstElementChild?.tagName.toLowerCase() === "hr") {
    root.firstElementChild.remove();
  }
  while (root.lastElementChild?.tagName.toLowerCase() === "hr") {
    root.lastElementChild.remove();
  }
}

// Characters that are illegal in XML would make the whole chapter unreadable.
function sanitizeText(root) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const value = node.nodeValue;
    const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
    if (cleaned !== value) {
      node.nodeValue = cleaned;
    }
    node = walker.nextNode();
  }
}

// The book adds its own title block, so drop a duplicate title heading at the top.
function removeLeadingTitle(root, title) {
  const firstHeading = root.querySelector("h1, h2");
  if (!firstHeading) {
    return;
  }

  const precedingText = textBefore(root, firstHeading);
  if (precedingText.length > 200) {
    return;
  }

  if (normalizeForCompare(firstHeading.textContent) === normalizeForCompare(title)) {
    firstHeading.remove();
  }

  // Any remaining <h1> in the body would compete with the book title.
  for (const heading of root.querySelectorAll("h1")) {
    renameElement(heading, "h2");
  }
}

function textBefore(root, target) {
  const range = root.ownerDocument.createRange();
  range.setStart(root, 0);
  range.setEndBefore(target);
  return collapseWhitespace(range.toString());
}

function dedupeIds(root) {
  const seen = new Set();
  for (const element of root.querySelectorAll("[id]")) {
    const id = element.getAttribute("id");
    if (seen.has(id)) {
      element.removeAttribute("id");
    } else {
      seen.add(id);
    }
  }
}

function buildSections(contentRoot, metadata) {
  const container = normalizeSectionContainer(contentRoot);
  const headings = assignHeadingIds(container);
  const nodes = getSectionNodes(container);
  const splitLevel = determineSplitLevel(container);
  const totalChars = collapseWhitespace(container.textContent || "").length;

  let groups;
  if (!splitLevel || totalChars < SPLIT_THRESHOLD_CHARS) {
    groups = [{ title: metadata.title, nodes }];
  } else {
    groups = splitIntoGroups(nodes, splitLevel, metadata.title);
  }

  const files = groups.map((group, index) => ({
    ...group,
    fileName: `section-${String(index + 1).padStart(3, "0")}.xhtml`
  }));

  rewriteInternalLinks(files);

  return files.map((file, index) => {
    const fileHeadings = headings
      .filter((heading) => file.nodes.some((node) => node === heading.element || node.contains?.(heading.element)))
      .filter((heading) => !(index > 0 && file.nodes[0] === heading.element))
      .map(({ id, title, level }) => ({ id, title, level }));

    return {
      title: file.title,
      headings: fileHeadings,
      contentXhtml: serializeSection({
        nodes: file.nodes,
        metadata,
        title: file.title,
        includeTitleBlock: index === 0
      })
    };
  });
}

// Walk down through lone wrapper elements, and flatten <section> wrappers so the
// chapter headings end up as direct children.
function normalizeSectionContainer(root) {
  let current = root;

  for (let depth = 0; depth < 6; depth += 1) {
    const elementChildren = Array.from(current.children);
    const looseText = Array.from(current.childNodes).some((node) => {
      return node.nodeType === Node.TEXT_NODE && collapseWhitespace(node.textContent || "");
    });

    if (elementChildren.length !== 1 || looseText || !/^(article|div|main|section)$/i.test(elementChildren[0].tagName)) {
      break;
    }

    current = elementChildren[0];
  }

  for (let pass = 0; pass < 3; pass += 1) {
    const wrappers = Array.from(current.children).filter((child) => {
      return /^(section|article|main|div)$/i.test(child.tagName) &&
        Array.from(child.children).some((grandchild) => /^H[2-4]$/.test(grandchild.tagName));
    });

    if (!wrappers.length) {
      break;
    }

    for (const wrapper of wrappers) {
      unwrap(wrapper);
    }
  }

  return current;
}

function assignHeadingIds(container) {
  const used = new Set(Array.from(container.ownerDocument.querySelectorAll("[id]"), (element) => element.id));
  const headings = [];

  for (const element of container.querySelectorAll("h2, h3")) {
    if (element.closest("blockquote, table, li, details")) {
      continue;
    }

    const title = collapseWhitespace(element.textContent || "");
    if (!title) {
      continue;
    }

    if (!element.id) {
      const base = `h-${makeSlug(title) || "section"}`;
      let id = base;
      for (let suffix = 2; used.has(id); suffix += 1) {
        id = `${base}-${suffix}`;
      }
      element.id = id;
      used.add(id);
    }

    headings.push({ element, id: element.id, title, level: getHeadingLevel(element) });
  }

  return headings;
}

function splitIntoGroups(nodes, splitLevel, bookTitle) {
  const groups = [];
  let current = { title: bookTitle, nodes: [] };

  for (const node of nodes) {
    if (isHeadingNode(node, splitLevel) && hasSubstantiveContent(current.nodes)) {
      groups.push(current);
      current = { title: collapseWhitespace(node.textContent || "") || bookTitle, nodes: [] };
    }
    current.nodes.push(node);
  }

  if (current.nodes.length) {
    if (!groups.length || hasSubstantiveContent(current.nodes)) {
      groups.push(current);
    } else {
      groups[groups.length - 1].nodes.push(...current.nodes);
    }
  }

  return groups;
}

// Same-page links (footnotes, "jump to section") point at "#id"; once the content is
// split across files they must name the file too.
function rewriteInternalLinks(files) {
  const fileForId = new Map();
  for (const file of files) {
    for (const node of file.nodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      for (const element of [node, ...node.querySelectorAll("[id]")]) {
        if (element.id) {
          fileForId.set(element.id, file.fileName);
        }
      }
    }
  }

  for (const file of files) {
    for (const node of file.nodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      for (const link of [node, ...node.querySelectorAll("a[href^='#']")]) {
        if (link.tagName?.toLowerCase() !== "a" || !link.getAttribute("href")?.startsWith("#")) {
          continue;
        }

        const id = decodeURIComponent(link.getAttribute("href").slice(1));
        const target = fileForId.get(id);
        if (!target) {
          link.removeAttribute("href");
        } else if (target !== file.fileName) {
          link.setAttribute("href", `${target}#${encodeURIComponent(id)}`);
        }
      }
    }
  }
}

function getSectionNodes(root) {
  return Array.from(root.childNodes).filter((node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      return collapseWhitespace(node.textContent || "").length > 0;
    }

    return node.nodeType === Node.ELEMENT_NODE;
  });
}

function determineSplitLevel(root) {
  const directHeadings = Array.from(root.children).filter((child) => /^H[2-4]$/.test(child.tagName));

  for (const level of [2, 3, 4]) {
    const count = directHeadings.filter((heading) => getHeadingLevel(heading) === level).length;
    if (count >= 2) {
      return level;
    }
  }

  return 0;
}

function isHeadingNode(node, level) {
  return node.nodeType === Node.ELEMENT_NODE && getHeadingLevel(node) === level;
}

function getHeadingLevel(element) {
  const match = element.tagName.match(/^H([1-6])$/i);
  return match ? Number(match[1]) : 0;
}

function hasSubstantiveContent(nodes) {
  const text = collapseWhitespace(nodes.map((node) => node.textContent || "").join(" "));
  if (text.length >= 1500) {
    return true;
  }

  return text.length >= 200 && nodes.some((node) => {
    return node.nodeType === Node.ELEMENT_NODE &&
      Boolean(node.matches("img, table, pre, figure") || node.querySelector("img, table, pre, figure"));
  });
}

function serializeSection({ nodes, metadata, title, includeTitleBlock }) {
  const xhtmlDoc = document.implementation.createDocument("http://www.w3.org/1999/xhtml", "html", null);
  const html = xhtmlDoc.documentElement;
  html.setAttribute("xml:lang", metadata.language);
  html.setAttribute("lang", metadata.language);

  const head = xhtmlDoc.createElement("head");
  const titleElement = xhtmlDoc.createElement("title");
  titleElement.textContent = title || metadata.title;
  head.appendChild(titleElement);

  const link = xhtmlDoc.createElement("link");
  link.setAttribute("rel", "stylesheet");
  link.setAttribute("type", "text/css");
  link.setAttribute("href", "../styles/book.css");
  head.appendChild(link);

  const body = xhtmlDoc.createElement("body");
  const article = xhtmlDoc.createElement("section");
  article.setAttribute("class", "chapter");

  if (includeTitleBlock) {
    article.appendChild(makeTitleBlock(xhtmlDoc, metadata));
  }

  for (const node of nodes) {
    article.appendChild(xhtmlDoc.importNode(node, true));
  }

  body.appendChild(article);
  html.appendChild(head);
  html.appendChild(body);

  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n${new XMLSerializer().serializeToString(xhtmlDoc)}`;
}

function makeTitleBlock(xhtmlDoc, metadata) {
  const header = xhtmlDoc.createElement("header");
  header.setAttribute("class", "title-block");

  const heading = xhtmlDoc.createElement("h1");
  heading.textContent = metadata.title;
  header.appendChild(heading);

  const details = [metadata.author, formatDate(metadata.published, metadata.language)].filter(Boolean);
  if (details.length) {
    const byline = xhtmlDoc.createElement("p");
    byline.setAttribute("class", "byline");
    byline.textContent = details.join(" · ");
    header.appendChild(byline);
  }

  const source = xhtmlDoc.createElement("p");
  source.setAttribute("class", "source");
  const sourceLink = xhtmlDoc.createElement("a");
  sourceLink.setAttribute("href", window.location.href);
  sourceLink.textContent = metadata.siteName || window.location.hostname;
  source.appendChild(sourceLink);
  header.appendChild(source);

  return header;
}

function formatDate(isoDate, language) {
  if (!isoDate) {
    return "";
  }

  try {
    return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString(language, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC"
    });
  } catch {
    return isoDate;
  }
}

function renameElement(element, tagName) {
  const replacement = element.ownerDocument.createElement(tagName);
  for (const attr of Array.from(element.attributes)) {
    replacement.setAttribute(attr.name, attr.value);
  }
  while (element.firstChild) {
    replacement.appendChild(element.firstChild);
  }
  element.replaceWith(replacement);
  return replacement;
}

function unwrap(element, addSpace = false) {
  const parent = element.parentNode;
  if (!parent) {
    return;
  }
  if (addSpace) {
    parent.insertBefore(element.ownerDocument.createTextNode(" "), element);
  }
  while (element.firstChild) {
    parent.insertBefore(element.firstChild, element);
  }
  element.remove();
}

function normalizeForCompare(text) {
  return collapseWhitespace(String(text || "")).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function makeSlug(value) {
  return collapseWhitespace(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}

function sanitizeLanguage(value) {
  const normalized = String(value || "").trim();
  return /^[a-z]{2,3}(-[A-Za-z0-9]+)?$/i.test(normalized) ? normalized : "en";
}

function collapseWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}
