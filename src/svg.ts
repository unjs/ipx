import type { CustomPlugin, XastChild, XastParent } from "svgo";

/**
 * Elements that can execute script or embed non-SVG documents.
 *
 * Matched against the local name so namespaced variants (`<svg:script>`) are
 * covered as well.
 */
const UNSAFE_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "embed",
  "object",
  "handler", // SVG Tiny 1.2 event handler
  "listener", // SVG Tiny 1.2 event listener
  "base",
  "link",
  "meta",
]);

/**
 * SMIL elements that can rewrite attributes of their target *after* load,
 * which can be used to re-introduce event handlers or `javascript:` URIs.
 */
const ANIMATION_ELEMENTS = new Set([
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
]);

/** SMIL attributes holding the value(s) assigned to the animated attribute. */
const ANIMATION_VALUE_ATTRS = ["from", "to", "by", "values"];

/** Attributes (local names) that are resolved as URIs. */
const URI_ATTRS = new Set(["href", "src"]);

/** URI schemes that cannot execute script. */
const SAFE_URI_SCHEMES = new Set(["http", "https", "mailto", "tel", "ftp"]);

/**
 * Non-SVG image data URIs. `image/svg+xml` is excluded since it embeds another
 * (unsanitized) document.
 */
const SAFE_DATA_URI_RE = /^data:image\/(?!svg\+xml)[\w.+-]+[,;]/;

const URI_SCHEME_RE = /^([a-z][\d+.a-z-]*):/;

/** Whitespace and control characters browsers ignore when resolving a URI. */
// eslint-disable-next-line no-control-regex
const URI_IGNORED_CHARS_RE = /[\u0000-\u0020]/g;

function localName(name: string): string {
  const colonIndex = name.indexOf(":");
  return (colonIndex === -1 ? name : name.slice(colonIndex + 1)).toLowerCase();
}

function isUnsafeURI(value: string): boolean {
  const uri = value.replace(URI_IGNORED_CHARS_RE, "").toLowerCase();
  const scheme = URI_SCHEME_RE.exec(uri)?.[1];
  if (!scheme) {
    return false; // Relative URIs and fragment references
  }
  if (scheme === "data") {
    return !SAFE_DATA_URI_RE.test(uri);
  }
  return !SAFE_URI_SCHEMES.has(scheme);
}

function isUnsafeAnimation(attributes: Record<string, string>): boolean {
  // Attributes are looked up by local name since an HTML parser lowercases
  // them, turning `ATTRIBUTENAME` into a live `attributeName` when inlined
  const attrs: Record<string, string> = {};
  for (const [name, value] of Object.entries(attributes)) {
    attrs[localName(name)] = value;
  }

  // <set attributeName="onload" to="alert(1)" />
  // The value is trimmed, as optimizers do the same before it reaches a browser
  if (localName(attrs.attributename?.trim() || "").startsWith("on")) {
    return true;
  }
  // <animate attributeName="href" values="javascript:alert(1)" />
  return ANIMATION_VALUE_ATTRS.some((attr) =>
    // `values` is a `;` separated list
    (attrs[attr] || "").split(";").some((value) => isUnsafeURI(value)),
  );
}

function detach(node: XastChild, parent: XastParent): void {
  parent.children = parent.children.filter((child) => child !== node);
}

/**
 * An SVGO plugin that strips the parts of an SVG document that can execute
 * script when the image is served or inlined.
 *
 * It is always applied, regardless of the `svg.optimize` option. SVGO's
 * built-in `removeScripts` plugin runs alongside it as a second layer, but
 * only handles `<script>`, the known `on*` attributes and `javascript:`
 * links on `<a>`.
 *
 * External references (`<image href>`, `<use href>`, `@import` in `<style>`,
 * fonts, ...) are intentionally kept. See the security section of the readme.
 */
export const sanitizeSVGPlugin: CustomPlugin = {
  name: "ipx-sanitize",
  fn: () => ({
    // Drop the doctype. Entities of the internal subset are already expanded
    // while parsing and re-emitting the declarations would allow expansion
    // again downstream.
    doctype: {
      enter: (node, parentNode) => detach(node, parentNode),
    },
    // Drop processing instructions. `<?xml-stylesheet href="..."?>` can load an
    // external (XSLT) stylesheet, and instructions are serialized unescaped, so
    // `<?foo ><script>...</script>?>` turns into markup in an HTML parser.
    instruction: {
      enter: (node, parentNode) => detach(node, parentNode),
    },
    element: {
      enter: (node, parentNode) => {
        const name = localName(node.name);

        // Unsafe elements are removed along with their subtree
        if (UNSAFE_ELEMENTS.has(name)) {
          detach(node, parentNode);
          return;
        }

        // SMIL animations that (re)assign event handlers or unsafe URIs
        if (
          ANIMATION_ELEMENTS.has(name) &&
          isUnsafeAnimation(node.attributes)
        ) {
          detach(node, parentNode);
          return;
        }

        for (const [attr, value] of Object.entries(node.attributes)) {
          const attrName = localName(attr);
          if (
            attrName.startsWith("on") ||
            (URI_ATTRS.has(attrName) && isUnsafeURI(value))
          ) {
            delete node.attributes[attr];
          }
        }
      },
    },
  }),
};

const TAG_START = 0x3c; // <
const TAG_END = 0x3e; // >
const BANG = 0x21; // !
const DASH = 0x2d; // -
const QUESTION = 0x3f; // ?
const SLASH = 0x2f; // /
const DOUBLE_QUOTE = 0x22; // "
const SINGLE_QUOTE = 0x27; // '
const LBRACKET = 0x5b; // [
const RBRACKET = 0x5d; // ]
const DOCTYPE_BYTES = [0x44, 0x4f, 0x43, 0x54, 0x59, 0x50, 0x45]; // DOCTYPE

function isXmlSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function isCommentStart(input: Uint8Array, offset: number): boolean {
  return (
    offset + 3 < input.length &&
    input[offset] === TAG_START &&
    input[offset + 1] === BANG &&
    input[offset + 2] === DASH &&
    input[offset + 3] === DASH
  );
}

function skipComment(input: Uint8Array, offset: number): number {
  for (let end = offset + 4; end + 2 < input.length; end++) {
    if (
      input[end] === DASH &&
      input[end + 1] === DASH &&
      input[end + 2] === TAG_END
    ) {
      return end + 3;
    }
  }
  return -1;
}

function skipProcessingInstruction(input: Uint8Array, offset: number): number {
  for (let end = offset + 2; end + 1 < input.length; end++) {
    if (input[end] === QUESTION && input[end + 1] === TAG_END) {
      return end + 2;
    }
  }
  return -1;
}

function isDoctypeStart(input: Uint8Array, offset: number): boolean {
  if (
    offset + 2 + DOCTYPE_BYTES.length >= input.length ||
    input[offset + 1] !== BANG
  ) {
    return false;
  }
  for (const [index, expected] of DOCTYPE_BYTES.entries()) {
    // Clearing ASCII lowercase bit normalizes case for letters in DOCTYPE.
    if ((input[offset + 2 + index]! & 0xdf) !== expected) {
      return false;
    }
  }
  return isXmlSpace(input[offset + 2 + DOCTYPE_BYTES.length]!);
}

function skipDoctype(input: Uint8Array, offset: number): number {
  let pos = offset + 2 + DOCTYPE_BYTES.length + 1;
  let inSubset = false;
  while (pos < input.length) {
    const byte = input[pos]!;
    if (byte === DOUBLE_QUOTE || byte === SINGLE_QUOTE) {
      const end = input.indexOf(byte, pos + 1);
      if (end === -1) return -1;
      pos = end + 1;
      continue;
    }
    if (isCommentStart(input, pos)) {
      pos = skipComment(input, pos);
      if (pos === -1) return -1;
      continue;
    }
    if (
      byte === TAG_START &&
      pos + 1 < input.length &&
      input[pos + 1] === QUESTION
    ) {
      pos = skipProcessingInstruction(input, pos);
      if (pos === -1) return -1;
      continue;
    }
    if (byte === LBRACKET) {
      inSubset = true;
    } else if (byte === RBRACKET) {
      inSubset = false;
    } else if (byte === TAG_END && !inSubset) {
      return pos + 1;
    }
    pos++;
  }
  return -1;
}

/**
 * Returns `true` when the byte buffer's root XML element is `<svg`, even if it
 * omits `width`, `height`, and `viewBox` attributes required by `image-meta`.
 */
export function isSVGInput(input: Uint8Array): boolean {
  let pos =
    input.length >= 3 &&
    input[0] === 0xef &&
    input[1] === 0xbb &&
    input[2] === 0xbf
      ? 3
      : 0;

  while (pos < input.length) {
    const byte = input[pos]!;
    if (isXmlSpace(byte)) {
      pos++;
      continue;
    }
    if (byte !== TAG_START) {
      return false;
    }
    if (pos + 1 < input.length && input[pos + 1] === QUESTION) {
      pos = skipProcessingInstruction(input, pos);
      if (pos === -1) return false;
      continue;
    }
    if (isCommentStart(input, pos)) {
      pos = skipComment(input, pos);
      if (pos === -1) return false;
      continue;
    }
    if (isDoctypeStart(input, pos)) {
      pos = skipDoctype(input, pos);
      if (pos === -1) return false;
      continue;
    }

    if (
      pos + 4 >= input.length ||
      input[pos + 1] !== 0x73 || // s
      input[pos + 2] !== 0x76 || // v
      input[pos + 3] !== 0x67 // g
    ) {
      return false;
    }
    const boundary = input[pos + 4]!;
    if (!isXmlSpace(boundary) && boundary !== SLASH && boundary !== TAG_END) {
      return false;
    }

    let quote = 0;
    for (let cursor = pos + 4; cursor < input.length; cursor++) {
      const ch = input[cursor]!;
      if (quote) {
        if (ch === quote) quote = 0;
        continue;
      }
      if (ch === DOUBLE_QUOTE || ch === SINGLE_QUOTE) {
        quote = ch;
        continue;
      }
      if (isCommentStart(input, cursor)) {
        const next = skipComment(input, cursor);
        if (next === -1) return false;
        cursor = next - 1;
        continue;
      }
      if (ch === TAG_END) {
        return true;
      }
    }
    return false;
  }

  return false;
}
