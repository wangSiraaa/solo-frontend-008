// Shared, dependency-free rich-text sanitizer.
// Only these structures are allowed: paragraphs, lists, emphasis, and
// same-site links to supplemental notes. Everything else is either removed
// (dangerous containers/controls) or unwrapped so surrounding text stays
// readable but inert.
//
// Parsing is always done with DOMParser (inert: scripts never execute), and
// output is rebuilt exclusively with createElement/createTextNode. Untrusted
// strings are never assigned to innerHTML/outerHTML.

const ALLOWED = new Set(['p', 'ul', 'ol', 'li', 'em', 'strong', 'br']);
const UNWRAP = new Set([
  'div', 'section', 'article', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'font', 'u', 's', 'strike', 'pre', 'code', 'table', 'thead',
  'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'dl', 'dt', 'dd', 'figure',
  'figcaption', 'header', 'footer', 'main', 'nav', 'aside', 'address',
  'center', 'big', 'small', 'label', 'form', 'fieldset', 'legend', 'details',
  'summary', 'mark', 'abbr', 'time',
]);
// Whole subtree (including text) is discarded.
const DROP = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'template',
  'noscript', 'svg', 'math', 'canvas', 'video', 'audio', 'source', 'track',
  'meta', 'link', 'base', 'title', 'head', 'xml', 'frame', 'frameset',
  'img', 'picture',
]);
// Interactive controls are dropped; their siblings are unaffected.
const DROP_CONTROL = new Set([
  'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'output',
  'datalist', 'progress', 'meter', 'keygen', 'dialog', 'slot', 'portal',
]);

const NOTE_PATH = /^\/notes\/([a-z0-9][a-z0-9-]{0,63})$/;
const SAFE_HASH = /^#[a-z0-9][a-z0-9_-]{0,63}$/;
// Strip ASCII controls except tab/newline; also strip C1 controls.
const STRIP_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
// Reject raw control characters and backslashes in candidate URLs.
const UNSAFE_URL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\\]/;

function resolveOrigin(opts) {
  if (opts && opts.origin) return opts.origin;
  if (typeof location !== 'undefined' && location.origin) return location.origin;
  return 'http://localhost';
}

// Returns a same-site normalized note href, or null when the link must be
// rendered as inert text (external origin, dangerous scheme, credentials,
// query strings, or anything outside /notes/<slug>).
export function normalizeNoteHref(raw, opts) {
  if (raw == null) return null;
  const value = String(raw).trim();
  if (!value || value.length > 2048) return null;
  if (UNSAFE_URL_CHARS.test(value)) return null;

  let url;
  try {
    url = new URL(value, resolveOrigin(opts));
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== resolveOrigin(opts)) return null;
  if (url.username || url.password) return null;
  if (url.search) return null;

  const path = url.pathname;
  if (!NOTE_PATH.test(path)) return null;

  let hash = '';
  if (url.hash) {
    if (!SAFE_HASH.test(url.hash)) return null;
    hash = url.hash;
  }
  return path + hash;
}

export function isAllowedHref(raw, opts) {
  return normalizeNoteHref(raw, opts) !== null;
}

// Build a sanitized DocumentFragment. `opts.origin` and `opts.maxChars`
// are mainly for tests; browsers use location.origin and a 32 KiB cap.
export function sanitizeRichText(input, opts = {}) {
  const doc = new DOMParser().parseFromString(
    '<!doctype html><html><body></body></html>', 'text/html');
  const fragment = doc.createDocumentFragment();
  const context = {
    doc,
    opts,
    budget: { chars: opts.maxChars || 32768 },
  };

  const source = new DOMParser().parseFromString(
    String(input == null ? '' : input), 'text/html');
  for (const node of source.body.childNodes) {
    appendSafe(node, fragment, context);
  }
  return fragment;
}

function appendSafe(node, parent, ctx) {
  if (ctx.budget.chars <= 0) return;

  if (node.nodeType === 3) { // Text
    const data = node.data.replace(STRIP_CONTROLS, '');
    if (!data) return;
    const clipped = data.slice(0, ctx.budget.chars);
    ctx.budget.chars -= clipped.length;
    parent.appendChild(ctx.doc.createTextNode(clipped));
    return;
  }
  if (node.nodeType !== 1) return; // Ignore comments, processing instructions, etc.

  const tag = node.tagName.toLowerCase();

  if (DROP.has(tag)) return;          // discard subtree
  if (DROP_CONTROL.has(tag)) return;  // drop the control, keep siblings

  if (tag === 'a') {
    const href = normalizeNoteHref(node.getAttribute('href'), ctx.opts);
    if (href) {
      const anchor = ctx.doc.createElement('a');
      anchor.setAttribute('href', href);
      for (const child of node.childNodes) appendSafe(child, anchor, ctx);
      // An empty anchor is noise; drop it.
      if (anchor.textContent === '' && anchor.children.length === 0) return;
      parent.appendChild(anchor);
    } else {
      // External / unsafe link: keep its readable text, but no anchor.
      for (const child of node.childNodes) appendSafe(child, parent, ctx);
    }
    return;
  }

  if (ALLOWED.has(tag)) {
    if (tag === 'br') {
      parent.appendChild(ctx.doc.createElement('br'));
      return;
    }
    const el = ctx.doc.createElement(tag);
    for (const child of node.childNodes) appendSafe(child, el, ctx);
    // Drop empty formatting wrappers to avoid noise.
    if ((tag === 'p' || tag === 'li' || tag === 'em' || tag === 'strong') &&
        el.textContent === '' && el.children.length === 0) {
      return;
    }
    parent.appendChild(el);
    return;
  }

  if (UNWRAP.has(tag)) {
    for (const child of node.childNodes) appendSafe(child, parent, ctx);
    return;
  }

  // Unknown element: unwrap so adjacent ordinary text remains readable.
  for (const child of node.childNodes) appendSafe(child, parent, ctx);
}

// A compact, safe HTML serializer for comparisons/telemetry. Input must be a
// fragment produced by sanitizeRichText.
export function fragmentToHtml(fragment) {
  const host = document.createElement('div');
  host.appendChild(fragment.cloneNode(true));
  return host.innerHTML;
}
