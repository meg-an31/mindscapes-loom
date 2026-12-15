import { create } from 'zustand';
import { themed } from './theme';
import { handleUnknownTrait, optsOf, sameSettings, settingsNow, type NodeSettings } from './settings';
import { setSay, treeChanged } from './api';
import { streamCompletion, type StreamHandle } from './generate';
import { clearOffsets, dragGroup, layoutTree, NODE_H, NODE_W, type Kids, type Nodes } from './layout';
import { glide, stopGlide } from './canvas/glide';

export { NODE_H, NODE_W, ROOT_H, ROOT_W } from './layout';

/*
 * Data model
 * ----------
 * The loom is one text that branches: the models are base models, which only carry text on, so
 * there are no speakers or turns. A node holds its stretch of the text as runs (`messages`), each
 * written by one writer: you typed it, or the model wrote it. The runs simply follow each other.
 * Forking never edits the parent: it makes a new leaf child that remembers where it cut the
 * parent (`forkAt` = run index + char offset). A node's full text is its ancestors' runs, each cut
 * at the next child's fork point, then its own runs.
 */

/** who wrote a run of text */
export type Writer = 'you' | 'model';

/** A run of the text with one writer. */
export interface Message {
  text: string;
  by: Writer;
  generating?: boolean;
}

/** Where a child cut its parent: everything before `offset` in message `msg` is kept. */
export interface ForkAt {
  msg: number;
  offset: number;
}

export interface LoomNode {
  id: string;
  parentId: string | null;
  /** null only for the root and its direct children (the root has no text) */
  forkAt: ForkAt | null;
  isRoot?: boolean;
  messages: Message[];
  /** center-x / top-y in flow coordinates (React Flow nodeOrigin [0.5, 0]) */
  x: number;
  y: number;
  /** how far you have dragged it from where the layout would put it (its branch comes too) */
  ox?: number;
  oy?: number;
  /** how far the layout has stepped it aside, on top of that, to keep it clear of other nodes */
  nudge?: number;
  hidden: boolean;
  /** what the model's text in this node was written under (none: nothing here was written by the model) */
  settings?: NodeSettings;
}

export interface Tab {
  id: string;
  /** a name the user typed; when empty the tab shows the node's first diverging token */
  name: string;
  headId: string;
  color: number;
  /** opened by a single click on a node: the next such click reuses this tab. Doing anything in it makes it stay */
  preview?: boolean;
}

/** A chat window: a column beside the canvas holding a row of tabs, one of them showing. */
export interface Win {
  id: string;
  tabIds: string[];
  activeTabId: string;
  width: number;
  /** the window's colour: every tab in it shares it (assigned when missing) */
  color?: number;
}

/** How many chat windows can be open side by side. */
export const MAX_WINDOWS = 3;
const WIN_W = 300;

/** Thread colours: the palette's lilac and palm leaf plus lighter relatives, each bleeding into another (poster outlines). */
/** core: the highlight colour. dark: the message/selected-node background in the chat you're in;
 *  idle: the messages in the other open chats (dimmer). dark is a muted dark shade of core
 *  Values set by Megan with the colour tuner (2026-11-19). */
export const THREAD_COLORS = [
  { name: 'plum', core: '#963c75', fringe: '#963c75', dark: '#3a2230', idle: '#32242d' },
  { name: 'lime', core: '#a8cd42', fringe: '#a8cd42', dark: '#2e390f', idle: '#27300d' },
  { name: 'ultra violet', core: '#595082', fringe: '#595082', dark: '#2d2848', idle: '#2f2c3f' },
];
export const DEFAULT_COLOR = { name: 'plain', core: themed('#365436', '#4b4b4b'), fringe: themed('#365436', '#4b4b4b'), dark: 'var(--node)', idle: 'var(--node)' }; // dark green (emerald depths)

/** A chat colour as CSS values. Each is a CSS variable (--thread-N, --thread-N-dark) falling back to
 *  the palette value, so the colour tuner can restyle every chat live. `hex` is the raw fallback. */
export const colorOf = (i: number | undefined) => {
  if (i === undefined) return { ...DEFAULT_COLOR, hex: DEFAULT_COLOR.core, n: -1 };
  const n = i % THREAD_COLORS.length;
  const t = THREAD_COLORS[n];
  const core = `var(--thread-${n}, ${t.core})`;
  return {
    name: t.name,
    core,
    fringe: core,
    dark: `var(--thread-${n}-dark, ${t.dark})`,
    idle: `var(--thread-${n}-idle, ${t.idle})`,
    hex: t.core,
    n,
  };
};

/** The colour actually in use for a chat right now (after any tuner override), for the canvas. */
export function resolvedColor(i: number | undefined): string {
  const c = colorOf(i);
  if (c.n < 0) return c.hex;
  const v = getComputedStyle(document.documentElement).getPropertyValue(`--thread-${c.n}`).trim();
  return v || c.hex;
}

let idSeq = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${(idSeq++).toString(36)}`;

/** live generations, keyed `${nodeId}:${msgIndex}`, oldest first: the model writes one at a time, the rest wait their turn */
const streams = new Map<string, StreamHandle>();
/** the message each live generation writes into; a node split above it moves it (see splitNode) */
const targets = new Map<string, { id: string; msg: number }>();
const streamKey = (id: string, msg: number) => `${id}:${msg}`;

interface Snapshot {
  nodes: Nodes;
  children: Kids;
  /** the open chats at the time, so undoing a delete brings its closed tabs back */
  tabs: Tab[];
  windows: Win[];
  activeWindowId: string | null;
}

export interface LoomState {
  nodes: Nodes;
  children: Kids;
  rootId: string;
  tabs: Tab[];
  /** the chat windows, left to right; every tab is in exactly one */
  windows: Win[];
  /** the window you're in */
  activeWindowId: string | null;
  /** the tab you're in: the active window's showing tab (kept in sync) */
  activeTabId: string | null;
  sidebarFolded: boolean;
  /** bumps on anything that changes the graph's shape (not on streamed text) */
  structure: number;
  tabCounter: number;
  colorCounter: number;
  focusRequest: { tabId: string; n: number } | null;
  /** the keys of the live generations, oldest first: the first is being written, the others wait */
  streamOrder: string[];
  toast: { text: string; n: number } | null;
  past: Snapshot[];
  future: Snapshot[];

  /** record an undo point; call before a change */
  commit(): void;
  undo(): void;
  redo(): void;

  /** new leaf child of nodeId (cut at `at`, or after all of it) with a generated model reply */
  forkGenerate(nodeId: string, opts?: { at?: ForkAt; pos?: { x: number; y: number } }): string;
  forkMany(nodeId: string, count: number): void;
  /** another take on a node: the model writes again from the point this node starts at */
  addSibling(nodeId: string): void;
  /** new empty leaf child, opened in chat so you can type its first message */
  forkForWriting(nodeId: string, pos?: { x: number; y: number }): void;
  /** fork at a point and either let the model carry the text on from there ('generate') or leave it for you ('write') */
  forkAtPoint(tabId: string, nodeId: string, msg: number, offset: number, kind: 'generate' | 'write', count?: number): void;
  /** a node shown in the chat by a single click: in the one preview tab, which the next such click reuses */
  previewNode(id: string): void;
  /** a preview tab becomes a tab that stays */
  keepTab(tabId: string): void;
  /** Add what you typed to the end of a chat's text. `auto`: the model then carries the text on. */
  sendMessage(tabId: string, text: string, auto?: boolean): void;
  /** let the model carry the chat's text on from its end */
  promptModel(tabId: string): void;
  /** stop what the model is writing (or waiting to write) in a chat; the words so far stay */
  stopGenerating(tabId: string): void;
  deleteSubtree(id: string): void;
  hideNode(id: string): void;
  showAllBelow(id: string): void;
  /** drag nodes (and the branches below them) by dx, dy from where they were in `from` */
  dragNodes(ids: string[], from: Nodes, dx: number, dy: number): void;
  /** delete / hide several nodes as one undo step */
  deleteNodes(ids: string[]): void;
  hideNodes(ids: string[]): void;
  /** lay the whole tree out afresh, forgetting any dragging */
  tidy(): void;
  /** show a node in chat: its existing tab if it has one, else a new tab in the window you're in */
  openInChat(id: string, focusInput?: boolean): void;
  /** a node in a tab or a window of its own; a node never has two tabs, so an open one is reused */
  openNodeIn(id: string, where: 'tab' | 'window'): void;
  newTab(): void;
  closeTab(id: string): void;
  closeTabsToRight(id: string): void;
  closeWindow(id: string): void;
  /** move a tab to a position in a window, or into a new window of its own */
  moveTab(tabId: string, to: { windowId: string; index: number } | 'new'): void;
  setActiveTab(id: string): void;
  resizeWindow(id: string, width: number): void;
  renameTab(id: string, name: string): void;
  toggleSidebar(): void;
  /** point a chat at an existing node */
  goToNode(tabId: string, nodeId: string): void;
  showToast(text: string): void;
  reset(): void;
}

// ---------- pure helpers ----------

export function pathTo(nodes: Nodes, id: string): LoomNode[] {
  const out: LoomNode[] = [];
  let cur: LoomNode | undefined = nodes[id];
  while (cur) {
    out.push(cur);
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  return out.reverse();
}

/** One visible stretch of a conversation's text: (part of) one run of one node. */
export interface Piece {
  nodeId: string;
  msg: number;
  text: string;
  /** true when this piece is the whole run */
  whole: boolean;
  generating: boolean;
  by: Writer;
}

/** The conversation you see when standing in `headId`. */
export function piecesFor(nodes: Nodes, headId: string): Piece[] {
  const path = pathTo(nodes, headId);
  const out: Piece[] = [];
  for (let i = 0; i < path.length; i++) {
    const n = path[i];
    const cut = path[i + 1]?.forkAt;
    const upto = cut ? cut.msg : n.messages.length;
    for (let k = 0; k < Math.min(upto, n.messages.length); k++) {
      const m = n.messages[k];
      out.push({ nodeId: n.id, msg: k, text: m.text, whole: true, generating: !!m.generating, by: m.by });
    }
    if (cut && n.messages[cut.msg]) {
      const m = n.messages[cut.msg];
      const text = m.text.slice(0, cut.offset);
      if (text)
        out.push({
          nodeId: n.id,
          msg: cut.msg,
          text,
          whole: cut.offset >= m.text.length,
          generating: false,
          by: m.by,
        });
    }
  }
  return out;
}

/** The first word a node adds of its own: where it diverges from its parent. Used as the tab label. */
export function divergingToken(nodes: Nodes, id: string): string {
  const n = nodes[id];
  if (!n || n.isRoot) return 'new thread';
  for (const m of n.messages) {
    const w = m.text.match(/[\p{L}\p{N}_'’]+|[^\s]/u)?.[0];
    if (w) return w.length > 18 ? `${w.slice(0, 17)}…` : w;
  }
  return n.messages.length ? '…' : 'empty';
}

/** The tab showing in each window, left to right (background tabs are not visible). */
/** Width in px of the chat windows floating over the canvas's left side (the rail when folded). */
export function sideWidth(s: Pick<LoomState, 'tabs' | 'windows' | 'sidebarFolded'>): number {
  if (!s.tabs.length) return 0;
  if (s.sidebarFolded) return 46;
  return Math.min(
    s.windows.reduce((a, w) => a + w.width, 0),
    Math.round(window.innerWidth * 0.78),
  );
}

export function visibleTabs(s: Pick<LoomState, 'tabs' | 'windows'>): Tab[] {
  const byId = new Map(s.tabs.map((t) => [t.id, t]));
  return s.windows.map((w) => byId.get(w.activeTabId)).filter((t): t is Tab => !!t);
}

/** node id -> colour of the chat currently on that node (only chats' current nodes, not their
 *  paths; the active chat wins if two share a node). Used for the node outline and the
 *  connector from its parent. */
export function threadColorMap(s: Pick<LoomState, 'nodes' | 'tabs' | 'windows' | 'activeTabId'>): Map<string, number> {
  const map = new Map<string, number>();
  const shown = visibleTabs(s);
  const ordered = [...shown.filter((t) => t.id !== s.activeTabId), ...shown.filter((t) => t.id === s.activeTabId)];
  for (const t of ordered) if (s.nodes[t.headId]) map.set(t.headId, t.color);
  return map;
}

/** The text you see when standing in `id`. */
export function contextOf(nodes: Nodes, id: string): string {
  return piecesFor(nodes, id)
    .map((p) => p.text)
    .join('');
}

/** Where a child should cut a node to keep all of it as it is now. */
function endOf(n: LoomNode): ForkAt | null {
  if (n.isRoot) return null;
  if (!n.messages.length) return { msg: 0, offset: 0 };
  const last = n.messages.length - 1;
  return { msg: last, offset: n.messages[last].text.length };
}

export function descendants(children: Kids, id: string): string[] {
  const out: string[] = [];
  const stack = [...(children[id] ?? [])];
  while (stack.length) {
    const c = stack.pop()!;
    out.push(c);
    stack.push(...(children[c] ?? []));
  }
  return out;
}

export function hasHiddenBelow(nodes: Nodes, children: Kids, id: string): boolean {
  return descendants(children, id).some((d) => nodes[d]?.hidden);
}

export function countHiddenChildren(nodes: Nodes, children: Kids, id: string): number {
  return (children[id] ?? []).filter((c) => nodes[c]?.hidden).length;
}

// ---------- seed ----------

/** which layout saved positions came from */
const LAYOUT = 3; // 2: nodes were two boxes (300 x 150); 3: one box again (236 x 108)

/** A fresh loom: the root and one empty chat, waiting for your first message. */
function seed() {
  const nodes: Nodes = { root: { id: 'root', parentId: null, forkAt: null, messages: [], x: 0, y: 0, hidden: false, isRoot: true } };
  const children: Kids = { root: [] };
  const tabs: Tab[] = [{ id: 't1', name: '', headId: 'root', color: 0 }];
  const windows: Win[] = [{ id: 'w1', tabIds: ['t1'], activeTabId: 't1', width: WIN_W, color: 0 }];
  return {
    nodes: layoutTree(nodes, children, 'root'),
    children,
    rootId: 'root',
    tabs,
    windows,
    activeWindowId: 'w1' as string | null,
    activeTabId: 't1' as string | null,
    sidebarFolded: false,
    tabCounter: 1,
    colorCounter: 1,
    /** which layout the saved positions came from (missing: before branches were packed) */
    layout: LAYOUT,
  };
}

// ---------- persistence ----------

/**
 * Saves from before the loom dropped speakers held each message as a user or assistant turn. Their
 * text is kept as it was; the base model read a blank line where the speaker changed, so that blank
 * line becomes part of the text, and forks cut after it move along with it. Who wrote each run
 * (`by`) is kept, or read from the old speaker when a save does not say.
 */
type OldMessage = Message & { role?: 'user' | 'model' };
function dropRoles(nodes: Nodes, children: Kids, rootId: string) {
  const all = Object.values(nodes).flatMap((n) => n.messages as OldMessage[]);
  if (!all.some((m) => m.role)) return;
  // the old text and speakers, read before anything changes
  const was = new Map(Object.values(nodes).map((n) => [n.id, (n.messages as OldMessage[]).map((m) => ({ role: m.role, text: m.text }))]));
  const order = [rootId];
  for (let i = 0; i < order.length; i++) order.push(...(children[order[i]] ?? []).filter((c) => nodes[c]));
  for (const id of order) {
    const n = nodes[id];
    const old = was.get(id)!;
    // what came just before this node's first message: the parent's message at the cut
    let before: { role?: string; text: string } | undefined;
    const P = n.parentId ? was.get(n.parentId) : undefined;
    if (P && n.forkAt) {
      const f = n.forkAt;
      before = f.offset > 0 ? P[f.msg] && { ...P[f.msg], text: P[f.msg].text.slice(0, f.offset) } : P[f.msg - 1];
    }
    n.messages = (n.messages as OldMessage[]).map((m, k) => {
      const prev = k > 0 ? old[k - 1] : before;
      let sep = '';
      if (m.role && prev?.role && prev.role !== m.role && m.text && prev.text) sep = /\n\n$/.test(prev.text) ? '' : /\n$/.test(prev.text) ? '\n' : '\n\n';
      if (sep)
        for (const c of children[id] ?? []) {
          const f = nodes[c]?.forkAt;
          if (f && f.msg === k && f.offset > 0) nodes[c].forkAt = { msg: k, offset: f.offset + sep.length };
        }
      const run: Message = { text: sep + m.text, by: m.by ?? (m.role === 'user' ? 'you' : 'model') };
      if (m.generating) run.generating = true;
      return run;
    });
  }
}

export const SAVE_KEY = 'mindscapes-loom-api-v1'; // its own: this fork shares a site with the loom
const OLD_SAVE_KEY = 'mindscapes-loom-api-v0'; // never written: the loom's old saves are not ours to read
type Saved = ReturnType<typeof seed>;

function load(): Saved | null {
  try {
    let s: Saved | null = null;
    const raw = localStorage.getItem(SAVE_KEY);
    if (raw) s = JSON.parse(raw) as Saved;
    else {
      // v2 had one column per chat: each becomes a window (up to the limit), the rest join the last
      const old = localStorage.getItem(OLD_SAVE_KEY);
      if (!old) return null;
      const o = JSON.parse(old) as Omit<Saved, 'windows' | 'activeWindowId'> & { tabs: (Tab & { width?: number })[] };
      const windows: Win[] = [];
      for (const t of o.tabs) {
        if (windows.length < MAX_WINDOWS) windows.push({ id: `w${windows.length + 1}`, tabIds: [t.id], activeTabId: t.id, width: t.width ?? WIN_W });
        else windows[windows.length - 1].tabIds.push(t.id);
      }
      const tabs = o.tabs.map(({ id, name, headId, color }) => ({ id, name, headId, color }));
      const activeWindowId = windows.find((w) => w.tabIds.includes(o.activeTabId ?? ''))?.id ?? windows[0]?.id ?? null;
      s = { ...o, tabs, windows, activeWindowId };
    }
    dropRoles(s.nodes, s.children, s.rootId);
    for (const n of Object.values(s.nodes)) {
      // a reply the model had not begun when the page closed (it can take minutes to load) would
      // come back as an empty run of the model's: drop it
      n.messages = n.messages.filter((m) => !(m.generating && !m.text));
      for (const m of n.messages) m.generating = false;
    }
    // positions saved under an older layout (or none): lay the tree out once, then keep what you drag
    if (s.layout !== LAYOUT) s.nodes = layoutTree(s.nodes, s.children, s.rootId);
    return { ...s, layout: LAYOUT };
  } catch {
    return null;
  }
}

/**
 * Tidy the windows after any change to tabs: drop missing tabs and empty windows, keep each
 * window's showing tab valid, and keep the window/tab you're in valid.
 */
function settleWindows(tabs: Tab[], windows: Win[], activeWindowId: string | null) {
  const ids = new Set(tabs.map((t) => t.id));
  const wins: Win[] = [];
  for (const w of windows) {
    const tabIds = w.tabIds.filter((t) => ids.has(t));
    if (!tabIds.length) continue;
    wins.push({ ...w, tabIds, activeTabId: tabIds.includes(w.activeTabId) ? w.activeTabId : tabIds[0] });
  }
  const placed = new Set(wins.flatMap((w) => w.tabIds));
  const stray = tabs.filter((t) => !placed.has(t.id)).map((t) => t.id);
  if (stray.length) {
    if (wins.length) wins[wins.length - 1] = { ...wins[wins.length - 1], tabIds: [...wins[wins.length - 1].tabIds, ...stray] };
    else wins.push({ id: uid('w'), tabIds: stray, activeTabId: stray[0], width: WIN_W });
  }
  // every window has its own colour (one no other window uses, if possible), and its tabs share it
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const used = new Set<number>();
  const coloured = wins.map((w) => {
    let c = w.color;
    if (c === undefined || used.has(c)) {
      const own = byId.get(w.activeTabId)?.color;
      c = own !== undefined && !used.has(own) ? own : (Array.from({ length: THREAD_COLORS.length }, (_, i) => i).find((i) => !used.has(i)) ?? 0);
    }
    used.add(c);
    return c === w.color ? w : { ...w, color: c };
  });
  const colourOf = new Map(coloured.flatMap((w) => w.tabIds.map((t) => [t, w.color!] as const)));
  const tinted = tabs.map((t) => (colourOf.has(t.id) && colourOf.get(t.id) !== t.color ? { ...t, color: colourOf.get(t.id)! } : t));
  const aw = coloured.find((w) => w.id === activeWindowId) ?? coloured[coloured.length - 1] ?? null;
  return { tabs: tinted, windows: coloured, activeWindowId: aw?.id ?? null, activeTabId: aw?.activeTabId ?? null };
}

// ---------- store ----------

export const useLoom = create<LoomState>()((set, get) => {
  const bump = () => get().structure + 1;

  const dropStream = (key: string) => {
    streams.delete(key);
    targets.delete(key);
  };
  const syncOrder = () => set({ streamOrder: [...streams.keys()] });

  const snap = (): Snapshot => {
    const s = get();
    return { nodes: s.nodes, children: s.children, tabs: s.tabs, windows: s.windows, activeWindowId: s.activeWindowId };
  };

  /** Restore a snapshot, but keep text that has streamed in since it was taken. */
  const restore = (sn: Snapshot) => {
    const cur = get().nodes;
    const nodes: Nodes = { ...sn.nodes };
    for (const [id, n] of Object.entries(sn.nodes)) {
      if (!n.messages.some((m) => m.generating)) continue;
      const now = cur[id];
      nodes[id] = {
        ...n,
        messages: n.messages.map((m, i) => {
          if (!m.generating) return m;
          const live = now?.messages[i];
          if (live && live.by === m.by) return live;
          return { ...m, generating: streams.has(streamKey(id, i)) };
        }),
      };
    }
    for (const [key, h] of streams) {
      const [id, i] = key.split(':');
      if (!nodes[id]?.messages[Number(i)]) {
        h.cancel();
        dropStream(key);
      }
    }
    syncOrder();
    // the snapshot's tabs and windows, keeping any renames made since
    const now = new Map(get().tabs.map((t) => [t.id, t]));
    const tabs = sn.tabs.map((t) => ({ ...t, name: now.get(t.id)?.name ?? t.name, headId: nodes[t.headId] ? t.headId : get().rootId }));
    glide(get().nodes, nodes);
    set({ nodes, children: sn.children, ...settleWindows(tabs, sn.windows, sn.activeWindowId), structure: bump() });
  };

  const patchMessage = (id: string, msg: number, fn: (m: Message) => Message) =>
    set((s) => {
      const n = s.nodes[id];
      const m = n?.messages[msg];
      if (!m) return {};
      const messages = n.messages.slice();
      messages[msg] = fn(m);
      return { nodes: { ...s.nodes, [id]: { ...n, messages } } };
    });

  /** A generation is over (finished, failed or stopped). A message that never got a word is taken back: no message is empty. */
  const endStream = (at: { id: string; msg: number }) => {
    dropStream(streamKey(at.id, at.msg));
    const node = get().nodes[at.id];
    const m = node?.messages[at.msg];
    if (node && m && !m.text && at.msg === node.messages.length - 1)
      set((st) => ({ nodes: { ...st.nodes, [at.id]: { ...node, messages: node.messages.slice(0, -1) } }, structure: st.structure + 1 }));
    else patchMessage(at.id, at.msg, (x) => ({ ...x, generating: false }));
    syncOrder();
  };

  /** Stream the model's words into nodes[id].messages[msg]. What it reads is fixed now, also when it has to wait its turn. */
  const startStream = (id: string, msg: number) => {
    const at = { id, msg };
    const settings = settingsNow();
    // the node remembers what its text is written under
    set((st) => (st.nodes[id] ? { nodes: { ...st.nodes, [id]: { ...st.nodes[id], settings } } } : {}));
    const h = streamCompletion(
      piecesFor(get().nodes, id),
      (chunk) => patchMessage(at.id, at.msg, (m) => (m.generating ? { ...m, text: m.text + chunk } : m)),
      () => endStream(at),
      {
        ...optsOf(settings),
        node: id,
        onError: (message) => get().showToast(message),
        onUnknownTrait: (midStream) => {
          void handleUnknownTrait(midStream);
        },
      },
    );
    streams.set(streamKey(id, msg), h);
    targets.set(streamKey(id, msg), at);
    syncOrder();
  };

  /** the node's text was written under settings that are not the ones in use now */
  const otherSettings = (n: LoomNode) => !!n.settings && !sameSettings(n.settings, settingsNow());

  /** Lay the tree out around `anchor` (which stays put) and slide everything else into place. */
  const arrange = (nodes: Nodes, children: Kids, anchor: string, fresh: string[] = []): Nodes => {
    const s = get();
    const next = layoutTree(nodes, children, s.rootId, anchor, fresh);
    glide(s.nodes, next);
    return next;
  };

  /**
   * Add a child and make room for it. `pos` is where it was dropped, if it was: that picks its
   * place among its siblings, and if it's well away from there it stays where it was dropped.
   */
  const addChild = (parentId: string, forkAt: ForkAt | null, messages: Message[], pos?: { x: number; y: number }, anchor = parentId) => {
    const s = get();
    const id = uid('n');
    const sibs = s.children[parentId] ?? [];
    const right = pos ? sibs.findIndex((k) => !s.nodes[k].hidden && s.nodes[k].x > pos.x) : -1;
    const i = right < 0 ? sibs.length : right;
    const children = { ...s.children, [parentId]: [...sibs.slice(0, i), id, ...sibs.slice(i)], [id]: [] };
    let node: LoomNode = { id, parentId, forkAt, messages, x: 0, y: 0, hidden: false };
    if (pos) {
      const slot = layoutTree({ ...s.nodes, [id]: node }, children, s.rootId, anchor, [id])[id];
      const ox = pos.x - slot.x;
      const oy = pos.y - slot.y;
      if (Math.abs(ox) > NODE_W || Math.abs(oy) > NODE_H) node = { ...node, ox, oy };
    }
    set({ nodes: arrange({ ...s.nodes, [id]: node }, children, anchor, [id]), children, structure: bump() });
    return id;
  };

  /**
   * Split node `id` at (msg, offset). The node keeps everything before that point; a new child
   * takes the rest (and the children forked from the rest). Children forked exactly at the
   * split point stay on the node, now cut at its end. Chats on the node move to the new child.
   * The new child starts out on top of the node; adding the fork that follows lays them both out.
   */
  const splitNode = (id: string, msg: number, offset: number): string => {
    const s = get();
    const N = s.nodes[id];
    const m = N.messages[msg];
    const before: Message[] = [...N.messages.slice(0, msg), ...(offset > 0 ? [{ ...m, text: m.text.slice(0, offset) }] : [])];
    const partial = offset < m.text.length; // does the suffix start part-way through message `msg`?
    const after: Message[] = [...(partial ? [{ ...m, text: m.text.slice(offset) }] : []), ...N.messages.slice(msg + 1)];
    const sufId = uid('n');
    const nodes: Nodes = { ...s.nodes };
    nodes[id] = { ...N, messages: before };
    const prefixEnd = endOf(nodes[id]);
    const keep: string[] = [];
    const move: string[] = [];
    for (const c of s.children[id] ?? []) {
      const f = nodes[c].forkAt;
      if (!f) {
        keep.push(c);
        continue;
      }
      const isBefore = f.msg < msg || (f.msg === msg && f.offset < offset);
      const isAt = f.msg === msg && f.offset === offset;
      if (isBefore) keep.push(c);
      else if (isAt) {
        keep.push(c);
        nodes[c] = { ...nodes[c], forkAt: prefixEnd };
      } else {
        move.push(c);
        const fm = f.msg === msg ? { msg: 0, offset: f.offset - offset } : { msg: f.msg - msg - (partial ? 0 : 1), offset: f.offset };
        nodes[c] = { ...nodes[c], parentId: sufId, forkAt: fm };
      }
    }
    nodes[sufId] = { id: sufId, parentId: id, forkAt: prefixEnd, messages: after, x: N.x, y: N.y, hidden: false, settings: N.settings };
    const children = { ...s.children, [id]: [sufId, ...keep], [sufId]: move };
    // a chat standing on the whole node keeps seeing the whole text
    const tabs = s.tabs.map((t) => (t.headId === id ? { ...t, headId: sufId } : t));
    // a message still being written in the part that moved keeps getting its words
    const live = [...streams].map(([key, h]) => {
      const at = targets.get(key)!;
      if (at.id === id && (at.msg > msg || (at.msg === msg && partial))) {
        at.id = sufId;
        at.msg -= msg + (partial ? 0 : 1);
      }
      return [streamKey(at.id, at.msg), h, at] as const;
    });
    streams.clear();
    targets.clear();
    for (const [key, h, at] of live) {
      streams.set(key, h);
      targets.set(key, at);
    }
    set({ nodes, children, tabs, structure: s.structure + 1, streamOrder: [...streams.keys()] });
    return sufId;
  };

  /** the node to keep still when several go at once: the parent of the first one whose parent stays */
  const stayPut = (s: LoomState, going: string[], left: Nodes): string =>
    going.map((id) => s.nodes[id].parentId!).find((p) => pathTo(left, p)[0]?.id === s.rootId && pathTo(left, p).every((n) => !n.hidden)) ?? s.rootId;

  /** focus a tab: it shows in its window, and that window becomes the one you're in */
  const focusTab = (tabId: string) =>
    set((s) => {
      const w = s.windows.find((x) => x.tabIds.includes(tabId));
      if (!w) return {};
      const windows = s.windows.map((x) => (x.id === w.id ? { ...x, activeTabId: tabId } : x));
      return { windows, activeWindowId: w.id, activeTabId: tabId, structure: s.structure + 1 };
    });

  const setHead = (tabId: string, headId: string) => {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, headId } : t)), structure: s.structure + 1 }));
    focusTab(tabId);
  };

  const applyTabs = (tabs: Tab[], windows: Win[], activeWindowId: string | null) =>
    set((s) => ({ ...settleWindows(tabs, windows, activeWindowId), structure: s.structure + 1 }));

  /**
   * Open a new tab on a node: next to the current tab of the window you're in, or in a new window
   * (if fewer than MAX_WINDOWS are open; otherwise it falls back to a tab and says why).
   */
  const addTab = (headId: string, where: 'tab' | 'window' = 'tab'): string => {
    const s = get();
    const tab: Tab = { id: uid('t'), name: '', headId, color: s.colorCounter % THREAD_COLORS.length };
    let windows = s.windows;
    let into = s.windows.find((w) => w.id === s.activeWindowId) ?? s.windows[s.windows.length - 1];
    if (where === 'window' && s.windows.length >= MAX_WINDOWS) {
      s.showToast(`You can have ${MAX_WINDOWS} windows open at once, so this opened as a tab.`);
      where = 'tab';
    }
    if (where === 'window' || !into) {
      const w: Win = { id: uid('w'), tabIds: [tab.id], activeTabId: tab.id, width: WIN_W };
      const at = into ? s.windows.indexOf(into) + 1 : s.windows.length;
      windows = [...s.windows.slice(0, at), w, ...s.windows.slice(at)];
      into = w;
    } else {
      const i = into.tabIds.indexOf(into.activeTabId);
      const tabIds = [...into.tabIds.slice(0, i + 1), tab.id, ...into.tabIds.slice(i + 1)];
      windows = s.windows.map((w) => (w.id === into!.id ? { ...w, tabIds, activeTabId: tab.id } : w));
    }
    set({
      ...settleWindows([...s.tabs, tab], windows, into.id),
      tabCounter: s.tabCounter + 1,
      colorCounter: s.colorCounter + 1,
      sidebarFolded: false,
      structure: bump(),
    });
    return tab.id;
  };

  const loaded = load() ?? seed();
  const initial = { ...loaded, ...settleWindows(loaded.tabs, loaded.windows, loaded.activeWindowId) };

  return {
    ...initial,
    structure: 0,
    streamOrder: [],
    focusRequest: null,
    toast: null,
    past: [],
    future: [],

    commit() {
      set((s) => ({ past: [...s.past.slice(-199), snap()], future: [] }));
    },

    undo() {
      const s = get();
      const prev = s.past[s.past.length - 1];
      if (!prev) return;
      const now = snap();
      set({ past: s.past.slice(0, -1), future: [...s.future, now] });
      restore(prev);
    },

    redo() {
      const s = get();
      const next = s.future[s.future.length - 1];
      if (!next) return;
      const now = snap();
      set({ future: s.future.slice(0, -1), past: [...s.past, now] });
      restore(next);
    },

    forkGenerate(nodeId, opts = {}) {
      const N = get().nodes[nodeId];
      if (!N) return '';
      get().commit();
      if (N.isRoot) {
        // the root holds no text: a branch off it starts empty, for you to write
        const id = addChild(nodeId, null, [], opts.pos);
        get().openInChat(id, true);
        return id;
      }
      const id = addChild(nodeId, opts.at ?? endOf(N), [{ text: '', generating: true, by: 'model' }], opts.pos);
      startStream(id, 0);
      return id;
    },

    addSibling(nodeId) {
      const N = get().nodes[nodeId];
      if (!N || N.isRoot || !N.parentId || !N.messages.length) return;
      get().commit();
      const id = addChild(N.parentId, N.forkAt, [{ text: '', generating: true, by: 'model' }], undefined, nodeId);
      startStream(id, 0);
    },

    forkMany(nodeId, count) {
      if (get().nodes[nodeId]?.isRoot) count = 1;
      for (let i = 0; i < count; i++) get().forkGenerate(nodeId);
    },

    forkForWriting(nodeId, pos) {
      const N = get().nodes[nodeId];
      if (!N) return;
      get().commit();
      const id = addChild(nodeId, endOf(N), [], pos);
      get().openInChat(id, true);
    },

    forkAtPoint(tabId, nodeId, msg, offset, kind, count = 1) {
      get().keepTab(tabId);
      const N = get().nodes[nodeId];
      if (!N?.messages[msg]) return;
      if (N.messages[msg].generating) {
        get().showToast('Wait for the model to finish here (or stop it) before forking after it');
        return;
      }
      get().commit();
      let parent = nodeId;
      let at: ForkAt | null;
      const len = N.messages[msg].text.length;
      const atEnd = msg === N.messages.length - 1 && offset >= len;
      if (msg === 0 && offset <= 0 && N.parentId) {
        // forking at the node's first word: a sibling, cut from the parent where this node is
        parent = N.parentId;
        at = N.forkAt;
      } else if (atEnd) {
        at = endOf(N);
      } else {
        // forking inside the node: split it, so the text before the word becomes the parent
        // and the old continuation and the new fork are its two children
        splitNode(nodeId, msg, offset);
        at = endOf(get().nodes[nodeId]);
      }
      let id = '';
      for (let i = 0; i < (kind === 'generate' ? count : 1); i++) {
        id =
          kind === 'generate'
            ? addChild(parent, at, [{ text: '', generating: true, by: 'model' }], undefined, nodeId)
            : addChild(parent, at, [], undefined, nodeId);
        if (kind === 'generate') startStream(id, 0);
      }
      setHead(tabId, id);
      if (kind === 'write') set({ focusRequest: { tabId, n: Date.now() } });
    },

    sendMessage(tabId, text, auto = true) {
      const s = get();
      const tab = s.tabs.find((t) => t.id === tabId);
      const typed = text.replace(/\s+$/, '');
      if (!tab || !typed.trim()) return;
      const head = s.nodes[tab.headId] ?? s.nodes[s.rootId];
      if (head.messages.some((m) => m.generating)) return;
      s.commit();
      const reply: Message[] = auto ? [{ text: '', generating: true, by: 'model' }] : [];
      let id = head.id;
      get().keepTab(tabId);
      if (head.isRoot) {
        // the root holds no text: the first words start a new node under it
        id = addChild(head.id, null, [{ text: typed.replace(/^\s+/, ''), by: 'you' }, ...reply]);
      } else {
        // (an empty run at the end, left by an older version, is dropped)
        const tail = head.messages[head.messages.length - 1];
        const base = tail && !tail.text ? head.messages.slice(0, -1) : head.messages;
        const last = base[base.length - 1];
        // what you type carries the text on: a space between two words, unless you start with your own
        const before = contextOf(s.nodes, head.id);
        const body = before && !/\s$/.test(before) && !/^\s/.test(typed) ? ` ${typed}` : typed;
        // your words straight after your own join that run; after the model's they are a run of their own
        const written: Message[] = last?.by === 'you' ? [...base.slice(0, -1), { ...last, text: last.text + body }] : [...base, { text: body, by: 'you' }];
        // a node holds text written under one set of settings: under other ones the model's part starts a new node
        const apart = auto && otherSettings(head);
        set((st) => ({ nodes: { ...st.nodes, [head.id]: { ...head, messages: apart ? written : [...written, ...reply] } }, structure: st.structure + 1 }));
        if (apart) id = addChild(head.id, endOf(get().nodes[head.id]), reply);
      }
      setHead(tabId, id);
      if (auto) startStream(id, get().nodes[id].messages.length - 1);
    },

    promptModel(tabId) {
      const s = get();
      const tab = s.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      const head = s.nodes[tab.headId] ?? s.nodes[s.rootId];
      if (head.messages.some((m) => m.generating)) return;
      s.commit();
      get().keepTab(tabId);
      const fresh: Message = { text: '', generating: true, by: 'model' };
      if (head.isRoot || otherSettings(head)) {
        // (text written under other settings than the node's: a new node)
        const id = addChild(head.id, head.isRoot ? null : endOf(head), [fresh]);
        setHead(tabId, id);
        startStream(id, 0);
        return;
      }
      // the model carries its own last run on; after your words it starts a run of its own
      const i = head.messages.length - 1;
      const messages: Message[] = i >= 0 && head.messages[i].by === 'model' ? head.messages.map((m, k) => (k === i ? { ...m, generating: true } : m)) : [...head.messages, fresh];
      set((st) => ({ nodes: { ...st.nodes, [head.id]: { ...head, messages } }, structure: st.structure + 1 }));
      startStream(head.id, messages.length - 1);
    },

    stopGenerating(tabId) {
      const s = get();
      const tab = s.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      for (const p of piecesFor(s.nodes, tab.headId)) {
        if (!p.generating) continue;
        streams.get(streamKey(p.nodeId, p.msg))?.cancel();
        endStream({ id: p.nodeId, msg: p.msg });
      }
    },

    deleteSubtree(id) {
      const s = get();
      const N = s.nodes[id];
      if (!N || !N.parentId) return;
      s.commit();
      const gone = new Set([id, ...descendants(s.children, id)]);
      const nodes: Nodes = {};
      const children: Kids = {};
      for (const [k, v] of Object.entries(s.nodes)) if (!gone.has(k)) nodes[k] = v;
      for (const [k, v] of Object.entries(s.children)) if (!gone.has(k)) children[k] = v;
      children[N.parentId] = children[N.parentId].filter((c) => c !== id);
      for (const [key, h] of streams) {
        if (gone.has(key.split(':')[0])) {
          h.cancel();
          dropStream(key);
        }
      }
      syncOrder();
      // chats that were on a deleted node close with it
      const tabs = s.tabs.filter((t) => !gone.has(t.headId));
      set({ nodes: arrange(nodes, children, N.parentId), children, ...settleWindows(tabs, s.windows, s.activeWindowId), structure: bump() });
    },

    hideNode(id) {
      const s = get();
      const N = s.nodes[id];
      if (!N || !N.parentId) return;
      s.commit();
      set({ nodes: arrange({ ...s.nodes, [id]: { ...N, hidden: true } }, s.children, N.parentId), structure: bump() });
    },

    showAllBelow(id) {
      const s = get();
      s.commit();
      const nodes = { ...s.nodes };
      const back = descendants(s.children, id);
      for (const d of back) if (nodes[d].hidden) nodes[d] = { ...nodes[d], hidden: false };
      set({ nodes: arrange(nodes, s.children, id, back), structure: bump() });
    },

    dragNodes(ids, from, dx, dy) {
      stopGlide();
      set((s) => {
        const nodes = { ...s.nodes };
        const { tops, all } = dragGroup(from, s.children, s.rootId, ids);
        for (const id of all) if (nodes[id]) nodes[id] = { ...nodes[id], x: from[id].x + dx, y: from[id].y + dy };
        for (const id of tops) if (nodes[id]) nodes[id] = { ...nodes[id], ox: (from[id].ox ?? 0) + (from[id].nudge ?? 0) + dx, oy: (from[id].oy ?? 0) + dy, nudge: 0 };
        return { nodes, structure: s.structure + 1 };
      });
    },

    deleteNodes(ids) {
      const s = get();
      const roots = ids.filter((id) => s.nodes[id] && !s.nodes[id].isRoot);
      if (!roots.length) return;
      s.commit();
      const gone = new Set<string>();
      for (const id of roots) {
        gone.add(id);
        for (const d of descendants(s.children, id)) gone.add(d);
      }
      const nodes: Nodes = {};
      const children: Kids = {};
      for (const [k, v] of Object.entries(s.nodes)) if (!gone.has(k)) nodes[k] = v;
      for (const [k, v] of Object.entries(s.children)) if (!gone.has(k)) children[k] = v.filter((c) => !gone.has(c));
      for (const [key, h] of streams) {
        if (gone.has(key.split(':')[0])) {
          h.cancel();
          dropStream(key);
        }
      }
      syncOrder();
      const tabs = s.tabs.filter((t) => !gone.has(t.headId));
      const anchor = stayPut(s, roots, nodes);
      set({ nodes: arrange(nodes, children, anchor), children, ...settleWindows(tabs, s.windows, s.activeWindowId), structure: bump() });
    },

    hideNodes(ids) {
      const s = get();
      const hide = ids.filter((id) => s.nodes[id] && !s.nodes[id].isRoot);
      if (!hide.length) return;
      s.commit();
      const nodes = { ...s.nodes };
      for (const id of hide) nodes[id] = { ...nodes[id], hidden: true };
      set({ nodes: arrange(nodes, s.children, stayPut(s, hide, nodes)), structure: bump() });
    },

    tidy() {
      const s = get();
      s.commit();
      const head = s.tabs.find((t) => t.id === s.activeTabId)?.headId ?? s.rootId;
      set({ nodes: arrange(clearOffsets(s.nodes), s.children, head), structure: bump() });
    },

    openInChat(id, focusInput) {
      const s = get();
      // prefer a tab already on this node: the showing one, else any
      const shown = new Set(visibleTabs(s).map((t) => t.id));
      const existing = s.tabs.find((t) => t.headId === id && shown.has(t.id)) ?? s.tabs.find((t) => t.headId === id);
      let tabId: string;
      if (existing) {
        tabId = existing.id;
        focusTab(tabId);
        set({ sidebarFolded: false });
      } else tabId = addTab(id);
      if (focusInput) set({ focusRequest: { tabId, n: Date.now() } });
    },

    previewNode(id) {
      const s = get();
      if (!s.nodes[id] || s.nodes[id].isRoot) return;
      const existing = s.tabs.find((t) => t.headId === id);
      if (existing) {
        focusTab(existing.id);
        set({ sidebarFolded: false });
        return;
      }
      const preview = s.tabs.find((t) => t.preview);
      if (preview) {
        setHead(preview.id, id);
        set((st) => ({ tabs: st.tabs.map((t) => (t.id === preview.id ? { ...t, name: '' } : t)), sidebarFolded: false }));
        focusTab(preview.id);
        return;
      }
      const tabId = addTab(id);
      set((st) => ({ tabs: st.tabs.map((t) => (t.id === tabId ? { ...t, preview: true } : t)) }));
    },

    keepTab(tabId) {
      if (get().tabs.some((t) => t.id === tabId && t.preview)) set((st) => ({ tabs: st.tabs.map((t) => (t.id === tabId ? { ...t, preview: false } : t)) }));
    },

    openNodeIn(id, where) {
      const s = get();
      if (!s.nodes[id]) return;
      const existing = s.tabs.find((t) => t.headId === id);
      if (existing?.preview) get().keepTab(existing.id);
      if (!existing) {
        addTab(id, where);
        return;
      }
      // already open: in a new window means moving its tab there, otherwise just show it
      const w = s.windows.find((x) => x.tabIds.includes(existing.id));
      if (where === 'window' && w && w.tabIds.length > 1 && s.windows.length < MAX_WINDOWS) get().moveTab(existing.id, 'new');
      else focusTab(existing.id);
      set({ sidebarFolded: false });
    },

    newTab() {
      const id = addTab(get().rootId);
      set({ focusRequest: { tabId: id, n: Date.now() } });
    },

    closeTab(id) {
      const s = get();
      // like a browser: the tab to the right takes its place, else the one to the left
      const windows = s.windows.map((w) => {
        if (!w.tabIds.includes(id)) return w;
        const i = w.tabIds.indexOf(id);
        const tabIds = w.tabIds.filter((t) => t !== id);
        const next = w.activeTabId === id ? (tabIds[i] ?? tabIds[i - 1]) : w.activeTabId;
        return { ...w, tabIds, activeTabId: next };
      });
      applyTabs(s.tabs.filter((t) => t.id !== id), windows, s.activeWindowId);
    },

    closeTabsToRight(id) {
      const s = get();
      const w = s.windows.find((x) => x.tabIds.includes(id));
      if (!w) return;
      const keep = w.tabIds.slice(0, w.tabIds.indexOf(id) + 1);
      const drop = new Set(w.tabIds.filter((t) => !keep.includes(t)));
      const windows = s.windows.map((x) => (x.id === w.id ? { ...x, tabIds: keep, activeTabId: keep.includes(x.activeTabId) ? x.activeTabId : id } : x));
      applyTabs(s.tabs.filter((t) => !drop.has(t.id)), windows, w.id);
    },

    closeWindow(id) {
      const s = get();
      const w = s.windows.find((x) => x.id === id);
      if (!w) return;
      const drop = new Set(w.tabIds);
      const i = s.windows.indexOf(w);
      const rest = s.windows.filter((x) => x.id !== id);
      const nextActive = s.activeWindowId === id ? (rest[i] ?? rest[i - 1])?.id ?? null : s.activeWindowId;
      applyTabs(s.tabs.filter((t) => !drop.has(t.id)), rest, nextActive);
    },

    moveTab(tabId, to) {
      const s = get();
      const from = s.windows.find((x) => x.tabIds.includes(tabId));
      if (!from) return;
      if (to === 'new') {
        if (from.tabIds.length === 1) return; // it is already a window of its own
        if (s.windows.length >= MAX_WINDOWS) {
          s.showToast(`You can have ${MAX_WINDOWS} windows open at once.`);
          return;
        }
        const w: Win = { id: uid('w'), tabIds: [tabId], activeTabId: tabId, width: WIN_W };
        const windows = s.windows.map((x) => (x.id === from.id ? { ...x, tabIds: x.tabIds.filter((t) => t !== tabId), activeTabId: x.activeTabId === tabId ? '' : x.activeTabId } : x));
        const at = windows.findIndex((x) => x.id === from.id) + 1;
        applyTabs(s.tabs, [...windows.slice(0, at), w, ...windows.slice(at)], w.id);
        return;
      }
      const target = s.windows.find((x) => x.id === to.windowId);
      if (!target) return;
      let windows = s.windows.map((x) => (x.id === from.id ? { ...x, tabIds: x.tabIds.filter((t) => t !== tabId), activeTabId: x.activeTabId === tabId && x.id !== target.id ? '' : x.activeTabId } : x));
      windows = windows.map((x) => {
        if (x.id !== target.id) return x;
        const index = Math.max(0, Math.min(to.index, x.tabIds.length));
        return { ...x, tabIds: [...x.tabIds.slice(0, index), tabId, ...x.tabIds.slice(index)], activeTabId: tabId };
      });
      applyTabs(s.tabs, windows, target.id);
    },

    setActiveTab(id) {
      const s = get();
      const w = s.windows.find((x) => x.tabIds.includes(id));
      if (s.activeTabId !== id || w?.activeTabId !== id) focusTab(id);
    },

    resizeWindow(id, width) {
      set((s) => ({ windows: s.windows.map((w) => (w.id === id ? { ...w, width } : w)) }));
    },

    renameTab(id, name) {
      set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, name: name.trim() } : t)) }));
    },

    toggleSidebar() {
      set((s) => ({ sidebarFolded: !s.sidebarFolded }));
    },

    goToNode(tabId, nodeId) {
      const s = get();
      if (!s.nodes[nodeId]) return;
      // a node never has two tabs: if another tab already shows it, switch to that one
      const other = s.tabs.find((t) => t.headId === nodeId && t.id !== tabId);
      if (other) focusTab(other.id);
      else setHead(tabId, nodeId);
    },

    showToast(text) {
      set({ toast: { text, n: Date.now() } });
    },

    reset() {
      for (const h of streams.values()) h.cancel();
      streams.clear();
      targets.clear();
      try {
        localStorage.removeItem(SAVE_KEY);
      } catch {
        /* storage unavailable */
      }
      stopGlide();
      set({ ...seed(), past: [], future: [], streamOrder: [], structure: get().structure + 1 });
    },
  };
});

// debounced save
let saveTimer: number | undefined;
useLoom.subscribe((s) => {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      const { nodes, children, rootId, tabs, windows, activeWindowId, activeTabId, sidebarFolded, tabCounter, colorCounter } = s;
      const blob = JSON.stringify({ nodes, children, rootId, tabs, windows, activeWindowId, activeTabId, sidebarFolded, tabCounter, colorCounter, layout: LAYOUT });
      localStorage.setItem(SAVE_KEY, blob);
      // and to the server, a moment after the last change (not while a reply is still being written)
      if (!Object.values(nodes).some((n) => n.messages.some((m) => m.generating))) treeChanged(blob);
    } catch {
      /* storage unavailable */
    }
  }, 500);
});

setSay((text) => useLoom.getState().showToast(text));

// ---------- small UI store (transient, high-frequency) ----------

interface UiState {
  /** x/y: the cursor position (viewport) the menu or tooltip opens next to */
  menu: { nodeId: string; x: number; y: number } | null;
  /** the little menu of what a node's text was written under */
  settingsMenu: { nodeId: string; x: number; y: number } | null;
  hover: { nodeId: string; x: number; y: number } | null;
  forkDrag: { fromId: string; x: number; y: number } | null;
  /** canvas tool: the arrow selects and moves nodes, the hand only pans */
  tool: 'select' | 'hand';
  /** holding space switches to the hand for as long as it's held */
  spaceHand: boolean;
  /** a node hovered from somewhere else (a branch box in the chat): it shows the canvas hover outline */
  linkHover: string | null;
  /** the nodes picked with the arrow tool */
  selection: string[];
  /** a box being dragged out with the arrow tool, in canvas-element pixels */
  marquee: { x0: number; y0: number; x1: number; y1: number } | null;
  /** a tab being dragged, and where it would land */
  tabDrag: {
    tabId: string;
    x: number;
    y: number;
    target: { windowId: string; index: number } | 'new' | 'blocked' | null;
  } | null;
  set(p: Partial<Omit<UiState, 'set'>>): void;
}

export const useUi = create<UiState>()((set) => ({
  menu: null,
  settingsMenu: null,
  hover: null,
  forkDrag: null,
  tabDrag: null,
  tool: 'select',
  spaceHand: false,
  selection: [],
  marquee: null,
  linkHover: null,
  set: (p) => set(p),
}));

// with ?debug in the URL, expose the stores for automated checks
if (typeof window !== 'undefined' && window.location.search.includes('debug')) {
  (window as unknown as { __loomUi: typeof useUi }).__loomUi = useUi;
  (window as unknown as { __loom: typeof useLoom }).__loom = useLoom;
}
