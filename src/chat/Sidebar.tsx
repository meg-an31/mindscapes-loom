import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { MAX_WINDOWS, colorOf, divergingToken, pathTo, piecesFor, useLoom, useUi, type Piece, type Tab, type Win } from '../store';
import { useIsMobile } from '../useIsMobile';
import { tokenize } from '../text';
import { SidebarToggle } from '../Chrome';
import { TOOLTIP_DELAY_MS, TOOLTIP_GAP, useNearCursor } from '../floating';
import { Flyout } from '../Flyout';
import { forkMarks, markKey, type Branch } from './forkMarks';
import { useChatPrefs } from './prefs';
import {
  DOSE_MODES,
  LAYER_BANDS,
  REPEATS,
  STOPS,
  TEMPERATURES,
  TOKEN_COUNTS,
  activeTraitItems,
  availableLayerBands,
  defaultDialStrength,
  dialSteps,
  doseModeLabel,
  layerBandLabel,
  removeDial,
  replaceDial,
  setDialStrength,
  setTraitWeight,
  stepTraitWeight,
  stopWords,
  tokensWords,
  useGen,
} from '../settings';
import { captureContrastiveTrait, captureJppTrait, captureTrait, deleteTrait, useApi, type ApiError, type CaptureStyle, type JppPullback, type LayerBand, type SavedTrait } from '../api';
import { getCachedGhostTable, ghostLensForModel, loadGhostTable, queryGhostWords, type GhostTable } from '../ghostWords';
import robotLines from '../assets/robot-lines.png';

const MIN_W = 240;
/** the chat options menu's width (.chat-menu) */
const CHAT_MENU_W = 276;
const MAX_W = 720;

/** how many other branches split at a point of the chat, by `markKey` (see forkMarks) */
type ForkCounts = Map<string, number>;

/**
 * The conversation as one text: the pieces on the path, one after another, whatever nodes they sit
 * in. A piece with no words is not drawn, unless the model is about to write there.
 */
function useConversation(headId: string) {
  const nodes = useLoom((s) => s.nodes);
  const children = useLoom((s) => s.children);
  return useMemo(() => {
    const pieces = piecesFor(nodes, headId).filter((p) => p.text || p.generating);
    const { counts: forks, kids: forkKids } = forkMarks(pathTo(nodes, headId), nodes, children, pieces);
    return { pieces, forks, forkKids };
  }, [nodes, children, headId]);
}

/** A place in the tree that the chat can fork at. */
interface TreePoint {
  nodeId: string;
  msg: number;
  offset: number;
}

/**
 * The space above the text and below it is a point of the text too: a thin line shows there under
 * the mouse, and a click opens the fork menu. The line stays, with a count, where other branches
 * already part. `quiet`: those branches are listed right there (the tree under the end of the
 * text), so the line is not lit for them a second time.
 */
function Gap({ at, top, branches, quiet }: { at: TreePoint; top?: boolean; branches: number; quiet?: boolean }) {
  const lit = branches > 0 && !quiet;
  return (
    <button
      type="button"
      className={`gap${lit ? ' loomed' : ''}`}
      data-n={at.nodeId}
      data-m={at.msg}
      data-o={at.offset}
      data-top={top || undefined}
      data-b={branches || undefined}
      data-tip="click to fork here"
      aria-label={`fork here${branches ? ` (${branches} branch${branches > 1 ? 'es' : ''} already split here)` : ''}`}
    >
      {lit && <span className="gap-n">{branches}</span>}
    </button>
  );
}

/**
 * The robot with a speech bubble, at the end of the text: the model carries the text on from there.
 * It always takes its room and only shows under the mouse, so nothing moves when it appears.
 */
function RobotButton({ tabId, off }: { tabId: string; off: boolean }) {
  const tip = 'click to let the model carry the text on';
  return (
    <button
      type="button"
      className="robot-btn"
      data-tip={tip}
      aria-label={tip}
      disabled={off}
      onClick={(e) => {
        e.stopPropagation();
        useLoom.getState().promptModel(tabId);
      }}
    >
      <span className="robot-ico" style={{ maskImage: `url(${robotLines})`, WebkitMaskImage: `url(${robotLines})` }} />
      {/* drawn as thin as the robot's own lines */}
      <svg className="robot-says" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
        <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" fill="none" stroke="currentColor" strokeWidth="0.9" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/** The text itself, straight on the page: your words in your font, the model's in its own. */
const TextView = memo(function TextView({ pieces, forks, waiting, tail }: { pieces: Piece[]; forks: ForkCounts; waiting?: string; tail?: ReactNode }) {
  const generating = pieces.some((p) => p.generating);
  return (
    <p className="doc">
      {pieces.map((p) => {
        const base = `${p.nodeId}:${p.msg}:`;
        return tokenize(p.text).map((tok) => {
          if (tok.space) return tok.text;
          // a word is underlined where another branch parts there
          const n = forks.get(base + tok.offset) ?? 0;
          return (
            <span
              key={`${base}${tok.offset}`}
              className={`tok ${p.by === 'you' ? 'by-you' : 'by-model'}${n ? ' loomed' : ''}`}
              data-n={p.nodeId}
              data-m={p.msg}
              data-o={tok.offset}
              data-b={n || undefined}
            >
              {tok.text}
            </span>
          );
        });
      })}
      {generating && (waiting ? <span className="waiting">{waiting}</span> : <span className="caret" aria-hidden="true" />)}
      {tail}
    </p>
  );
});

const NO_KIDS = '';
const FORK_PREVIEW_CHARS = 55;

function forkSnippet(raw: string, max = FORK_PREVIEW_CHARS): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/**
 * The branches that carry on from the end of the conversation, Reddit-thread style: a line drops
 * from the end of the text and runs along a horizontally scrolling row of boxes, one per branch.
 * Each box lists that branch's next tokens top to bottom, up to a few past the first token where
 * the branches stop agreeing (not highlighted: in the chat, the highlight means "branches split
 * here", which these words aren't). Click a box to go to that branch.
 */
/**
 * Hovering something in the chat that stands for a node outlines that node on the canvas. The
 * outline is cleared on mouse-leave and also when the thing disappears under the mouse (a tab
 * closed with its ×, a list row picked), which never fires mouse-leave.
 */
function useLinkHover(id: string) {
  const over = useRef(false);
  useEffect(
    () => () => {
      if (over.current && useUi.getState().linkHover === id) useUi.getState().set({ linkHover: null });
      over.current = false;
    },
    [id],
  );
  return {
    onMouseEnter: () => {
      over.current = true;
      useUi.getState().set({ linkHover: id });
    },
    onMouseLeave: () => {
      over.current = false;
      if (useUi.getState().linkHover === id) useUi.getState().set({ linkHover: null });
    },
  };
}

function ForkItemMenu({ x, y, onDelete, onClose }: { x: number; y: number; onDelete: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as globalThis.Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose]);
  const { style } = useNearCursor(ref, x, y);
  return (
    <div className="node-menu" style={style} ref={ref} role="menu">
      <button
        type="button"
        className="danger"
        role="menuitem"
        onClick={() => {
          onDelete();
          onClose();
        }}
      >
        delete this fork
      </button>
    </div>
  );
}

function ForkTree({ kids, onPick }: { kids: string[]; onPick: (id: string) => void }) {
  const nodes = useLoom((s) => s.nodes);
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null);
  const lists = kids.map((id) => {
    const n = nodes[id];
    const text = (n?.messages.map((m) => m.text).join(' ') ?? '').trim();
    return {
      id,
      by: n?.messages.find((m) => m.text)?.by,
      snippet: forkSnippet(text),
      generating: !!n?.messages.some((m) => m.generating),
    };
  });
  const kidsKey = kids.join(',');
  useEffect(() => {
    setCtx(null);
  }, [kidsKey]);
  useEffect(
    () => () => {
      const h = useUi.getState().linkHover;
      if (h && kidsKey.split(',').includes(h)) useUi.getState().set({ linkHover: null });
    },
    [kidsKey],
  );
  return (
    <div className="fork-tree">
      <div className="fork-head" aria-label={`${kids.length} fork${kids.length > 1 ? 's' : ''} from here`}>
        <span className="fork-count">{kids.length}</span>
        <svg className="fork-logo" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
          <circle cx="4.5" cy="3.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="11.5" cy="3.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="8" cy="12.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M4.5 5.1v1.4c0 1.6 3.5 1.7 3.5 3.4v1M11.5 5.1v1.4c0 1.6-3.5 1.7-3.5 3.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      </div>
      <div className="fork-list" role="list" aria-label={`${kids.length} branch${kids.length > 1 ? 'es' : ''} continue from here`}>
        {lists.map((l) => (
          <div key={l.id} className="fork-item" role="listitem">
            <button
              type="button"
              className={`fork-box ${l.by ? `by-${l.by}` : 'empty'}`}
              onClick={() => {
                useUi.getState().set({ linkHover: null });
                onPick(l.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCtx({ id: l.id, x: e.clientX, y: e.clientY });
              }}
              onMouseEnter={() => useUi.getState().set({ linkHover: l.id })}
              onMouseLeave={() => useUi.getState().linkHover === l.id && useUi.getState().set({ linkHover: null })}
              title="click to open · right-click to delete"
            >
              {l.snippet ? (
                <span className="fork-snippet">{l.snippet}</span>
              ) : (
                <span className="fork-snippet muted">{l.generating ? 'weaving…' : 'empty'}</span>
              )}
            </button>
          </div>
        ))}
      </div>
      {ctx && (
        <ForkItemMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          onDelete={() => {
            if (useUi.getState().linkHover === ctx.id) useUi.getState().set({ linkHover: null });
            useLoom.getState().deleteSubtree(ctx.id);
          }}
        />
      )}
    </div>
  );
}

function TokTip({ x, y, branches, text }: { x: number; y: number; branches: number; text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { style } = useNearCursor(ref, x, y, TOOLTIP_GAP);
  return (
    <div className="tok-tip" style={style} ref={ref} role="tooltip">
      {text}
      {branches > 0 && (
        <span className="tok-tip-sub">
          {branches} branch{branches > 1 ? 'es' : ''} already split here
        </span>
      )}
    </div>
  );
}

/** The menu a clicked word or gap opens: view the forks that already split there, or make a new one. */
function ForkMenu({
  x,
  y,
  forks,
  onClose,
  onFork,
  onPick,
  onOpen,
}: {
  x: number;
  y: number;
  forks: Branch[];
  /** open the node this point belongs to in a new tab or window */
  onOpen: (where: 'tab' | 'window') => void;
  onClose: () => void;
  onFork: (kind: 'generate' | 'write', count: number) => void;
  onPick: (nodeId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<'view' | 'new' | null>(null);
  const viewRow = useRef<HTMLDivElement>(null);
  const newRow = useRef<HTMLDivElement>(null);
  const nodes = useLoom((s) => s.nodes);
  const mobile = useIsMobile();
  const windowsFull = useLoom((s) => s.windows.length >= MAX_WINDOWS);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as globalThis.Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose]);
  const place = useNearCursor(ref, x, y);
  const label = ({ id, from }: Branch) => {
    const n = nodes[id];
    const ms = n?.messages ?? [];
    // a node's own text after the point: only what comes after it
    const texts = from ? [ms[from.msg]?.text.slice(from.offset) ?? '', ...ms.slice(from.msg + 1).map((m) => m.text)] : ms.map((m) => m.text);
    const t = texts.join(' ').trim().split(/\s+/).slice(0, 6).join(' ');
    if (t) return `${t}…`;
    return ms.some((m) => m.generating) ? '(the model is writing it)' : '(empty: you write it)';
  };
  const act = (fn: () => void) => () => {
    fn();
    onClose();
  };
  const list = forks.map((b) => (
    <button key={`${b.id}${b.from ? ':rest' : ''}`} role="menuitem" className="fork-pick" onClick={act(() => onPick(b.id))}>
      {label(b)}
    </button>
  ));
  return (
    <div className={`node-menu${place.subClass}`} style={place.style} ref={ref} role="menu" onClick={(e) => e.stopPropagation()}>
      <div className="has-sub" ref={viewRow} onPointerEnter={(e) => e.pointerType === 'mouse' && forks.length && setSub('view')} onPointerLeave={(e) => e.pointerType === 'mouse' && setSub(null)}>
        <button role="menuitem" disabled={!forks.length} aria-haspopup="menu" onClick={() => forks.length && setSub('view')}>
          view forks here <span className="chev">›</span>
        </button>
        {sub === 'view' && forks.length > 0 && <Flyout anchor={viewRow}>{list}</Flyout>}
      </div>
      {/* the same choices as "fork from here" on a canvas node, made at this point */}
      <div className="has-sub" ref={newRow} onPointerEnter={(e) => e.pointerType === 'mouse' && setSub('new')} onPointerLeave={(e) => e.pointerType === 'mouse' && setSub(null)}>
        <button role="menuitem" aria-haspopup="menu" onClick={() => setSub('new')}>
          new fork here <span className="chev">›</span>
        </button>
        {sub === 'new' && (
          <Flyout anchor={newRow}>
            <button role="menuitem" onClick={act(() => onFork('generate', 1))}>
              generate 1 branch
            </button>
            <button role="menuitem" onClick={act(() => onFork('generate', 3))}>
              generate 3 branches
            </button>
            <button role="menuitem" onClick={act(() => onFork('write', 1))}>
              write it yourself
            </button>
          </Flyout>
        )}
      </div>
      <button role="menuitem" onClick={act(() => onOpen('tab'))}>
        open in new tab
      </button>
      {!mobile && (
        <button
          role="menuitem"
          disabled={windowsFull}
          title={windowsFull ? `${MAX_WINDOWS} windows are already open` : undefined}
          onClick={act(() => onOpen('window'))}
        >
          open in new window
        </button>
      )}
    </div>
  );
}

function Messages({ tab }: { tab: Tab }) {
  const { pieces, forks, forkKids } = useConversation(tab.headId);
  // only the branches that carry on from the very end of the conversation get the tree
  const endKids = useLoom((s) => {
    const head = s.nodes[tab.headId];
    if (!head || head.messages.some((m) => m.generating)) return NO_KIDS;
    const kids = (s.children[head.id] ?? []).filter((c) => {
      const f = s.nodes[c]?.forkAt;
      const last = head.messages.length - 1;
      return !!f && (head.messages.length === 0 || (f.msg === last && f.offset >= head.messages[last].text.length));
    });
    return kids.length ? kids.join(',') : NO_KIDS;
  }).split(',').filter(Boolean);
  // why a reply that was asked for has no words yet (the engine sleeps when nobody uses it; a busy one has a line)
  const holdup = useApi((a) => (a.holdup === 'waking' ? 'the engine is waking up…' : a.holdup === 'queued' ? 'in line for the engine…' : ''));
  const busy = useLoom((s) => !!s.nodes[tab.headId]?.messages.some((m) => m.generating));
  const menuOpenedAt = useRef(0);
  const [menu, setMenu] = useState<(TreePoint & { x: number; y: number; top: boolean; word: boolean }) | null>(null);
  const forkAtPoint = useLoom((s) => s.forkAtPoint);
  const ref = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ x: number; y: number; branches: number; text: string } | null>(null);
  const stick = useRef(true);
  /** where the chat last scrolled itself to: a scroll to there is not you looking around */
  const autoTop = useRef(-1);
  const tipTimer = useRef<number>();
  const tipFor = useRef<HTMLElement | null>(null);
  const cursor = useRef({ x: 0, y: 0 });
  const hideTip = () => {
    tipFor.current = null;
    window.clearTimeout(tipTimer.current);
    setTip(null);
  };
  const toEnd = () => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    autoTop.current = el.scrollTop;
  };
  const textLen = pieces.reduce((a, p) => a + p.text.length, 0);

  useLayoutEffect(() => {
    if (stick.current) toEnd();
  }, [textLen, pieces.length]);

  useEffect(() => {
    stick.current = true;
    toEnd();
  }, [tab.headId]);

  // what can be clicked: any word, and the gaps above and below the text
  const target = (e: React.SyntheticEvent) => (e.target as HTMLElement).closest<HTMLElement>('.gap, .tok');
  const tipTarget = (e: React.SyntheticEvent) => (e.target as HTMLElement).closest<HTMLElement>('[data-tip], .tok');
  const open = (e: React.MouseEvent, t: HTMLElement) => {
    hideTip();
    menuOpenedAt.current = performance.now();
    setMenu({ x: e.clientX, y: e.clientY, nodeId: t.dataset.n!, msg: Number(t.dataset.m), offset: Number(t.dataset.o), top: !!t.dataset.top, word: t.classList.contains('tok') });
  };

  return (
    <div
      className="msgs"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        // the chat following the text as it is written: menus and tips stay open
        if (Math.abs(el.scrollTop - autoTop.current) < 2) return;
        hideTip();
        // only a scroll you make closes the menu, not one caused by the click that opened it
        if (performance.now() - menuOpenedAt.current > 300) setMenu(null);
      }}
      onMouseMove={(e) => {
        cursor.current = { x: e.clientX, y: e.clientY };
      }}
      onMouseOver={(e) => {
        cursor.current = { x: e.clientX, y: e.clientY };
        const t = tipTarget(e);
        if (!t) {
          tipFor.current = null;
          window.clearTimeout(tipTimer.current);
          return setTip(null);
        }
        if (tipFor.current === t) return;
        tipFor.current = t;
        window.clearTimeout(tipTimer.current);
        setTip(null);
        tipTimer.current = window.setTimeout(() => {
          setTip({ ...cursor.current, branches: Number(t.dataset.b ?? 0), text: t.dataset.tip ?? 'click to fork at this word' });
        }, TOOLTIP_DELAY_MS);
      }}
      onMouseLeave={hideTip}
      onContextMenu={(e) => {
        const t = target(e);
        if (!t) return;
        e.preventDefault();
        open(e, t);
      }}
      onClick={(e) => {
        const t = target(e);
        if (t) open(e, t);
      }}
    >
      {pieces.length === 0 ? (
        <p className="msgs-empty">
          Nothing here yet. Write the first words below, or let the model start. <RobotButton tabId={tab.id} off={busy} />
        </p>
      ) : (
        (() => {
          const first = pieces[0];
          const last = pieces[pieces.length - 1];
          const live = pieces.find((p) => p.generating);
          const tree = endKids.length > 0;
          return (
            <>
              <Gap at={{ nodeId: first.nodeId, msg: first.msg, offset: 0 }} top branches={forks.get(markKey(first.nodeId, first.msg, 0, true)) ?? 0} />
              <TextView pieces={pieces} forks={forks} waiting={!!live && !live.text ? holdup : ''} tail={<RobotButton tabId={tab.id} off={busy} />} />
              {tree && <ForkTree kids={endKids} onPick={(id) => useLoom.getState().goToNode(tab.id, id)} />}
              {!last.generating && (
                <Gap at={{ nodeId: last.nodeId, msg: last.msg, offset: last.text.length }} branches={forks.get(markKey(last.nodeId, last.msg, last.text.length)) ?? 0} quiet={tree} />
              )}
            </>
          );
        })()
      )}
      {menu && (
        <ForkMenu
          x={menu.x}
          y={menu.y}
          forks={forkKids.get(markKey(menu.nodeId, menu.msg, menu.offset, menu.top)) ?? []}
          onClose={() => setMenu(null)}
          onFork={(kind, count) => forkAtPoint(tab.id, menu.nodeId, menu.msg, menu.offset, kind, count)}
          onPick={(id) => useLoom.getState().goToNode(tab.id, id)}
          onOpen={(where) => useLoom.getState().openNodeIn(menu.nodeId, where)}
        />
      )}
      {tip && !menu && <TokTip {...tip} />}
    </div>
  );
}

type Choice = [string, boolean, () => void, string?];

/** One row of the ⋮ menu: a name, the value in use, and a fly-out of the values to pick from. */
function SettingRow({
  label,
  value,
  choices,
  about,
  disabled,
  title,
  className,
  open,
  setOpen,
}: {
  label: string;
  value?: string;
  choices: Choice[];
  about?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
  open: boolean;
  setOpen: (o: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      className={`has-sub${className ? ` ${className}` : ''}`}
      ref={ref}
      onPointerEnter={(e) => e.pointerType === 'mouse' && !disabled && setOpen(true)}
      onPointerLeave={(e) => e.pointerType === 'mouse' && setOpen(false)}
    >
      <button type="button" role="menuitem" aria-haspopup="menu" disabled={disabled} title={title} onClick={() => !disabled && setOpen(true)}>
        <span>{label}</span>
        <span className="chat-menu-val">
          {value && <span className="chat-menu-val-text">{value}</span>} <span className="chev">›</span>
        </span>
      </button>
      {open && !disabled && (
        <Flyout anchor={ref}>
          {about && <div className="menu-about">{about}</div>}
          {choices.map(([name, on, pick, note]) => (
            <button
              key={name}
              type="button"
              role="menuitemradio"
              aria-checked={on}
              onClick={() => {
                pick();
                setOpen(false);
              }}
            >
              {note ? (
                <span className="menu-choice-text">
                  <span>{name}</span>
                  <small className="menu-note">{note}</small>
                </span>
              ) : (
                name
              )}
              {on && <span className="tick">✓</span>}
            </button>
          ))}
        </Flyout>
      )}
    </div>
  );
}

const TRAIT_COLOURS = ['#c488b4', '#86b89a', '#d8a96e', '#7fa8d4', '#d48682', '#a89bd8', '#9ec27b', '#d4b86a'];
const traitColour = (id: string) => TRAIT_COLOURS[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % TRAIT_COLOURS.length];
const fmtW = (w: number) => (w > 0 ? `+${w}` : String(w));

const parseExampleLines = (raw: string) =>
  raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

const parseWordList = (raw: string) =>
  raw
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const appendWordToRaw = (raw: string, word: string): string => {
  const existing = parseWordList(raw);
  if (existing.some((w) => w.toLowerCase() === word.toLowerCase())) return raw;
  return existing.length ? `${existing.join(', ')}, ${word}` : word;
};

/** Live J-lens Ghost Words tag tray attached to the bottom of the word-steering input. */
function GhostWordsTray({
  posWords,
  negWords,
  model,
  disabled,
  canAddPos,
  canAddNeg,
  onAddPos,
  onAddNeg,
}: {
  posWords: string[];
  negWords: string[];
  model: string;
  disabled: boolean;
  canAddPos: boolean;
  canAddNeg: boolean;
  onAddPos: (word: string) => void;
  onAddNeg: (word: string) => void;
}) {
  const lens = ghostLensForModel(model);
  const [table, setTable] = useState<GhostTable | null>(() => getCachedGhostTable(lens.key));
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const cached = getCachedGhostTable(lens.key);
    if (cached) {
      setTable(cached);
      setLoading(false);
      return;
    }
    let alive = true;
    setTable(null);
    setLoading(true);
    loadGhostTable(lens.key)
      .then((t) => {
        if (alive) setTable(t);
      })
      .catch(() => {
        /* preview is optional; fail silently if offline or asset unavailable */
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [lens.key]);

  const result = useMemo(() => {
    if (!table || posWords.length === 0) return null;
    return queryGhostWords(table, posWords, negWords, 'inv_s100', 8, true);
  }, [table, posWords, negWords]);

  if (posWords.length === 0) return null;

  if (!table) {
    return loading ? (
      <div className="ghost-tray">
        <div className="ghost-head">
          <span>ghost words</span>
          <span>loading…</span>
        </div>
      </div>
    ) : null;
  }

  if (!result || result.words.length === 0) return null;

  return (
    <div className="ghost-tray" aria-label="Predicted J-lens ghost words">
      <div className="ghost-head">
        <span title="Top words predicted to get boosted by the regularised-inverse J-lens, computed live without running the GPU">
          ghost words
        </span>
        {!lens.exact && <span className="ghost-model-note">{lens.label} lens</span>}
      </div>
      <div className="ghost-tags">
        {result.words.map((w) => (
          <span key={w} className="ghost-tag">
            <button
              type="button"
              className="ghost-tag-add"
              disabled={disabled || !canAddPos}
              title={`Add "${w}" to toward (+) steering words`}
              onClick={() => onAddPos(w)}
            >
              <span>{w}</span>
              <span className="ghost-plus" aria-hidden="true">+</span>
            </button>
            <button
              type="button"
              className="ghost-tag-ban"
              disabled={disabled || !canAddNeg}
              title={`Push away from "${w}" (add to away − words)`}
              aria-label={`Exclude ${w}`}
              onClick={() => onAddNeg(w)}
            >
              −
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}

/** Streamlined J-lens & custom trait steering flyout inside the ⋮ menu. */
function TraitsPanel() {
  const gen = useGen();
  const engine = useApi((a) => a.engine);
  const model = useApi((a) => a.model);
  const cap = useApi((a) => a.traitsCap);
  const canContrastive = useApi((a) => a.capabilities.includes('contrastive_capture'));
  const canFewshot = useApi((a) => a.capabilities.includes('fewshot_capture'));
  const canJpp = useApi((a) => a.capabilities.includes('jpp_capture') || !!a.traitsCap?.jpp);
  const canJppPullback = useApi(
    (a) => a.capabilities.includes('jpp_pullback') || (a.traitsCap?.jpp_pullbacks?.length ?? 0) > 1,
  );
  const canTraitLayers = useApi((a) => a.capabilities.includes('trait_layers'));
  const canTraitDose = useApi((a) => a.capabilities.includes('trait_dose_mode'));
  const traits = useApi((a) => a.traits);
  const maxSaved = useApi((a) => a.maxSavedTraits);
  const dials = useApi((a) => a.dials);
  const maxSteer = useApi((a) => a.maxSteer);
  const [capMode, setCapMode] = useState<'words' | 'prompt' | 'examples'>('words');
  const [draft, setDraft] = useState('');
  const [exName, setExName] = useState('');
  const [posText, setPosText] = useState('');
  const [negText, setNegText] = useState('');
  const [jppName, setJppName] = useState('');
  const [posWordsRaw, setPosWordsRaw] = useState('');
  const [negWordsRaw, setNegWordsRaw] = useState('');
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ name: string; samples: string[] } | null>(null);

  if (!cap || (!cap.capture && !cap.jpp)) return null;

  const effectiveMode: 'words' | 'prompt' | 'examples' =
    capMode === 'words' && canJpp
      ? 'words'
      : capMode === 'examples' && canContrastive
        ? 'examples'
        : capMode === 'prompt' && cap.capture
          ? 'prompt'
          : canJpp
            ? 'words'
            : cap.capture
              ? 'prompt'
              : 'examples';

  const availTraits = traits.filter((t) => !model || t.model === model);
  const otherModelCount = traits.length - availTraits.length;
  const active = activeTraitItems(gen.traitMix);
  const activeCount = Object.keys(active).length;
  const activeDialCount = Object.keys(gen.dials).filter((id) => gen.dials[id] && dials.some((d) => d.id === id)).length;
  const slotsFull = activeCount === 0 && activeDialCount >= maxSteer;
  const mixFull = activeCount >= cap.max_active;
  const atLimit = traits.length >= maxSaved;

  const OURS_START_W = Math.min(1.6, cap.max);
  const isOldTranspose = (t: SavedTrait) => t.jpp_pullback === 'transpose' || t.name.endsWith(' (plain J^T)');

  const captureStyles: CaptureStyle[] = cap.capture_styles?.length ? cap.capture_styles : canFewshot ? ['fewshot', 'interview'] : [];
  const capStyle: CaptureStyle = captureStyles.includes(gen.captureStyle) ? gen.captureStyle : captureStyles[0] ?? 'fewshot';
  const posLines = parseExampleLines(posText);
  const negLines = parseExampleLines(negText);
  const posWords = parseWordList(posWordsRaw);
  const negWords = parseWordList(negWordsRaw);

  const activateCreated = (id: string, startW?: number) => {
    const curActive = Object.keys(activeTraitItems(useGen.getState().traitMix)).length;
    const canActivate = curActive < cap.max_active && (curActive > 0 || activeDialCount < maxSteer);
    if (canActivate) {
      const w = Math.min(startW ?? 1, cap.max);
      if (w > 0) useGen.getState().set({ traitMix: setTraitWeight(useGen.getState().traitMix, id, w, cap.min, cap.max) });
    }
  };

  const handleCaptureErr = (e: unknown) => {
    const err = e as ApiError;
    if (err.code === 'trait_limit') setError(`limit reached (${err.more.most ?? maxSaved}) — delete one first`);
    else if (err.code === 'busy') setError('engine busy — wait a moment and try again');
    else setError(err.message || 'capture failed');
  };

  const submitCapture = async () => {
    if (busy) return;
    if (atLimit) {
      setError(`limit reached (${maxSaved}/${maxSaved}) — delete one first`);
      return;
    }
    if (effectiveMode === 'examples') {
      if (!posLines.length || !negLines.length) return;
      if (posLines.length > 8 || negLines.length > 8) {
        setError('at most 8 lines on each side');
        return;
      }
      if (posLines.some((s) => s.length > cap.prompt_chars) || negLines.some((s) => s.length > cap.prompt_chars)) {
        setError(`each line can be at most ${cap.prompt_chars} characters`);
        return;
      }
      if (posLines.reduce((n, s) => n + s.length, 0) > 4000 || negLines.reduce((n, s) => n + s.length, 0) > 4000) {
        setError('at most 4,000 characters per side');
        return;
      }
      setBusy(true);
      setError('');
      try {
        const created = await captureContrastiveTrait(posLines, negLines, { name: exName, character: gen.character });
        setExName('');
        setPosText('');
        setNegText('');
        setPreview(null);
        activateCreated(created.id);
      } catch (e) {
        handleCaptureErr(e);
      } finally {
        setBusy(false);
      }
      return;
    }
    if (effectiveMode === 'words') {
      if (!posWords.length) return;
      if (posWords.length > 16 || negWords.length > 16) {
        setError('at most 16 words on each side');
        return;
      }
      if (posWords.some((s) => s.length > 48) || negWords.some((s) => s.length > 48)) {
        setError('each word can be at most 48 characters');
        return;
      }
      setBusy(true);
      setError('');
      try {
        const pb: JppPullback | undefined = canJppPullback ? 'inv_s100' : undefined;
        const created = await captureJppTrait(posWords, negWords, {
          name: jppName,
          character: gen.character,
          ...(pb ? { jppPullback: pb } : {}),
        });
        setJppName('');
        setPosWordsRaw('');
        setNegWordsRaw('');
        setPreview(null);
        useGen.getState().set({
          sigmaMode: 'off',
          sigmaBlend: 0,
          traitWorld: null,
          traitKeep: 0,
          traitFlat: 0,
          traitCut: 0,
          ...(canTraitDose ? { traitDose: 's1_ctrl' as const } : {}),
        });
        activateCreated(created.id, OURS_START_W);
      } catch (e) {
        handleCaptureErr(e);
      } finally {
        setBusy(false);
      }
      return;
    }
    const prompt = draft.trim();
    if (!prompt) return;
    setBusy(true);
    setError('');
    try {
      const created = await captureTrait(prompt, {
        character: gen.character,
        ...(captureStyles.length ? { captureStyle: capStyle } : {}),
      });
      setDraft('');
      setPreview(created.samples?.length ? { name: created.name, samples: created.samples } : null);
      activateCreated(created.id);
    } catch (e) {
      handleCaptureErr(e);
    } finally {
      setBusy(false);
    }
  };

  const removeSaved = async (id: string) => {
    if (deleting) return;
    setDeleting(id);
    setError('');
    try {
      await deleteTrait(id);
      if (useGen.getState().traitWorld === id) useGen.getState().set({ traitWorld: null });
      if (id in useGen.getState().traitMix) {
        const next = { ...useGen.getState().traitMix };
        delete next[id];
        useGen.getState().set({ traitMix: next });
      }
    } catch (e) {
      setError((e as ApiError).message || 'delete failed');
    } finally {
      setDeleting(null);
    }
  };

  const step = (id: string, delta: number) => {
    const cur = active[id] ?? 0;
    if (cur === 0 && (mixFull || slotsFull)) return;
    gen.set({ traitMix: stepTraitWeight(gen.traitMix, id, delta, cap.min, cap.max) });
  };
  /** the slider: any push inside the engine's range, to two decimals; 0 takes the trait out of the mix */
  const setWeight = (id: string, v: number) => {
    const cur = active[id] ?? 0;
    if (cur === 0 && (mixFull || slotsFull)) return;
    const w = Math.round(Math.min(cap.max, Math.max(cap.min, v)) * 100) / 100;
    const next = { ...gen.traitMix };
    if (w === 0) delete next[id];
    else next[id] = w;
    gen.set({ traitMix: next });
  };

  const canSubmit =
    effectiveMode === 'examples'
      ? posLines.length > 0 && negLines.length > 0
      : effectiveMode === 'words'
        ? posWords.length > 0
        : !!draft.trim();

  const tabCount = (canJpp ? 1 : 0) + (cap.capture ? 1 : 0) + (canContrastive ? 1 : 0);

  return (
    <div className="traits-body" onPointerDown={(e) => e.stopPropagation()}>
      <div className="menu-head traits-head">
        <span>{canJpp ? 'j-lens steering' : 'custom traits'}</span>
        <span className="traits-badge" title={`${traits.length} of ${maxSaved} saved traits${model ? ` · ${model}` : ''}`}>
          {traits.length}/{maxSaved}
        </span>
      </div>
      <div className="traits-create">
        {tabCount > 1 && (
          <div className="traits-ctl">
            <span>mode</span>
            <span className="traits-seg">
              {canJpp && (
                <button
                  type="button"
                  className={`traits-seg-btn${effectiveMode === 'words' ? ' on' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setCapMode('words');
                    setError('');
                  }}
                >
                  words
                </button>
              )}
              {cap.capture && (
                <button
                  type="button"
                  className={`traits-seg-btn${effectiveMode === 'prompt' ? ' on' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setCapMode('prompt');
                    setError('');
                  }}
                >
                  from prompt
                </button>
              )}
              {canContrastive && (
                <button
                  type="button"
                  className={`traits-seg-btn${effectiveMode === 'examples' ? ' on' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setCapMode('examples');
                    setError('');
                  }}
                >
                  from examples
                </button>
              )}
            </span>
          </div>
        )}
        {effectiveMode === 'prompt' ? (
          <>
            <input
              type="text"
              className="traits-input"
              value={draft}
              maxLength={cap.prompt_chars}
              disabled={busy}
              placeholder="describe a trait (e.g. dry wit, tired keeper)…"
              aria-label="New trait description"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitCapture();
                }
              }}
            />
            {captureStyles.length > 1 && (
              <div className="traits-ctl">
                <span title="Few-shot teaches raw base models by example; interview uses a character brief">style</span>
                <span className="traits-seg">
                  {captureStyles.map((st) => (
                    <button
                      key={st}
                      type="button"
                      className={`traits-seg-btn${capStyle === st ? ' on' : ''}`}
                      disabled={busy}
                      onClick={() => gen.set({ captureStyle: st })}
                    >
                      {st === 'fewshot' ? 'few-shot' : 'interview'}
                    </button>
                  ))}
                </span>
              </div>
            )}
          </>
        ) : effectiveMode === 'words' ? (
          <>
            <input
              type="text"
              className="traits-input"
              value={jppName}
              maxLength={cap.name_chars}
              disabled={busy}
              placeholder="name (optional, e.g. ocean, gothic)…"
              aria-label="Word trait name"
              onChange={(e) => setJppName(e.target.value)}
            />
            <div className="ghost-box">
              <input
                type="text"
                className="traits-input ghost-input"
                value={posWordsRaw}
                disabled={busy}
                placeholder="toward (+) words: ocean, salt, waves"
                aria-label="Positive J++ words"
                onChange={(e) => setPosWordsRaw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitCapture();
                  }
                }}
              />
              <GhostWordsTray
                posWords={posWords}
                negWords={negWords}
                model={model}
                disabled={busy}
                canAddPos={posWords.length < 16}
                canAddNeg={negWords.length < 16}
                onAddPos={(w) => setPosWordsRaw((prev) => appendWordToRaw(prev, w))}
                onAddNeg={(w) => setNegWordsRaw((prev) => appendWordToRaw(prev, w))}
              />
            </div>
            <input
              type="text"
              className="traits-input"
              value={negWordsRaw}
              disabled={busy}
              placeholder="away (−) words (optional)"
              aria-label="Negative J++ words"
              onChange={(e) => setNegWordsRaw(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitCapture();
                }
              }}
            />
            <div className="traits-status">
              <span>
                {posWords.length} + / {negWords.length} − words · instant
              </span>
            </div>
          </>
        ) : (
          <>
            <input
              type="text"
              className="traits-input"
              value={exName}
              maxLength={cap.name_chars}
              disabled={busy}
              placeholder="name (optional, e.g. pirate, terse)…"
              aria-label="Example trait name"
              onChange={(e) => setExName(e.target.value)}
            />
            <textarea
              className="traits-area"
              rows={3}
              value={posText}
              disabled={busy}
              placeholder="toward (+) — 1–8 lines of the voice you want, one per line"
              aria-label="Positive example lines"
              onChange={(e) => setPosText(e.target.value)}
            />
            <textarea
              className="traits-area"
              rows={3}
              value={negText}
              disabled={busy}
              placeholder="away (−) — 1–8 plain or opposite lines, one per line"
              aria-label="Negative example lines"
              onChange={(e) => setNegText(e.target.value)}
            />
            <div className="traits-status">
              <span>
                {posLines.length} + / {negLines.length} − lines (max 8 each)
              </span>
            </div>
          </>
        )}
        <div className="traits-actions">
          <button
            type="button"
            className="traits-act"
            disabled={!canSubmit || busy || atLimit}
            title={
              atLimit
                ? `At the limit of ${maxSaved} traits — delete one first`
                : effectiveMode === 'words'
                  ? 'Build a regularised-inverse J-lens steering vector from these words (no generation)'
                  : effectiveMode === 'examples'
                    ? 'Build a steering vector from your positive vs negative examples'
                    : 'Generate 4 short lines on the engine to capture this trait'
            }
            onClick={() => void submitCapture()}
          >
            {busy ? 'building…' : effectiveMode === 'words' ? '+ add steering' : '+ save trait'}
          </button>
        </div>
        {busy && (
          <div className="traits-status">
            <span>
              {engine !== 'ready'
                ? 'waking engine…'
                : effectiveMode === 'words'
                  ? 'building J-lens steering vector…'
                  : effectiveMode === 'examples'
                    ? 'reading example states…'
                    : 'capturing 4 samples…'}
            </span>
          </div>
        )}
        {error && <div className="traits-error">{error}</div>}
        {preview && (
          <div className="traits-samples">
            <div className="traits-samples-head">
              <span>how “{preview.name}” sounds</span>
              <button type="button" className="traits-del" aria-label="Dismiss samples" onClick={() => setPreview(null)}>
                ×
              </button>
            </div>
            {preview.samples.map((line, i) => (
              <div key={i} className="traits-sample-line">
                {line}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="traits-list">
        {availTraits.length === 0 && (
          <div className="traits-empty">no saved steering vectors yet — type a few words above to create one</div>
        )}
        {availTraits.map((t) => {
          const w = active[t.id] ?? 0;
          const blocked = w === 0 && (mixFull || slotsFull);
          const blockTip = slotsFull
            ? `steering slots full (${maxSteer}) — turn off a dial first`
            : mixFull
              ? `at most ${cap.max_active} traits in a mix`
              : '';
          const tip = t.prompt
            ? `${t.prompt}${t.tokens ? ` · ${t.tokens} tok` : ''}`
            : t.pos_words?.length
              ? `words: ${t.pos_words.join(', ')}${t.neg_words?.length ? ` vs ${t.neg_words.join(', ')}` : ''}`
              : `${t.pos_texts?.length ?? 0}+ / ${t.neg_texts?.length ?? 0}− examples${t.tokens ? ` · ${t.tokens} tok` : ''}`;
          return (
            <div key={t.id} className={`traits-row${w !== 0 ? ' on' : ''}`}>
              <span className="traits-info" title={tip}>
                <span className="traits-dot" style={{ background: traitColour(t.id) }} />
                <span className="traits-label">{t.name}</span>
                {isOldTranspose(t) && <span className="traits-tag">old J^T</span>}
              </span>
              <span className="traits-step">
                <button
                  type="button"
                  className="traits-step-btn"
                  aria-label={`Less ${t.name}`}
                  title={blocked ? blockTip : `Less ${t.name}`}
                  disabled={blocked || w <= cap.min}
                  onClick={() => step(t.id, -1)}
                >
                  −
                </button>
                <span className={`traits-w${w !== 0 ? ' active' : ''}`}>{fmtW(w)}</span>
                <button
                  type="button"
                  className="traits-step-btn"
                  aria-label={`More ${t.name}`}
                  title={blocked ? blockTip : `More ${t.name}`}
                  disabled={blocked || w >= cap.max}
                  onClick={() => step(t.id, 1)}
                >
                  +
                </button>
                <button
                  type="button"
                  className="traits-del"
                  title={`Delete ${t.name}`}
                  aria-label={`Delete ${t.name}`}
                  disabled={deleting === t.id}
                  onClick={() => void removeSaved(t.id)}
                >
                  ×
                </button>
              </span>
              <input
                type="range"
                className="traits-slider"
                aria-label={`Push of ${t.name}`}
                title={blocked ? blockTip : `Push of ${t.name}: ${fmtW(w)} (drag; 0 is off)`}
                min={cap.min}
                max={cap.max}
                step={0.05}
                value={w}
                disabled={blocked}
                style={{ accentColor: traitColour(t.id) }}
                onChange={(e) => setWeight(t.id, Number(e.target.value))}
              />
            </div>
          );
        })}
        {otherModelCount > 0 && (
          <div className="traits-empty">
            +{otherModelCount} saved on another model
          </div>
        )}
      </div>

      {(canTraitLayers || canTraitDose || activeCount > 0) && (
        <div className="traits-sigma">
          {canTraitLayers && (
            <div className="traits-ctl">
              <span title="Which transformer layers to steer across: all layers, middle layers (world/theme), or late layers (phrasing/imagery)">
                layers
              </span>
              <span className="traits-seg">
                {LAYER_BANDS.map((b: LayerBand) => (
                  <button
                    key={b}
                    type="button"
                    className={`traits-seg-btn${gen.traitLayerBand === b ? ' on' : ''}`}
                    onClick={() => gen.set({ traitLayerBand: b })}
                  >
                    {layerBandLabel(b)}
                  </button>
                ))}
              </span>
            </div>
          )}
          {canTraitDose && (
            <div className="traits-ctl">
              <span title="thermostat backs off automatically once the concept lands in the scene; natural keeps a steady calibrated push; legacy is the gentler shared cap">
                dose
              </span>
              <span className="traits-seg">
                {DOSE_MODES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`traits-seg-btn${gen.traitDose === m ? ' on' : ''}`}
                    onClick={() => gen.set({ traitDose: m })}
                  >
                    {doseModeLabel(m)}
                  </button>
                ))}
              </span>
            </div>
          )}
          {activeCount > 0 && (
            <div className="traits-foot">
              <span className="traits-count">
                {activeCount}/{cap.max_active} active
              </span>
              <button type="button" className="traits-mini" onClick={() => gen.set({ traitMix: {} })}>
                clear mix
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
/**
 * The ⋮ menu beside the chat box: whether the model carries the text on by itself when you send
 * what you typed, and how the engine writes.
 */
function ChatMenu({ at, anchor, onClose }: { at: { right: number; bottom: number }; anchor: RefObject<HTMLElement>; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const traitsRow = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<string | null>(null);
  const gen = useGen();
  const characters = useApi((a) => a.characters);
  const dials = useApi((a) => a.dials);
  const maxSteer = useApi((a) => a.maxSteer);
  const traitsCap = useApi((a) => a.traitsCap);
  const canSteerLayers = useApi((a) => a.capabilities.includes('steer_layers'));
  const savedTraits = useApi((a) => a.traits);
  const model = useApi((a) => a.model);
  const activeTraits = useMemo(() => activeTraitItems(gen.traitMix), [gen.traitMix, traitsCap, savedTraits, model]);
  const activeTraitIds = Object.keys(activeTraits);
  const hasActiveTraits = activeTraitIds.length > 0;
  const traitsVal =
    activeTraitIds.length === 0
      ? 'off'
      : activeTraitIds.length === 1
        ? `${savedTraits.find((t) => t.id === activeTraitIds[0])?.name ?? activeTraitIds[0]} ${fmtW(activeTraits[activeTraitIds[0]])}`
        : `${activeTraitIds.length} active`;
  const auto = useChatPrefs((s) => s.autoPrompt);
  const setPrefs = useChatPrefs((s) => s.set);
  const setHoverSub = (next: string | null) => setSub((cur) => (cur === 'traits' ? cur : next));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => {
      const t = e.target as globalThis.Node;
      // (the ⋮ button closes it itself)
      if (ref.current && !ref.current.contains(t) && !anchor.current?.contains(t)) {
        onClose();
        return;
      }
      if (traitsRow.current && !traitsRow.current.contains(t)) {
        setSub((cur) => (cur === 'traits' ? null : cur));
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose, anchor]);
  return (
    <div className="node-menu chat-menu" style={at} ref={ref} role="menu">
      <div className="chat-menu-row">
        <span id="auto-prompt-label">the model carries on when you send</span>
        <button type="button" role="switch" className="switch" aria-checked={auto} aria-labelledby="auto-prompt-label" onClick={() => setPrefs({ autoPrompt: !auto })}>
          <span className="knob" />
        </button>
      </div>
      {/* how the engine writes: a reply under other settings than its node's starts a new node */}
      {(
        [
          ['temp', 'temperature:', String(gen.temperature), TEMPERATURES.map((t) => [String(t), t === gen.temperature, () => gen.set({ temperature: t })])],
          ['count', 'the engine writes:', tokensWords(gen.tokens), TOKEN_COUNTS.map((n) => [tokensWords(n), n === gen.tokens, () => gen.set({ tokens: n })])],
          ['repeat', 'repeat damper:', gen.repeat === 1 ? 'off' : String(gen.repeat), REPEATS.map((r) => [r === 1 ? 'off' : String(r), r === gen.repeat, () => gen.set({ repeat: r })])],
          ['stop', 'a reply ends at:', stopWords(gen.stop), STOPS.map(([s, w]) => [w, s === gen.stop, () => gen.set({ stop: s })])],
          // the engine's own characters (from GET /v1/engine)
          ...(characters.length
            ? (() => {
                const hasNamedQwen = characters.some((c) => c.id === 'qwen3-8b-base');
                const baseLabel = hasNamedQwen
                  ? 'none'
                  : !gen.character && model && !/stand-in|dev|mock|fake/i.test(model)
                    ? model
                    : characters.some((c) => c.id.includes('8b'))
                      ? 'Qwen3-8B Base'
                      : 'none';
                const baseAbout =
                  baseLabel === 'none' ? undefined : 'Untouched Qwen3-8B-Base model (zero system prompt) with fineweb200 J-lens.';
                const curChar = characters.find((c) => c.id === gen.character);
                return [
                  [
                    'char',
                    'character:',
                    curChar?.name ?? baseLabel,
                    [null, ...characters].map((c): Choice => [
                      c?.name ?? baseLabel,
                      (c?.id ?? null) === (curChar ? gen.character : null),
                      () => gen.set({ character: c?.id ?? null }),
                      c?.about ?? baseAbout,
                    ]),
                  ],
                ];
              })()
            : []),
        ] as [string, string, string, Choice[], string?][]
      ).map(([id, label, value, choices, about]) => (
        <SettingRow key={id} label={label} value={value} choices={choices} about={about} open={sub === id} setOpen={(o) => setHoverSub(o ? id : null)} />
      ))}
      {/* steering: one vector picker + one strength dial by default, with "+ add vector" to stack more */}
      {dials.length > 0 &&
        (() => {
          const active = Object.keys(gen.dials).filter((id) => gen.dials[id] && dials.some((d) => d.id === id));
          const unused = dials.filter((d) => !active.includes(d.id));
          if (active.length === 0) {
            return (
              <>
                <SettingRow
                  label="steering:"
                  value="off"
                  choices={[
                    ['off', true, () => gen.set({ dials: {} })],
                    ...dials.map((d): Choice => [d.name, false, () => gen.set({ dials: setDialStrength(gen.dials, d.id, defaultDialStrength(d)) }), d.about]),
                  ]}
                  open={sub === 'steer:0'}
                  setOpen={(o) => setHoverSub(o ? 'steer:0' : null)}
                />
                <SettingRow
                  label="strength:"
                  value="off"
                  choices={[]}
                  disabled
                  title="pick a steering vector first"
                  className="steer-sub"
                  open={false}
                  setOpen={() => {}}
                />
              </>
            );
          }
          return (
            <>
              {active.map((id) => {
                const d = dials.find((x) => x.id === id)!;
                const v = gen.dials[id];
                const steps = d.tested == null ? dialSteps(d) : [d.tested, ...dialSteps(d).filter((x) => x !== d.tested)];
                const offLabel = active.length === 1 ? 'off' : 'remove';
                const vecChoices: Choice[] = [
                  [offLabel, false, () => gen.set({ dials: removeDial(gen.dials, id) })],
                  [d.name, true, () => {}, d.about],
                  ...unused.map((u): Choice => [u.name, false, () => gen.set({ dials: replaceDial(gen.dials, id, u) }), u.about]),
                ];
                const strChoices: Choice[] = steps.map((x): Choice => {
                  const tag = x === 0 ? '0 · off' : (x > 0 ? '+' : '') + x + (x === d.tested ? ' · tested' : '');
                  return [tag, x === v, () => gen.set({ dials: setDialStrength(gen.dials, id, x) })];
                });
                const bandChoices = canSteerLayers && d.layers && d.layers.length > 3 ? availableLayerBands(d.layers) : [];
                const activeBand: LayerBand = gen.dialBands?.[id] ?? 'all';
                return (
                  <div key={id} className="steer-pair">
                    <SettingRow
                      label="steering:"
                      value={d.name}
                      choices={vecChoices}
                      open={sub === `steer-vec:${id}`}
                      setOpen={(o) => setHoverSub(o ? `steer-vec:${id}` : null)}
                    />
                    <SettingRow
                      label="strength:"
                      value={(v > 0 ? '+' : '') + v}
                      choices={strChoices}
                      about={d.about}
                      className="steer-sub"
                      open={sub === `steer-val:${id}`}
                      setOpen={(o) => setHoverSub(o ? `steer-val:${id}` : null)}
                    />
                    {bandChoices.length > 1 && (
                      <SettingRow
                        label="layers:"
                        value={`${layerBandLabel(activeBand)} (${bandChoices.find((x) => x.band === activeBand)?.count ?? d.layers!.length}L)`}
                        choices={bandChoices.map(
                          (b): Choice => [
                            `${layerBandLabel(b.band)} · ${b.count} layers`,
                            b.band === activeBand,
                            () => gen.set({ dialBands: { ...gen.dialBands, [id]: b.band } }),
                          ],
                        )}
                        className="steer-sub"
                        open={sub === `steer-band:${id}`}
                        setOpen={(o) => setHoverSub(o ? `steer-band:${id}` : null)}
                      />
                    )}
                  </div>
                );
              })}
              {unused.length > 0 && active.length + (hasActiveTraits ? 1 : 0) < maxSteer && (
                <SettingRow
                  label="+ add steering vector"
                  choices={unused.map((u): Choice => [u.name, false, () => gen.set({ dials: setDialStrength(gen.dials, u.id, defaultDialStrength(u)) }), u.about])}
                  className="steer-add"
                  open={sub === 'steer:add'}
                  setOpen={(o) => setHoverSub(o ? 'steer:add' : null)}
                />
              )}
            </>
          );
        })()}
      {/* J-lens & custom trait steering (click-to-open, stays open until clicking outside) */}
      {traitsCap && (traitsCap.capture || traitsCap.jpp) && (
        <div className="has-sub" ref={traitsRow}>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={sub === 'traits'} onClick={() => setSub((cur) => (cur === 'traits' ? null : 'traits'))}>
            <span>{traitsCap?.jpp ? 'j-lens:' : 'traits:'}</span>
            <span className="chat-menu-val">
              {hasActiveTraits && <span className="traits-dot" style={{ background: traitColour(activeTraitIds[0]) }} />}
              <span className="chat-menu-val-text">{traitsVal}</span> <span className="chev">›</span>
            </span>
          </button>
          {sub === 'traits' && (
            <Flyout anchor={traitsRow} className="traits-panel">
              <TraitsPanel />
            </Flyout>
          )}
        </div>
      )}
    </div>
  );
}

function Composer({ tab }: { tab: Tab }) {
  const [text, setText] = useState('');
  const [menu, setMenu] = useState<{ right: number; bottom: number } | null>(null);
  const auto = useChatPrefs((s) => s.autoPrompt);
  // the model is writing in this chat (or waiting to): the send button stops it
  const busy = useLoom((s) => !!s.nodes[tab.headId]?.messages.some((m) => m.generating));
  const send = useLoom((s) => s.sendMessage);
  const focusRequest = useLoom((s) => s.focusRequest);
  const ref = useRef<HTMLTextAreaElement>(null);
  const dots = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focusRequest?.tabId === tab.id) ref.current?.focus();
  }, [focusRequest, tab.id]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [text]);

  const submit = () => {
    if (busy || !text.trim()) return;
    send(tab.id, text, auto);
    setText('');
  };

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="composer-row">
        <div className="composer-box">
          <textarea
            id={`composer-${tab.id}`}
            ref={ref}
            rows={1}
            value={text}
            placeholder="carry the text on"
            aria-label="Add to this text"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
          {busy ? (
            <button key="stop" type="button" className="send stop" aria-label="Stop the model" title="Stop the model" onClick={() => useLoom.getState().stopGenerating(tab.id)}>
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />
              </svg>
            </button>
          ) : (
            <button key="send" type="submit" className="send" aria-label="Send" disabled={!text.trim()}>
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>
        <button
          type="button"
          ref={dots}
          className="composer-dots"
          title="Chat options"
          aria-label="Chat options"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            // its right edge on the button's, moved right when a narrow chat would push its left side off the window
            const right = Math.min(window.innerWidth - r.right, window.innerWidth - CHAT_MENU_W - 8);
            setMenu(menu ? null : { right: Math.max(8, right), bottom: window.innerHeight - r.top + 6 });
          }}
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle cx="8" cy="3" r="1.5" fill="currentColor" />
            <circle cx="8" cy="8" r="1.5" fill="currentColor" />
            <circle cx="8" cy="13" r="1.5" fill="currentColor" />
          </svg>
        </button>
      </div>
      {menu && <ChatMenu at={menu} anchor={dots} onClose={() => setMenu(null)} />}
    </form>
  );
}

/** The tab's label: a typed name, else the head node's first diverging token. */
function useTabLabel(tab: Tab) {
  const auto = useLoom((s) => divergingToken(s.nodes, tab.headId));
  return tab.name || auto;
}

const CloseIcon = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

/** A window with an × in it: closes the whole window (all its tabs). */
const CloseWindowIcon = () => (
  <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
    <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M7.5 7.5l5 5M12.5 7.5l-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

const DRAG_START_PX = 5;

/**
 * Where a tab dragged to (x, y) would land: a position in a window's tab row, the end of a
 * window's tabs (dropped on its chat), or a new window (dropped anywhere else).
 */
function dropTarget(tabId: string, x: number, y: number): NonNullable<ReturnType<typeof useUi.getState>['tabDrag']>['target'] {
  const s = useLoom.getState();
  const from = s.windows.find((w) => w.tabIds.includes(tabId));
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  const strip = el?.closest<HTMLElement>('[data-strip]');
  if (strip) {
    const others = [...strip.querySelectorAll<HTMLElement>('[data-tab]')].filter((t) => t.dataset.tab !== tabId);
    const index = others.filter((t) => {
      const r = t.getBoundingClientRect();
      return r.left + r.width / 2 < x;
    }).length;
    return { windowId: strip.dataset.strip!, index };
  }
  const win = el?.closest<HTMLElement>('[data-window]');
  if (win) {
    if (win.dataset.window === from?.id) return null; // back where it started
    const w = s.windows.find((x) => x.id === win.dataset.window);
    return w ? { windowId: w.id, index: w.tabIds.length } : null;
  }
  if (!from || from.tabIds.length < 2) return null; // already a window of its own
  return s.windows.length >= MAX_WINDOWS ? 'blocked' : 'new';
}

/**
 * One tab head: the name, outlined in the thread's colour when it is the tab showing in its window.
 * Click to show it, click the showing tab's name to rename it, drag it to reorder or move it to
 * another window (or out, to a new window), right-click for the tab menu, middle-click to close.
 */
function FolderTab({
  tab,
  active,
  index,
  draggable,
  onMenu,
}: {
  tab: Tab;
  active: boolean;
  index: number;
  draggable: boolean;
  onMenu: (tabId: string, x: number, y: number) => void;
}) {
  const [editing, setEditing] = useState(false);
  const linkHover = useLinkHover(tab.headId);
  const L = useLoom.getState();
  const label = useTabLabel(tab);
  const c = colorOf(tab.color);
  const dragging = useUi((s) => s.tabDrag?.tabId === tab.id);
  const press = useRef<{ x: number; y: number; dragging: boolean } | null>(null);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || editing || !draggable || e.pointerType !== 'mouse') return;
    if ((e.target as HTMLElement).closest('button')) return;
    // the pointer is only captured once a drag starts, so a plain click still reaches the name (rename)
    press.current = { x: e.clientX, y: e.clientY, dragging: false };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p) return;
    if (!p.dragging && Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_START_PX) return;
    if (!p.dragging) e.currentTarget.setPointerCapture(e.pointerId);
    p.dragging = true;
    useUi.getState().set({ tabDrag: { tabId: tab.id, x: e.clientX, y: e.clientY, target: dropTarget(tab.id, e.clientX, e.clientY) } });
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    press.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!p?.dragging) return;
    const target = useUi.getState().tabDrag?.target ?? null;
    useUi.getState().set({ tabDrag: null });
    if (target === 'new') L.moveTab(tab.id, 'new');
    else if (target === 'blocked') L.showToast(`You can have ${MAX_WINDOWS} windows open at once.`);
    else if (target) L.moveTab(tab.id, target);
    // swallow the click that follows a drag
    const swallow = (ev: Event) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
  };

  return (
    <div
      className={`folder-tab${active ? ' active' : ''}${dragging ? ' dragging' : ''}${tab.preview ? ' preview' : ''}`}
      style={{ '--c': c.core, '--f': c.fringe } as CSSProperties}
      data-tab={tab.id}
      data-index={index}
      role="tab"
      aria-selected={active}
      onClick={() => !active && L.setActiveTab(tab.id)}
      // hovering a tab outlines its node on the canvas, like hovering the node itself
      {...linkHover}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          L.closeTab(tab.id);
        }
      }}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onMenu(tab.id, e.clientX, e.clientY);
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        press.current = null;
        useUi.getState().set({ tabDrag: null });
      }}
    >
      {editing ? (
        <input
          className="tab-name-input"
          defaultValue={label}
          autoFocus
          aria-label="Thread name"
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => {
            L.renameTab(tab.id, e.target.value);
            setEditing(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') setEditing(false);
          }}
        />
      ) : (
        <span
          className="tab-name"
          title={active ? 'click to rename, drag to move' : tab.name || 'first diverging token of this branch'}
          onClick={(e) => {
            if (!active) return; // the tab's own click shows it
            e.stopPropagation();
            setEditing(true);
          }}
        >
          {label}
        </span>
      )}
      {(
        <button
          className="icon-btn tab-close"
          title="Close tab"
          aria-label={`Close ${label}`}
          onClick={(e) => {
            e.stopPropagation();
            L.closeTab(tab.id);
          }}
        >
          <CloseIcon />
        </button>
      )}
    </div>
  );
}

/** Right-click menu on a tab: the usual browser tab actions. */
function TabMenu({ tabId, x, y, onClose }: { tabId: string; x: number; y: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const place = useNearCursor(ref, x, y);
  const L = useLoom.getState();
  const win = useLoom((s) => s.windows.find((w) => w.tabIds.includes(tabId)));
  const windowsFull = useLoom((s) => s.windows.length >= MAX_WINDOWS);
  const mobile = useIsMobile();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as globalThis.Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose]);
  if (!win) return null;
  const i = win.tabIds.indexOf(tabId);
  const act = (fn: () => void) => () => {
    fn();
    onClose();
  };
  return (
    <div className="node-menu" style={place.style} ref={ref} role="menu">
      {!mobile && (
        <button
          role="menuitem"
          disabled={win.tabIds.length < 2 || windowsFull}
          title={windowsFull ? `${MAX_WINDOWS} windows are already open` : win.tabIds.length < 2 ? 'this tab is already its own window' : undefined}
          onClick={act(() => L.moveTab(tabId, 'new'))}
        >
          move tab to new window
        </button>
      )}
      <button role="menuitem" onClick={act(() => L.closeTab(tabId))}>
        close tab
      </button>
      <button role="menuitem" disabled={i === win.tabIds.length - 1} onClick={act(() => L.closeTabsToRight(tabId))}>
        close tabs to the right
      </button>
      {!mobile && (
        <button role="menuitem" className="danger" onClick={act(() => L.closeWindow(win.id))}>
          close window
        </button>
      )}
    </div>
  );
}

/** Three stacked cards: the "all tabs" group. */
const StackIcon = () => (
  <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" transform="skewY(-8) translate(0 3)">
      <path d="M3 17V8.5A3 3 0 0 1 6 5.5h9" />
      <path d="M6.5 19.5v-8a3 3 0 0 1 3-3h9" />
      <rect x="10" y="11.5" width="12" height="10" rx="2.5" />
    </g>
  </svg>
);

/** Narrowest a tab may get before the row switches to "current tab + stack". */
const TAB_MIN_W = 76;
const TAB_GAP = 3;

/** Every tab of a window in a scrollable list: pick one to bring it to the front, × to close it. */
function TabListMenu({ tabs, activeId, x, y, onClose }: { tabs: Tab[]; activeId: string; x: number; y: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const place = useNearCursor(ref, x, y);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as globalThis.Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose]);
  return (
    <div className="node-menu tab-list" style={place.style} ref={ref} role="menu" aria-label="Other tabs in this window">
      {tabs.map((t) => (
        <TabListRow key={t.id} tab={t} current={t.id === activeId} onPicked={onClose} />
      ))}
    </div>
  );
}
function TabListRow({ tab, current, onPicked }: { tab: Tab; current: boolean; onPicked: () => void }) {
  const label = useTabLabel(tab);
  const linkHover = useLinkHover(tab.headId);
  const L = useLoom.getState();
  return (
    <div
      className={`tab-list-row${current ? ' current' : ''}`}
      {...linkHover}
    >
      <button
        role="menuitem"
        className="tab-list-name"
        onClick={() => {
          L.setActiveTab(tab.id);
          onPicked();
        }}
      >
        <span className="tab-name">{label}</span>
      </button>
      <button className="icon-btn tab-close" title="Close tab" aria-label={`Close ${label}`} onClick={() => L.closeTab(tab.id)}>
        <CloseIcon />
      </button>
    </div>
  );
}

/**
 * A row of tabs. All tabs share one width, shrinking as more open. When they no longer fit, the
 * row shows the current tab on the left and a stack tab on the right that lists them all.
 */
function TabRow({
  tabs,
  activeId,
  stripId,
  draggable,
  onMenu,
}: {
  tabs: Tab[];
  activeId: string;
  /** the window id, for dragging tabs in (desktop) */
  stripId?: string;
  draggable: boolean;
  onMenu: (tabId: string, x: number, y: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [list, setList] = useState<{ x: number; y: number } | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const tipTimer = useRef<number>();
  const drag = useUi((s) => s.tabDrag);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const stacked = width > 0 && tabs.length > 1 && tabs.length * (TAB_MIN_W + TAB_GAP) > width;
  // once the stack is gone (its tabs closed, or they fit again) its menu closes too
  useEffect(() => {
    if (!stacked) setList(null);
  }, [stacked]);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const shown = stacked ? (active ? [active] : []) : tabs;
  const marker = drag && stripId && drag.target && typeof drag.target === 'object' && drag.target.windowId === stripId ? drag.target.index : -1;
  let k = 0;
  const items: React.ReactNode[] = [];
  shown.forEach((t) => {
    if (t.id !== drag?.tabId) {
      if (k === marker) items.push(<span key="drop" className="tab-drop" aria-hidden="true" />);
      k++;
    }
    items.push(<FolderTab key={t.id} tab={t} active={t.id === activeId} index={tabs.indexOf(t)} draggable={draggable} onMenu={onMenu} />);
  });
  if (marker >= k && marker >= 0) items.push(<span key="drop" className="tab-drop" aria-hidden="true" />);
  return (
    <div
      className={`tab-strip${stacked ? ' stacked' : ''}`}
      ref={ref}
      data-strip={stripId}
      role="tablist"
      style={{ '--tab-count': shown.length } as CSSProperties}
    >
      {items}
      {stacked && (
        <button
          type="button"
          className={`tab-stack${list ? ' open' : ''}`}
          aria-label={`See ${tabs.length - 1} more tabs`}
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            window.clearTimeout(tipTimer.current);
            setTip(null);
            setList(list ? null : { x: r.left, y: r.bottom - 2 });
          }}
          onMouseEnter={(e) => {
            const at = { x: e.clientX, y: e.clientY };
            window.clearTimeout(tipTimer.current);
            tipTimer.current = window.setTimeout(() => setTip(at), TOOLTIP_DELAY_MS);
          }}
          onMouseLeave={() => {
            window.clearTimeout(tipTimer.current);
            setTip(null);
          }}
        >
          <StackIcon />
          <span className="tab-stack-count">{tabs.length - 1}</span>
        </button>
      )}
      {tip && !list && <TokTip x={tip.x} y={tip.y} branches={0} text="see all tabs" />}
      {list && <TabListMenu tabs={tabs.filter((t) => t.id !== activeId)} activeId={activeId} {...list} onClose={() => setList(null)} />}
    </div>
  );
}

/** A window's tab row and its close-window button. */
function TabStrip({ win, tabs, onMenu }: { win: Win; tabs: Tab[]; onMenu: (tabId: string, x: number, y: number) => void }) {
  return (
    <div className="col-head">
      <TabRow tabs={tabs} activeId={win.activeTabId} stripId={win.id} draggable onMenu={onMenu} />
      <div className="col-head-actions">
        <button className="icon-btn win-close" title="Close window" aria-label="Close window" onClick={() => useLoom.getState().closeWindow(win.id)}>
          <CloseWindowIcon />
        </button>
      </div>
    </div>
  );
}

function Resizer({ win, style }: { win: Win; style?: CSSProperties }) {
  const resize = useLoom((s) => s.resizeWindow);
  return (
    <div
      className="col-resizer"
      style={style}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize this window"
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const startX = e.clientX;
        const startW = win.width;
        el.dataset.dragging = '1';
        const move = (ev: PointerEvent) => resize(win.id, Math.max(MIN_W, Math.min(MAX_W, startW + ev.clientX - startX)));
        const up = () => {
          delete el.dataset.dragging;
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
      }}
    />
  );
}

/** One chat window: its tab row, the showing tab's messages and chat box. */
function WindowColumn({ win, active, last, onMenu }: { win: Win; active: boolean; last: boolean; onMenu: (tabId: string, x: number, y: number) => void }) {
  const allTabs = useLoom((s) => s.tabs);
  const tabs = win.tabIds.map((id) => allTabs.find((t) => t.id === id)).filter((t): t is Tab => !!t);
  const tab = tabs.find((t) => t.id === win.activeTabId) ?? tabs[0];
  const dropHere = useUi((s) => {
    const t = s.tabDrag?.target;
    return !!t && typeof t === 'object' && t.windowId === win.id;
  });
  if (!tab) return null;
  const c = colorOf(tab.color);
  const style = { width: win.width, '--c': c.core, '--f': c.fringe, '--c-dark': c.dark, '--c-idle': c.idle } as CSSProperties;
  return (
    <section
      className={`col${active ? ' active' : ''}${dropHere ? ' drop-target' : ''}`}
      style={style}
      data-window={win.id}
      aria-label="Chat window"
      onPointerDownCapture={() => useLoom.getState().setActiveTab(tab.id)}
    >
      <TabStrip win={win} tabs={tabs} onMenu={onMenu} />
      <Messages key={tab.id} tab={tab} />
      <Composer key={`c-${tab.id}`} tab={tab} />
      {/* the last window's handle lives outside the scrolling sidebar so it can straddle the edge */}
      {!last && <Resizer win={win} />}
    </section>
  );
}

/** The tab following the cursor while it's dragged, saying where it will land. */
function TabDragGhost() {
  const drag = useUi((s) => s.tabDrag);
  const tab = useLoom((s) => (drag ? s.tabs.find((t) => t.id === drag.tabId) : undefined));
  if (!drag || !tab) return null;
  const hint = drag.target === 'new' ? 'new window' : drag.target === 'blocked' ? `${MAX_WINDOWS} windows max` : null;
  return (
    <div className="tab-ghost" style={{ left: drag.x + 10, top: drag.y + 12 }} aria-hidden="true">
      <GhostLabel tab={tab} />
      {hint && <span className={`tab-ghost-hint${drag.target === 'blocked' ? ' blocked' : ''}`}>{hint}</span>}
    </div>
  );
}
function GhostLabel({ tab }: { tab: Tab }) {
  return <span className="tab-ghost-label">{useTabLabel(tab)}</span>;
}

function RailPip({ tab, showing }: { tab: Tab; showing: boolean }) {
  const c = colorOf(tab.color);
  const label = useTabLabel(tab);
  return (
    <button
      className={`rail-pip glow${showing ? '' : ' background'}`}
      style={{ '--c': c.core, '--f': c.fringe } as CSSProperties}
      title={label}
      aria-label={`Open ${label}`}
      onClick={() => {
        const L = useLoom.getState();
        L.setActiveTab(tab.id);
        L.toggleSidebar();
      }}
    >
      {label}
    </button>
  );
}

/** Phone layout: the chat view. One chat at a time; every open tab sits in one row across the top. */
export function MobileChat() {
  const tabs = useLoom((s) => s.tabs);
  const windows = useLoom((s) => s.windows);
  const activeTabId = useLoom((s) => s.activeTabId);
  const [menu, setMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const ordered = windows.flatMap((w) => w.tabIds).map((id) => tabs.find((t) => t.id === id)).filter((t): t is Tab => !!t);
  const tab = ordered.find((t) => t.id === activeTabId) ?? ordered[0];
  if (!tab) {
    return (
      <div className="m-chat m-empty">
        <p>No chats open. Double tap a node in the tree to open it here.</p>
      </div>
    );
  }
  const c = colorOf(tab.color);
  return (
    <section className="m-chat col active" style={{ '--c': c.core, '--f': c.fringe, '--c-dark': c.dark } as CSSProperties}>
      <div className="col-head m-head">
        <div className="m-head-actions">
          <SidebarToggle />
        </div>
        <nav className="m-tabrow" aria-label="Open chats">
          <TabRow tabs={ordered} activeId={tab.id} draggable={false} onMenu={(tabId, x, y) => setMenu({ tabId, x, y })} />
        </nav>
      </div>
      <Messages key={tab.id} tab={tab} />
      <Composer key={`c-${tab.id}`} tab={tab} />
      {menu && <TabMenu {...menu} onClose={() => setMenu(null)} />}
    </section>
  );
}

export function Sidebar() {
  const tabs = useLoom((s) => s.tabs);
  const windows = useLoom((s) => s.windows);
  const activeWindowId = useLoom((s) => s.activeWindowId);
  const folded = useLoom((s) => s.sidebarFolded);
  const [menu, setMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const onMenu = (tabId: string, x: number, y: number) => setMenu({ tabId, x, y });
  const lastWin = windows[windows.length - 1];
  const lastColor = tabs.find((t) => t.id === lastWin?.activeTabId)?.color ?? 0;

  // no chats open: no sidebar at all, the canvas takes the space
  if (!tabs.length) return <TabDragGhost />;

  if (folded) {
    return (
      <aside className="rail" aria-label="Chats (collapsed)">
        {windows.map((w, i) => (
          <div key={w.id} className="rail-window">
            {i > 0 && <span className="rail-sep" aria-hidden="true" />}
            {w.tabIds.map((id) => {
              const t = tabs.find((x) => x.id === id);
              return t ? <RailPip key={id} tab={t} showing={id === w.activeTabId} /> : null;
            })}
          </div>
        ))}
      </aside>
    );
  }

  return (
    <div className="sidebar-wrap">
      <aside className="sidebar" aria-label="Chat windows">
        {windows.map((w, i) => (
          <WindowColumn key={w.id} win={w} active={w.id === activeWindowId} last={i === windows.length - 1} onMenu={onMenu} />
        ))}
        {menu && <TabMenu {...menu} onClose={() => setMenu(null)} />}
        <TabDragGhost />
      </aside>
      {lastWin && <Resizer win={lastWin} style={{ '--c': colorOf(lastColor).core } as CSSProperties} />}
    </div>
  );
}
