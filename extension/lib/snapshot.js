import { ensureAttached, evaluateIsolated, releaseActionHandles, send } from "./cdp.js";
import { clamp } from "./util.js";

// Everything below that is written as String.raw runs inside the page, in the
// extension's isolated JavaScript world: page scripts cannot see it, patch the
// built-ins it uses, or read the element handles it keeps.

// Role, accessible-name, and state rules shared by the page brief and the
// snapshot, so both describe an element the same way. A practical subset of
// HTML-AAM and accname: aria-labelledby, aria-label, <label>, alt, contents,
// title, placeholder.
const DOM_LIB = String.raw`
  const INTERACTIVE = new Set(["button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
    "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox", "treeitem"]);
  const NAME_FROM_CONTENT = new Set(["button", "link", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "option", "treeitem", "switch", "checkbox", "radio"]);
  const clip = (value, max) => {
    const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  };
  const inputRole = (el) => {
    const type = (el.type || "text").toLowerCase();
    if (type === "hidden") return "";
    if (type === "checkbox" || type === "radio") return type;
    if (type === "range") return "slider";
    if (type === "number") return "spinbutton";
    if (type === "submit" || type === "button" || type === "reset" || type === "image" || type === "file" || type === "color") return "button";
    return "textbox";
  };
  // Pages lay out with tables too. Like Chrome, call a table a data table only
  // when something marks it as one; layout tables and their rows are not shown.
  const tableKinds = new WeakMap();
  const isDataTable = (table) => {
    if (tableKinds.has(table)) return tableKinds.get(table);
    const role = (table.getAttribute("role") || "").toLowerCase();
    let data;
    if (role === "presentation" || role === "none") data = false;
    else if (role === "table" || role === "grid" || role === "treegrid") data = true;
    else if (table.caption || table.tHead || table.tFoot || table.hasAttribute("summary")) data = true;
    else if (!table.rows || table.rows.length >= 20 || Number(table.getAttribute("border")) > 0) data = true;
    else data = [...table.rows].some((row) => [...row.cells].some((cell) => cell.localName === "th" || cell.hasAttribute("headers") || cell.hasAttribute("scope")));
    tableKinds.set(table, data);
    return data;
  };
  // <header>/<footer> are landmarks only when they belong to the whole page.
  const sectioned = (el) => Boolean(el.parentElement && el.parentElement.closest("article,aside,main,nav,section"));
  const implicitRole = (el, tag) => {
    switch (tag) {
      case "a": case "area": return el.hasAttribute("href") ? "link" : "";
      case "button": case "summary": return "button";
      case "input": return inputRole(el);
      case "select": return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "textarea": return "textbox";
      case "option": return "option";
      case "img": return el.getAttribute("alt") === "" ? "" : "img";
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "heading";
      case "nav": return "navigation";
      case "main": return "main";
      case "aside": return "complementary";
      case "header": return sectioned(el) ? "" : "banner";
      case "footer": return sectioned(el) ? "" : "contentinfo";
      case "form": return "form";
      case "search": return "search";
      case "dialog": return "dialog";
      case "table": return isDataTable(el) ? "table" : "";
      case "tr": {
        const table = el.closest("table");
        return !table || isDataTable(table) ? "row" : "";
      }
      case "fieldset": return "group";
      case "section": return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "";
      case "iframe": return "iframe";
      case "progress": return "progressbar";
      case "meter": return "meter";
    }
    if (el.hasAttribute("contenteditable") && el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) {
      return "textbox";
    }
    return "";
  };
  const roleOf = (el, tag) => {
    const explicit = (el.getAttribute("role") || "").trim().split(/\s+/)[0].toLowerCase();
    if (explicit === "presentation" || explicit === "none" || explicit === "generic") {
      // Interactive elements keep their role; layout tables and wrappers lose it.
      const implicit = implicitRole(el, tag);
      return INTERACTIVE.has(implicit) ? implicit : "";
    }
    return explicit || implicitRole(el, tag);
  };
  const textOf = (el) => (el ? el.innerText || el.textContent || "" : "");
  const nameOf = (el, tag, role) => {
    const labelledBy = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    if (labelledBy.length) {
      const root = el.getRootNode();
      const text = labelledBy.map((id) => textOf(root.getElementById ? root.getElementById(id) : document.getElementById(id))).join(" ");
      if (text.trim()) return text;
    }
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria;
    const type = tag === "input" ? (el.type || "").toLowerCase() : "";
    if (tag === "img" || tag === "area" || type === "image") return el.getAttribute("alt") || el.getAttribute("title") || "";
    if (tag === "svg") return textOf(el.querySelector("title"));
    if (el.labels && el.labels.length) {
      const text = [...el.labels].map(textOf).join(" ");
      if (text.trim()) return text;
    }
    if (type === "submit" || type === "reset" || type === "button") return el.value || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
    if (tag === "table") return textOf(el.querySelector("caption"));
    if (tag === "fieldset") return textOf(el.querySelector("legend"));
    if (NAME_FROM_CONTENT.has(role) && tag !== "input") {
      const text = textOf(el);
      if (text.trim()) return text;
      const img = el.querySelector("img[alt],svg[aria-label],[aria-label]");
      if (img) return img.getAttribute("alt") || img.getAttribute("aria-label") || "";
    }
    return el.getAttribute("title") || el.getAttribute("placeholder") || (INTERACTIVE.has(role) ? el.getAttribute("name") || "" : "");
  };
  const stateOf = (el, tag, role, maxValue) => {
    const out = {};
    const type = (el.getAttribute("type") || "").toLowerCase();
    const editable = tag !== "input" && tag !== "textarea" && el.isContentEditable;
    if (role === "textbox" && tag === "input" && type && type !== "text") out.type = type;
    if (role === "textbox" && editable) out.type = "rich";
    if (tag === "input" && type === "file") out.type = "file";
    if (role === "heading") out.level = Number(el.getAttribute("aria-level")) || Number(tag[1]) || 2;
    if (role === "combobox" || role === "listbox") {
      if (tag === "select") {
        const selected = [...el.selectedOptions].map((option) => option.textContent).join(", ");
        if (selected.trim()) out.value = clip(selected, maxValue);
      } else if (el.value) out.value = clip(el.value, maxValue);
    } else if (role === "checkbox" || role === "radio" || role === "switch") {
      if (el.checked === true || el.getAttribute("aria-checked") === "true") out.checked = true;
    } else if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "slider") {
      if (type === "password") {
        if (el.value) out.value = "••••";
      } else if (editable) {
        if (el.textContent.trim()) out.value = clip(el.textContent, maxValue);
      } else if (el.value) out.value = clip(el.value, maxValue);
    }
    if (el.disabled === true || el.getAttribute("aria-disabled") === "true") out.disabled = true;
    if (el.required === true || el.getAttribute("aria-required") === "true") out.required = true;
    if (el.readOnly === true || el.getAttribute("aria-readonly") === "true") out.readonly = true;
    const expanded = el.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") out.expanded = expanded === "true";
    if (tag === "summary" && el.parentElement && el.parentElement.localName === "details") out.expanded = el.parentElement.open === true;
    return out;
  };
`;

// Elements a page brief numbers.
const INTERACTIVE_SELECTOR =
  "a[href],area[href],button,input,textarea,select,summary,[role=button],[role=link],[role=textbox],[role=searchbox]," +
  "[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=listbox],[role=slider],[role=spinbutton],[role=tab]," +
  "[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=treeitem]," +
  '[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]';

// ---------------------------------------------------------------------------
// Snapshot: an outline of the page (landmarks, headings, text, controls) in
// document order. Refs (eN) stay the same for an element across snapshots of
// the same document; the isolated world keeps them, weakly.

// Anything the snapshot might print. A block with none of these inside is
// read in one innerText call instead of being walked node by node.
const PRINTABLE_SELECTOR =
  `${INTERACTIVE_SELECTOR},[role],[aria-label],[aria-labelledby],h1,h2,h3,h4,h5,h6,img,svg,nav,main,aside,header,` +
  "footer,form,search,dialog,table,iframe,fieldset,progress,meter,section";

const SNAPSHOT = String.raw`(opts) => {
  ${DOM_LIB}
  const SKIP = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "base", "datalist",
    "param", "source", "track", "object", "embed", "canvas", "video", "audio", "map"]);
  const BLOCK = new Set(["address", "article", "aside", "blockquote", "body", "caption", "center", "dd", "details", "dialog",
    "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header",
    "hr", "html", "legend", "li", "main", "menu", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td",
    "tfoot", "th", "thead", "tr", "ul"]);
  // Printed with their children nested under them.
  const STRUCTURE = new Set(["navigation", "main", "banner", "contentinfo", "complementary", "region", "form", "search",
    "dialog", "alertdialog", "table", "grid", "treegrid", "row", "tabpanel"]);
  const STRUCTURE_IF_NAMED = new Set(["group", "list", "menu", "menubar", "tablist", "toolbar", "radiogroup", "tree", "figure"]);
  // Printed without looking inside.
  const LEAF_TAGS = new Set(["input", "select", "textarea", "img", "iframe", "svg", "progress", "meter"]);
  const VISIBLE = { checkVisibilityCSS: true, visibilityProperty: true };

  const S = globalThis.__kwbSnap || (globalThis.__kwbSnap = { refs: new Map(), ids: new WeakMap(), next: 1 });
  if (S.refs.size > 50000) for (const [key, ref] of S.refs) if (!ref.deref()) S.refs.delete(key);
  const refFor = (el) => {
    let id = S.ids.get(el);
    if (!id) {
      id = S.next++;
      S.ids.set(el, id);
    }
    S.refs.set(id, new WeakRef(el));
    return "e" + id;
  };

  let root = document.body || document.documentElement;
  if (opts.ref) {
    const held = S.refs.get(opts.ref);
    root = held && held.deref();
    if (!root) return { error: held ? "ref e" + opts.ref + " is no longer in the document. Run snapshot again." : "unknown ref e" + opts.ref + ". Run snapshot without ref first." };
  }

  // Shadow hosts and their ancestors: querySelector cannot see into shadow
  // roots, so these are always walked.
  const shadowPath = new Set();
  const scanShadows = (scope) => {
    for (const el of scope.querySelectorAll("*")) {
      if (!el.shadowRoot) continue;
      for (let node = el; node && !shadowPath.has(node); node = node.parentElement || node.getRootNode().host) {
        shadowPath.add(node);
      }
      scanShadows(el.shadowRoot);
    }
  };
  scanShadows(document);

  const items = [];
  let length = 0;
  let truncated = false;
  let visited = 0;
  const add = (depth, line, entry) => {
    if (truncated) return false;
    const size = depth * 2 + line.length + 1;
    if (length + size > opts.maxChars || items.length >= opts.maxItems) {
      truncated = true;
      return false;
    }
    items.push({ depth, line, entry });
    length += size;
    return true;
  };
  const drop = (from) => {
    for (let i = from; i < items.length; i += 1) length -= items[i].depth * 2 + items[i].line.length + 1;
    items.length = from;
  };

  let pending = "";
  let pendingDepth = 0;
  const flush = () => {
    if (!pending) return;
    const text = clip(pending, opts.maxText);
    pending = "";
    if (text) add(pendingDepth, "- text: " + text, { role: "text", name: text });
  };
  const addText = (data, depth) => {
    if (opts.interactive) return;
    if (pending && pendingDepth !== depth) flush();
    pendingDepth = depth;
    if (pending.length < opts.maxText * 4) pending += data;
  };
  const addLines = (raw, depth) => {
    for (const line of String(raw).split("\n")) {
      const text = clip(line, opts.maxText);
      if (text && !add(depth, "- text: " + text, { role: "text", name: text })) return;
    }
  };
  const childrenOf = (el) => {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.localName === "slot") {
      const assigned = el.assignedNodes({ flatten: true });
      return assigned.length ? assigned : el.childNodes;
    }
    return el.childNodes;
  };

  const visit = (node, depth, quiet, textHidden) => {
    if (truncated) return;
    if (++visited > opts.maxNodes) {
      truncated = true;
      return;
    }
    if (node.nodeType === 3) {
      if (!quiet && !textHidden) addText(node.data, depth);
      return;
    }
    if (node.nodeType === 11) {
      for (const child of node.childNodes) visit(child, depth, quiet, textHidden);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.localName;
    if (SKIP.has(tag) || el.getAttribute("aria-hidden") === "true") return;
    let selfHidden = false;
    if (!el.checkVisibility(VISIBLE)) {
      if (!el.checkVisibility()) {
        // No box: display:none hides everything inside; display:contents does not.
        if (getComputedStyle(el).display !== "contents") return;
      } else {
        selfHidden = true; // visibility:hidden; a child may still be visible
      }
    }
    if (tag === "br") {
      flush();
      return;
    }

    const role = selfHidden ? "" : roleOf(el, tag);
    let kind = "";
    if (INTERACTIVE.has(role)) kind = "control";
    else if (!quiet && !opts.interactive) {
      if (role === "heading") kind = "heading";
      else if (role === "img" || role === "iframe" || role === "progressbar" || role === "meter") kind = "leaf";
      else if (STRUCTURE.has(role) || STRUCTURE_IF_NAMED.has(role)) kind = "structure";
    }
    const name = kind ? clip(nameOf(el, tag, role), opts.maxName) : "";
    if ((kind === "leaf" && role === "img" && !name) || (STRUCTURE_IF_NAMED.has(role) && !name)) kind = "";

    if (!kind) {
      const block = BLOCK.has(tag) || tag.includes("-");
      if (block) flush();
      if (!shadowPath.has(el)) {
        // Nothing printable inside: skip it, or take its text in one call.
        if (quiet || opts.interactive) {
          if (!el.querySelector(${JSON.stringify(INTERACTIVE_SELECTOR)})) return;
        } else if (block && !selfHidden && !el.querySelector(${JSON.stringify(PRINTABLE_SELECTOR)})) {
          addLines(el.innerText, depth);
          return;
        }
      }
      for (const child of childrenOf(el)) visit(child, depth, quiet, selfHidden);
      if (block) flush();
      return;
    }

    flush();
    const state = stateOf(el, tag, role, opts.maxValue);
    let line = "- " + role + (state.type ? ":" + state.type : "");
    if (name) line += " " + JSON.stringify(name);
    if (state.level) line += " [level=" + state.level + "]";
    if (state.value !== undefined) line += " value=" + JSON.stringify(state.value);
    if (state.checked) line += " [checked]";
    if (state.expanded === true) line += " [expanded]";
    if (state.expanded === false) line += " [collapsed]";
    if (state.disabled) line += " [disabled]";
    if (state.required) line += " [required]";
    if (state.readonly) line += " [readonly]";
    const ref = role === "row" ? "" : refFor(el);
    if (ref) line += " [ref=" + ref + "]";
    const entry = Object.assign({ role }, name ? { name } : {}, state, ref ? { ref: "@" + ref } : {});
    const index = items.length;
    if (!add(depth, line, entry)) return;
    if (kind === "leaf" || LEAF_TAGS.has(tag)) return;

    // Text inside a control or heading is already its name.
    const childQuiet = quiet || kind !== "structure";
    for (const child of childrenOf(el)) visit(child, depth + 1, childQuiet, false);
    flush();
    if (truncated || kind !== "structure") return;
    const inner = items.slice(index + 1);
    if (inner.length === 0 && !name) {
      drop(index); // an empty wrapper says nothing
    } else if (role === "row" && inner.length > 0 && inner.every((item) => item.entry.role === "text" && item.depth === depth + 1)) {
      // A row of plain cells reads best as one line.
      const cells = inner.map((item) => item.entry.name);
      drop(index);
      const text = clip(cells.join(" | "), opts.maxText * 2);
      add(depth, "- row: " + text, { role: "row", name: text });
    }
  };

  visit(root, 0, false, false);
  flush();

  const result = { truncated, url: location.href, title: document.title };
  if (opts.format === "json") {
    const top = { children: [] };
    const stack = [{ depth: -1, node: top }];
    for (const item of items) {
      while (stack[stack.length - 1].depth >= item.depth) stack.pop();
      const parent = stack[stack.length - 1].node;
      (parent.children || (parent.children = [])).push(item.entry);
      stack.push({ depth: item.depth, node: item.entry });
    }
    result.tree = top.children;
  } else {
    result.text = items.map((item) => "  ".repeat(item.depth) + item.line).join("\n");
  }
  return result;
}`;

export async function capture(tabId, args = {}, tab = null) {
  await ensureAttached(tabId);
  const format = args.format === "json" ? "json" : "aria";
  let ref = 0;
  if (args.ref !== undefined && args.ref !== null && args.ref !== "") {
    const match = /^@?e(\d+)$/.exec(String(args.ref).trim());
    if (!match) throw new Error(`snapshot: ref must look like @e12 (from a previous snapshot), not ${JSON.stringify(args.ref)}`);
    ref = Number(match[1]);
  }
  const opts = {
    format,
    ref,
    maxChars: clamp(args.max_chars ?? 30000, 1, 150000),
    interactive: args.interactive === true,
    maxItems: format === "json" ? 3000 : 1e9,
    maxNodes: 200000,
    maxText: 200,
    maxName: 180,
    maxValue: 120,
  };
  void releaseActionHandles(tabId);
  const result = await evaluateIsolated(tabId, `(${SNAPSHOT})(${JSON.stringify(opts)})`, { timeoutMs: 30000 });
  const value = result?.value;
  if (!value || typeof value !== "object") throw new Error("snapshot: could not read the page");
  if (value.error) throw new Error(`snapshot: ${value.error}`);
  const output = {
    url: tab?.url || value.url || "",
    title: tab?.title || value.title || "",
  };
  if (format === "json") output.tree = value.tree ?? [];
  else output.tree_text = value.text ?? "";
  output.ref_policy = "stable-node";
  if (value.truncated) output.truncated = true;
  return output;
}

// ---------------------------------------------------------------------------
// Page brief: numbers the visible interactive elements of the page. The numbers
// are handles held by the debugger (an array of elements in an isolated world),
// so the page cannot see, move, or spoof them, and nothing is written into the
// DOM. Use them as "@N" targets or in batch commands.

const MAX_NUMBERED = 2000;
const MAX_SHOWN = 500;
let briefSeq = 0;

// Returns the array of numbered elements, with the description of the shown
// ones attached as `meta`.
const COLLECT = String.raw`(opts) => {
  ${DOM_LIB}
  const SELECTOR = ${JSON.stringify(INTERACTIVE_SELECTOR)};
  const VISIBILITY = { checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true };

  // Candidates in document order, descending into open shadow roots only when
  // the page has any (the common case is one native querySelectorAll).
  let candidates;
  let hasShadow = false;
  for (const el of document.querySelectorAll("*")) {
    if (el.shadowRoot) {
      hasShadow = true;
      break;
    }
  }
  if (!hasShadow) {
    candidates = document.querySelectorAll(SELECTOR);
  } else {
    candidates = [];
    const walk = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.matches(SELECTOR)) candidates.push(node);
        if (node.shadowRoot) walk(node.shadowRoot);
      }
    };
    walk(document);
  }

  const boxOf = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (el.checkVisibility && !el.checkVisibility(VISIBILITY)) return null;
    return rect;
  };

  const vw = innerWidth;
  const vh = innerHeight;
  const numbered = [];
  let more = false;
  for (const el of candidates) {
    // Past the numbering limit, checking the rest only costs time.
    if (numbered.length >= opts.maxNumbered) {
      more = true;
      break;
    }
    const tag = el.localName;
    if (tag === "input" && (el.type || "").toLowerCase() === "hidden") continue;
    let box = boxOf(el);
    if (!box && tag === "input" && /^(checkbox|radio)$/i.test(el.type || "")) {
      // Custom checkboxes hide the real input and style its label instead.
      for (const label of el.labels || []) {
        box = boxOf(label);
        if (box) break;
      }
    }
    if (!box) continue;
    const role = roleOf(el, tag);
    if (!INTERACTIVE.has(role)) continue;
    const inView = box.bottom > 0 && box.right > 0 && box.top < vh && box.left < vw;
    numbered.push({ el, tag, role, inView });
  }

  const nameFor = (item) => (item.name === undefined ? (item.name = nameOf(item.el, item.tag, item.role)) : item.name);
  const describe = (item, id) =>
    Object.assign({ id, role: item.role, name: clip(nameFor(item), opts.maxName) }, stateOf(item.el, item.tag, item.role, opts.maxValue));

  let chosen;
  const filter = String(opts.filter || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (filter.length) {
    chosen = [];
    for (let i = 0; i < numbered.length && chosen.length < opts.limit; i += 1) {
      const item = numbered[i];
      const haystack = (item.role + " " + nameFor(item)).toLowerCase();
      if (filter.every((word) => haystack.includes(word))) chosen.push(i);
    }
  } else if (numbered.length <= opts.limit) {
    chosen = numbered.map((_, i) => i);
  } else {
    // In-view elements first, then off-screen form controls, then the rest.
    const rank = (item) => (item.inView ? 0 : item.role === "link" ? 2 : 1);
    chosen = numbered
      .map((item, i) => i)
      .sort((a, b) => rank(numbered[a]) - rank(numbered[b]) || a - b)
      .slice(0, opts.limit)
      .sort((a, b) => a - b);
  }

  const elements = numbered.map((item) => item.el);
  elements.meta = {
    url: location.href,
    title: document.title,
    total: numbered.length,
    more,
    numbered: numbered.length,
    items: chosen.map((i) => describe(numbered[i], i + 1)),
    filtered: filter.length > 0,
  };
  return elements;
}`;

function formatLine(item) {
  let line = `@${item.id} ${item.role}${item.type ? `:${item.type}` : ""}`;
  if (item.name) line += ` ${JSON.stringify(item.name)}`;
  if (item.value !== undefined) line += ` value=${JSON.stringify(item.value)}`;
  if (item.checked) line += " checked";
  if (item.expanded === true) line += " expanded";
  if (item.expanded === false) line += " collapsed";
  if (item.disabled) line += " disabled";
  if (item.required) line += " required";
  if (item.readonly) line += " readonly";
  return line;
}

/**
 * Number the page's visible interactive elements and describe up to `limit`.
 * format "text" (default) returns compact lines; "json" returns objects.
 */
export async function interactiveBrief(tabId, { limit = 160, filter = "", format = "text" } = {}) {
  const state = await ensureAttached(tabId);
  const shownLimit = Math.max(1, Math.min(Math.floor(Number(limit)) || 160, MAX_SHOWN));
  const opts = {
    limit: shownLimit,
    filter: typeof filter === "string" ? filter.slice(0, 200) : "",
    maxNumbered: MAX_NUMBERED,
    maxName: 120,
    maxValue: 80,
  };
  const group = `kwb-brief-${++briefSeq}`;
  const previous = state.brief;
  await releaseActionHandles(tabId);

  let collected;
  let docKey;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    docKey = state.docKey;
    collected = await evaluateIsolated(tabId, `(${COLLECT})(${JSON.stringify(opts)})`, {
      returnByValue: false,
      objectGroup: group,
      timeoutMs: 15000,
    });
    if (state.docKey === docKey) break; // the page did not navigate meanwhile
  }
  if (!collected?.objectId) throw new Error("page brief: could not read the page");
  const described = await send(tabId, "Runtime.callFunctionOn", {
    objectId: collected.objectId,
    functionDeclaration: "function() { return this.meta; }",
    returnByValue: true,
  });
  const meta = described?.result?.value;
  if (!meta || !Array.isArray(meta.items)) throw new Error("page brief: could not read the page");

  state.brief = { objectId: collected.objectId, group, docKey, count: meta.numbered };
  if (previous?.group) {
    void send(tabId, "Runtime.releaseObjectGroup", { objectGroup: previous.group }).catch(() => undefined);
  }

  // `more`: the page has over MAX_NUMBERED visible controls; total is a lower bound.
  const page = { total: meta.total, ...(meta.more ? { more: true } : {}), shown: meta.items.length };
  if (format === "json") page.interactive = meta.items;
  else page.elements = meta.items.map(formatLine).join("\n");
  if (meta.filtered) {
    page.filter = opts.filter;
  } else if (meta.items.length < meta.total) {
    page.truncated = true;
    page.note =
      `showing ${meta.items.length} of ${meta.total}${meta.more ? "+" : ""} (in-view first). ` +
      'Call inspect with filter:"words" to find others, or limit:N.';
  }
  return { url: meta.url ?? "", title: meta.title ?? "", page };
}
