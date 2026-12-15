import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { NODE_H, NODE_W, colorOf, countHiddenChildren, useLoom, useUi, type Message } from '../store';
import { useNodeGestures } from './gestures';
import robotLines from '../assets/robot-lines.png';
import robotFill from '../assets/robot-fill.png';

const EXPAND_DELAY_MS = 180;

/** color: thread colour if the node is on an open chat's path; selected: colour of the chat currently on this node */
export type LoomData = { color?: number; selected?: number; parked?: number };
export type LoomFlowNode = Node<LoomData, 'loom'>;
export type RootFlowNode = Node<LoomData, 'root'>;

const words = (t: string) => t.trim().split(/\s+/).filter(Boolean);

/** First few words of the node's text and last few, each in the font of whoever wrote it. */
function preview(messages: Message[], n = 7) {
  if (!messages.length) return null;
  const first = messages[0];
  const last = messages[messages.length - 1];
  const all = words(messages.map((m) => m.text).join(' '));
  if (all.length <= n * 2) return { head: all.join(' '), headBy: first.by, tail: '', tailBy: last.by };
  const lw = words(last.text);
  const tail = (lw.length ? lw : all).slice(-(n - 2)).join(' ');
  return { head: all.slice(0, n).join(' '), headBy: first.by, tail, tailBy: last.by };
}

/**
 * Corner outlines drawn as just the corner pieces (an arc plus a third of each side), so nothing
 * is masked and no hidden edge can show through when the canvas moves. 'all' for the node a
 * chat's showing tab is on; 'parked', shorter (18% of the top and bottom, 25% of the sides) and fainter, for a tab that's open but not showing.
 */
const STROKE = 3.5;
const RADIUS = 10; // the node's own corner radius
/** fx, fy: how far along the top/bottom and the left/right sides a corner piece runs */
function cornerPaths(w: number, h: number, fx: number, fy: number) {
  const i = STROKE / 2; // the stroke sits inside the node, like a border
  const r = RADIUS - i;
  const L = i, T = i, R = w - i, B = h - i;
  const sx = w * fx, sy = h * fy;
  return [
    `M${L} ${sy}V${T + r}A${r} ${r} 0 0 1 ${L + r} ${T}H${sx}`,
    `M${w - sx} ${T}H${R - r}A${r} ${r} 0 0 1 ${R} ${T + r}V${sy}`,
    `M${R} ${h - sy}V${B - r}A${r} ${r} 0 0 1 ${R - r} ${B}H${w - sx}`,
    `M${sx} ${B}H${L + r}A${r} ${r} 0 0 1 ${L} ${B - r}V${h - sy}`,
  ].join('');
}
const CORNERS = { showing: cornerPaths(NODE_W, NODE_H, 1 / 3, 1 / 3), parked: cornerPaths(NODE_W, NODE_H, 0.18, 0.25) };
function CornerOutline({ kind }: { kind: 'showing' | 'parked' }) {
  return (
    <svg className={`lnode-corners ${kind}`} viewBox={`0 0 ${NODE_W} ${NODE_H}`} aria-hidden="true">
      <path d={CORNERS[kind]} />
    </svg>
  );
}

function HiddenBadge({ id }: { id: string }) {
  const hidden = useLoom((s) => countHiddenChildren(s.nodes, s.children, id));
  if (!hidden) return null;
  return <span className="lnode-hidden">+{hidden} hidden</span>;
}

export const LoomNodeView = memo(function LoomNodeView({ id, data }: NodeProps<LoomFlowNode>) {
  const node = useLoom((s) => s.nodes[id]);
  const picked = useUi((s) => s.selection.includes(id));
  const linked = useUi((s) => s.linkHover === id);
  const g = useNodeGestures(id);
  const [expanded, setExpanded] = useState(false);
  const expandTimer = useRef<number>();
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => window.clearTimeout(expandTimer.current), []);

  const textLen = node ? node.messages.reduce((acc, m) => acc + m.text.length, 0) : 0;
  useLayoutEffect(() => {
    if (!expanded) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [expanded, textLen]);

  if (!node) return null;
  const c = colorOf(data.color);
  const p = preview(node.messages);
  const hasText = node.messages.some((m) => m.text.trim().length > 0);
  const generating = node.messages.some((m) => m.generating);
  const style = {
    '--c': c.core,
    '--f': c.fringe,
    '--sel': data.selected === undefined ? undefined : colorOf(data.selected).core,
    '--sel-dark': data.selected === undefined ? undefined : colorOf(data.selected).dark,
    '--park': data.parked === undefined ? undefined : colorOf(data.parked).core,
  } as CSSProperties;

  const cancelExpand = () => {
    window.clearTimeout(expandTimer.current);
    setExpanded(false);
  };

  const onPointerEnter = (e: React.PointerEvent<HTMLDivElement>) => {
    g.onPointerEnter(e);
    if (e.pointerType !== 'mouse' || !hasText) return;
    window.clearTimeout(expandTimer.current);
    expandTimer.current = window.setTimeout(() => {
      const u = useUi.getState();
      if (u.forkDrag || u.menu || u.settingsMenu) return;
      setExpanded(true);
    }, EXPAND_DELAY_MS);
  };

  const onPointerLeave = () => {
    g.onPointerLeave();
    cancelExpand();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    window.clearTimeout(expandTimer.current);
    g.onPointerDown(e);
  };

  return (
    <div
      className={`lnode nopan nodrag${expanded ? ' nowheel' : ''}`}
      data-threaded={data.color !== undefined || undefined}
      data-selected={data.selected !== undefined || undefined}
      data-parked={data.parked !== undefined || undefined}
      data-picked={picked || undefined}
      data-linked={linked || undefined}
      data-generating={generating || undefined}
      data-expanded={expanded || undefined}
      style={style}
      onPointerDown={onPointerDown}
      onPointerMove={g.onPointerMove}
      onPointerUp={g.onPointerUp}
      onPointerCancel={g.onPointerCancel}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} />
      {!expanded && (data.selected !== undefined ? <CornerOutline kind="showing" /> : data.parked !== undefined && <CornerOutline kind="parked" />)}
      {expanded ? (
        <div
          className="lnode-expanded nowheel"
          onWheel={(e) => {
            if (!e.ctrlKey) e.stopPropagation();
          }}
        >
          <div
            ref={scrollRef}
            className={`lnode-scroll nowheel${node.settings ? ' has-robot' : ''}`}
            onPointerDown={(e) => {
              // Let native scrollbar dragging work without triggering node drag/capture
              const el = e.currentTarget;
              if (e.clientX >= el.getBoundingClientRect().left + el.clientWidth) e.stopPropagation();
            }}
          >
            {node.messages.map((m, i) =>
              m.text || m.generating ? (
                <div key={i} className={`lnode-msg by-${m.by}`}>
                  {m.text || <em className="lnode-empty">weaving…</em>}
                </div>
              ) : null,
            )}
          </div>
          {node.settings && (
            <button
              type="button"
              className="lnode-robot"
              title="what this was written with"
              aria-label="what this was written with"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                useUi.getState().set({ hover: null, menu: null, settingsMenu: { nodeId: id, x: r.right, y: r.top } });
              }}
            >
              <span style={{ maskImage: `url(${robotLines})`, WebkitMaskImage: `url(${robotLines})` }} />
            </button>
          )}
        </div>
      ) : p ? (
        <>
          <p className={`lnode-head by-${p.headBy}`}>
            {p.head || (generating ? <em className="lnode-empty">weaving…</em> : '')}
            {p.tail ? '…' : ''}
          </p>
          {p.tail && <p className={`lnode-tail by-${p.tailBy}`}>… {p.tail}</p>}
        </>
      ) : (
        <p className="lnode-head">
          <em className="lnode-empty">empty</em>
        </p>
      )}
      {/* the model wrote here: its robot (under the mouse) opens what this text was written with */}
      {!expanded && node.settings && (
        <button
          type="button"
          className="lnode-robot"
          title="what this was written with"
          aria-label="what this was written with"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            useUi.getState().set({ hover: null, menu: null, settingsMenu: { nodeId: id, x: r.right, y: r.top } });
          }}
        >
          <span style={{ maskImage: `url(${robotLines})`, WebkitMaskImage: `url(${robotLines})` }} />
        </button>
      )}
      <HiddenBadge id={id} />
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
});

export const RootNodeView = memo(function RootNodeView({ id }: NodeProps<RootFlowNode>) {
  const g = useNodeGestures(id);
  return (
    <div className="root-node nopan nodrag" {...g}>
      <Robot />
      <HiddenBadge id={id} />
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
});

/**
 * The loom's robot, from the hand drawing: two alpha masks cut from it (the ink lines and the
 * inside of the head), so CSS can colour each one.
 */
export function Robot() {
  return (
    <div className="robot" role="img" aria-label="the model">
      <span className="robot-fill" style={{ maskImage: `url(${robotFill})`, WebkitMaskImage: `url(${robotFill})` }} />
      <span className="robot-lines" style={{ maskImage: `url(${robotLines})`, WebkitMaskImage: `url(${robotLines})` }} />
    </div>
  );
}
