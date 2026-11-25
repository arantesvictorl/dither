// Um DOM de mentira, do tamanho que os adapters precisam: árvore, atributos e
// um casador de seletores simples (tag, #id, .classe, [attr], [attr="v"],
// [attr*="v"], [attr^="v"], listas com vírgula). Sem combinadores: os adapters
// sobem pela árvore na mão. Não é um arquivo de teste (o runner só pega
// *.test.js).

function parseCompound(sel) {
  const out = { tag: null, id: null, classes: [], attrs: [] };
  let rest = sel.trim();
  const tag = /^[a-zA-Z][\w-]*/.exec(rest);
  if (tag) {
    out.tag = tag[0].toLowerCase();
    rest = rest.slice(tag[0].length);
  }
  while (rest) {
    let m;
    if ((m = /^#([\w-]+)/.exec(rest))) out.id = m[1];
    else if ((m = /^\.([\w-]+)/.exec(rest))) out.classes.push(m[1]);
    else if ((m = /^\[([\w-]+)(?:([*^$]?=)["']([^"']*)["'])?\]/.exec(rest))) out.attrs.push({ name: m[1], op: m[2] || null, value: m[3] });
    else throw new SyntaxError(`seletor que o DOM de mentira não entende: ${sel}`);
    rest = rest.slice(m[0].length);
  }
  return out;
}

function matches(node, sel) {
  return sel.split(",").some((part) => {
    const c = parseCompound(part);
    if (c.tag && c.tag !== node.tagName) return false;
    if (c.id && node.getAttribute("id") !== c.id) return false;
    const classes = (node.getAttribute("class") || "").split(/\s+/);
    if (!c.classes.every((k) => classes.includes(k))) return false;
    return c.attrs.every(({ name, op, value }) => {
      const v = node.getAttribute(name);
      if (v === null) return false;
      if (!op) return true;
      if (op === "=") return v === value;
      if (op === "*=") return v.includes(value);
      if (op === "^=") return v.startsWith(value);
      return v.endsWith(value);
    });
  });
}

function descendants(node, out = []) {
  for (const child of node.children) {
    out.push(child);
    descendants(child, out);
  }
  return out;
}

/** el("div", { "data-tid": "author" }, "Ana") ou el("div", {}, [filhos]). */
export function el(tag, attrs = {}, content = []) {
  const node = {
    tagName: tag.toLowerCase(),
    attrs: { ...attrs },
    children: [],
    ownText: typeof content === "string" ? content : "",
    parentElement: null,
    clicks: 0,
    onClick: null,
    // O estilo posto direto no elemento, do tamanho que o adapter usa.
    style: {
      props: {},
      setProperty: (k, v) => (node.style.props[k] = v),
      removeProperty: (k) => delete node.style.props[k],
    },
    getAttribute: (k) => (k in node.attrs ? String(node.attrs[k]) : null),
    setAttribute: (k, v) => (node.attrs[k] = v),
    get textContent() {
      return node.ownText + node.children.map((c) => c.textContent).join("");
    },
    set textContent(v) {
      node.ownText = v;
    },
    get value() {
      return node.attrs.value;
    },
    get id() {
      return node.attrs.id;
    },
    set id(v) {
      node.attrs.id = v;
    },
    querySelector: (sel) => descendants(node).find((d) => matches(d, sel)) || null,
    querySelectorAll: (sel) => descendants(node).filter((d) => matches(d, sel)),
    appendChild(child) {
      child.parentElement = node;
      node.children.push(child);
      return child;
    },
    remove() {
      const p = node.parentElement;
      if (p) p.children.splice(p.children.indexOf(node), 1);
      node.parentElement = null;
    },
    click() {
      node.clicks++;
      node.onClick?.(node);
    },
  };
  if (Array.isArray(content)) for (const c of content) node.appendChild(c);
  return node;
}

/** Um documento com `children` no body. */
export function fakeDocument(children = [], { title = "", innerText = "" } = {}) {
  const root = el("html", {}, []);
  const head = root.appendChild(el("head"));
  const body = root.appendChild(el("body", {}, children));
  return {
    title,
    head,
    body: Object.assign(body, { innerText }),
    documentElement: root,
    querySelector: root.querySelector,
    querySelectorAll: root.querySelectorAll,
    getElementById: (id) => descendants(root).find((d) => d.getAttribute("id") === id) || null,
    createElement: (tag) => el(tag),
  };
}
