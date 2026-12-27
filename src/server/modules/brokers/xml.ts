/**
 * Just enough XML for a broker's report: elements, attributes and text. Anything else (a DOCTYPE,
 * CDATA, processing instructions beyond the declaration) is refused rather than interpreted, so
 * there are no entities to expand and nothing external to load.
 */
export type XmlNode = {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
};

export class XmlError extends Error {}

const NAME = "[A-Za-z_][\\w.-]*";
const tag = new RegExp(
  `<(/?)(${NAME})((?:\\s+${NAME}\\s*=\\s*(?:"[^"<]*"|'[^'<]*'))*)\\s*(/?)>`,
  "y",
);
const attribute = new RegExp(`(${NAME})\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "g");
const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decode(value: string) {
  return value.replace(
    /&(?:#(\d{1,7})|#x([\da-fA-F]{1,6})|(\w+));/g,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name) return NAMED[name] ?? whole;
      const code = decimal ? Number(decimal) : parseInt(hex!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}

/** The document's root element. */
export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: "", attributes: {}, children: [], text: "" };
  const stack = [root];
  let at = source.startsWith("\uFEFF") ? 1 : 0;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    const text = source.slice(at, open < 0 ? undefined : open);
    if (text.trim()) {
      if (stack.length === 1) throw new XmlError("Text outside the document");
      stack.at(-1)!.text += decode(text);
    }
    if (open < 0) break;
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open);
      if (end < 0) throw new XmlError("Unfinished comment");
      at = end + 3;
      continue;
    }
    if (source.startsWith("<?xml ", open) && root.children.length === 0) {
      const end = source.indexOf("?>", open);
      if (end < 0) throw new XmlError("Unfinished declaration");
      at = end + 2;
      continue;
    }
    tag.lastIndex = open;
    const match = tag.exec(source);
    if (!match) throw new XmlError("Not a plain XML document");
    const [whole, closing, name, attributes, empty] = match;
    at = open + whole.length;
    if (closing) {
      if (stack.length === 1 || stack.pop()!.name !== name)
        throw new XmlError("Mismatched tags");
      continue;
    }
    const node: XmlNode = {
      name: name!,
      attributes: Object.fromEntries(
        [...attributes!.matchAll(attribute)].map((m) => [
          m[1]!,
          decode(m[2] ?? m[3] ?? ""),
        ]),
      ),
      children: [],
      text: "",
    };
    stack.at(-1)!.children.push(node);
    if (!empty) {
      if (stack.length > 50) throw new XmlError("Nested too deeply");
      stack.push(node);
    }
  }
  if (stack.length !== 1 || root.children.length !== 1)
    throw new XmlError("Incomplete document");
  return root.children[0]!;
}

export const childOf = (node: XmlNode, name: string) =>
  node.children.find((child) => child.name === name);
