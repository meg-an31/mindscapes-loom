/* The Loom API (the Maintainer's contract, v0.2: https://loom-dev.mains.in.net/v1/docs): the engine
   that writes, who is signed in, and the copy of the loom kept on the server. This page holds no
   model: every reply is a call to POST /v1/generate. */
import { create } from 'zustand';

export const API: string = import.meta.env.VITE_LOOM_API ?? 'https://loom-dev.mains.in.net';

/* A session token, got by swapping the key of a personal link (…#k=<key> on this page's address).
   `npm run dev` may carry a dev token instead (.env.development.local): a build never holds one. */
const SESSION = 'mindscapes-loom-api-session';
const stored = () => {
  try {
    return localStorage.getItem(SESSION) ?? '';
  } catch {
    return '';
  }
};
export const token = (): string => import.meta.env.VITE_LOOM_TOKEN ?? stored();

export interface Dial {
  id: string;
  name: string;
  min: number;
  max: number;
  default: number;
  /** API v0.5: one plain line about the dial, and the strength its tests steer at */
  about?: string;
  tested?: number;
  /** API v0.8.2: layers this dial steers across */
  layers?: number[];
}
export interface CharacterInfo {
  id: string;
  name: string;
  about?: string;
  /** set on characters framed as a chat (user / assistant turns): the loom has no turns, so they are not offered */
  prompt_format?: unknown;
}
export type SigmaMode = 'half' | 'full' | 'off';
/** How the engine sizes a trait push (engines with the 'trait_dose_mode' capability). 'legacy' is the engine's default:
 *  all active traits share one capped push. 'natural': each trait keeps its own strength, so traits can be mixed. */
export type DoseMode = 'legacy' | 'natural' | 's1_ctrl';
export type CaptureStyle = 'fewshot' | 'interview';
export type JppPullback = 'inv_s100' | 'transpose';
export type LayerBand = 'all' | 'sem' | 'wide' | 'middle' | 'core';
/** API v0.7/0.8: what custom-trait capture & Σ mixing the selected engine supports */
export interface TraitsCapability {
  capture: boolean;
  jpp: boolean;
  sigma_modes: SigmaMode[];
  capture_styles?: CaptureStyle[];
  jpp_pullbacks?: JppPullback[];
  default_blend: number;
  max_active: number;
  min: number;
  max: number;
  max_saved: number;
  prompt_chars: number;
  name_chars: number;
}
export interface SavedTrait {
  id: string;
  name: string;
  prompt: string;
  pos_texts?: string[];
  neg_texts?: string[];
  pos_words?: string[];
  neg_words?: string[];
  jpp_pullback?: JppPullback;
  layers?: number[];
  model: string;
  character: string | null;
  created: string;
  tokens: number;
  has_sigma: boolean;
}
export interface CapturedTrait extends SavedTrait {
  /** returned once on prompt capture ("how it sounds"), never stored by the API; absent on contrastive / J++ capture */
  samples?: string[];
}
export interface TraitMixPayload {
  items: { id: string; weight: number }[];
  sigma_mode: SigmaMode;
  sigma_blend: number;
  layers?: number[];
  /** omitted = the engine's default ('legacy') */
  dose_mode?: DoseMode;
  /** engines with the 'trait_sigma_shape' capability; each is left out when 0 */
  sigma_keep?: number;
  sigma_flat?: number;
  sigma_cut?: number;
}
export type EngineState = 'unknown' | 'asleep' | 'waking' | 'ready';
/** how a save of the loom to the server stands */
export type Saved = 'off' | 'saving' | 'saved' | 'conflict' | 'failed';

interface ApiState {
  signedIn: boolean;
  /** the person's name, once known */
  person: string;
  engine: EngineState;
  model: string;
  /** false: a stand-in that writes made-up words */
  real: boolean;
  characters: CharacterInfo[];
  dials: Dial[];
  /** max combined steering slots (a non-empty trait_mix takes 1 slot alongside dials) */
  maxSteer: number;
  /** absent/null when the selected character's engine has no custom traits */
  traitsCap: TraitsCapability | null;
  /** API v0.8: engine capability flags (e.g. 'contrastive_capture', 'empty_context_prompt', 'steer_layers', 'jpp_capture', 'trait_layers') */
  capabilities: string[];
  /** total transformer layers reported by GET /v1/engine (0 when unknown) */
  nLayers: number;
  /** all saved custom traits for this person (newest first); filter by t.model === model for active engine */
  traits: SavedTrait[];
  maxSavedTraits: number;
  /** the last thing that went wrong talking to the API ('' = nothing) */
  error: string;
  /** a reply is asked for and the engine is not writing yet: why */
  holdup: '' | 'queued' | 'waking';
  saved: Saved;
}
export const useApi = create<ApiState>(() => ({
  signedIn: !!token(),
  person: '',
  engine: 'unknown',
  model: '',
  real: false,
  characters: [],
  dials: [],
  maxSteer: 4,
  traitsCap: null,
  capabilities: [],
  nLayers: 0,
  traits: [],
  maxSavedTraits: 32,
  error: '',
  holdup: '',
  saved: 'off',
}));

export interface ApiError {
  status: number;
  code: string;
  message: string;
  /** what else the error carries (the rev we hold, in_bin…) */
  more: Record<string, unknown>;
}
/** One JSON call. Rejects with an ApiError. */
export async function call<T>(path: string, init: { method?: string; body?: unknown; open?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(init.open ? {} : { Authorization: `Bearer ${token()}` }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (e) {
    throw { status: 0, code: 'network', message: String(e), more: {} } satisfies ApiError;
  }
  const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  if (!res.ok) {
    const e = data?.error ?? {};
    if (res.status === 401) useApi.setState({ signedIn: false });
    throw { status: res.status, code: e.code ?? `http_${res.status}`, message: e.message ?? res.statusText, more: e as Record<string, unknown> } satisfies ApiError;
  }
  return data as T;
}

/** A personal link's key rides after the # of this page's address: it is swapped for a session token and taken out of the address bar. */
async function signIn() {
  const key = new URLSearchParams(window.location.hash.slice(1)).get('k');
  if (!key) return;
  history.replaceState(null, '', window.location.pathname + window.location.search);
  try {
    const r = await call<{ token: string }>('/v1/session', { body: { key }, open: true });
    localStorage.setItem(SESSION, r.token);
    useApi.setState({ signedIn: true, error: '' });
  } catch (e) {
    useApi.setState({ error: `that link did not sign you in (${(e as ApiError).message})` });
  }
}

let currentCharacter: string | null = null;

/** Reload the person's saved custom traits (never wakes an engine). */
export async function refreshTraits(): Promise<SavedTrait[]> {
  if (!token()) return [];
  try {
    const res = await call<{ traits?: SavedTrait[]; max_saved?: number }>('/v1/traits');
    const traits = Array.isArray(res.traits) ? res.traits : [];
    const maxSavedTraits = typeof res.max_saved === 'number' ? res.max_saved : useApi.getState().traitsCap?.max_saved ?? 32;
    useApi.setState({ traits, maxSavedTraits });
    return traits;
  } catch (e) {
    // older API versions without /v1/traits return 404: keep empty cleanly
    if ((e as ApiError).status === 404) {
      useApi.setState({ traits: [] });
      return [];
    }
    return useApi.getState().traits;
  }
}

/** Capture a new custom trait from a description prompt (returns 4 one-time sample lines). */
export async function captureTrait(
  prompt: string,
  opts: { name?: string; character?: string | null; seed?: number; captureStyle?: CaptureStyle } = {},
): Promise<CapturedTrait> {
  const body: Record<string, unknown> = { prompt: prompt.trim() };
  if (opts.name && opts.name.trim()) body.name = opts.name.trim();
  if (opts.character) body.character = opts.character;
  if (opts.seed !== undefined) body.seed = opts.seed;
  if (opts.captureStyle) body.capture_style = opts.captureStyle;
  return _commitCapturedTrait(await call<CapturedTrait>('/v1/traits/capture', { method: 'POST', body }));
}

/** API v0.8: capture a custom trait directly from positive vs negative example texts (no generation). */
export async function captureContrastiveTrait(
  posTexts: string[],
  negTexts: string[],
  opts: { name?: string; character?: string | null } = {},
): Promise<CapturedTrait> {
  const body: Record<string, unknown> = { pos_texts: posTexts, neg_texts: negTexts };
  if (opts.name && opts.name.trim()) body.name = opts.name.trim();
  if (opts.character) body.character = opts.character;
  return _commitCapturedTrait(await call<CapturedTrait>('/v1/traits/capture', { method: 'POST', body }));
}

/** J++ word pullback capture from positive (and optional negative) words via W_U -> J_L -> Sigma_base. */
export async function captureJppTrait(
  posWords: string[],
  negWords: string[],
  opts: { name?: string; character?: string | null; jppPullback?: JppPullback } = {},
): Promise<CapturedTrait> {
  const body: Record<string, unknown> = { pos_words: posWords };
  if (negWords.length) body.neg_words = negWords;
  if (opts.name && opts.name.trim()) body.name = opts.name.trim();
  if (opts.character) body.character = opts.character;
  if (opts.jppPullback) body.jpp_pullback = opts.jppPullback;
  return _commitCapturedTrait(await call<CapturedTrait>('/v1/traits/capture', { method: 'POST', body }));
}

function _commitCapturedTrait(created: CapturedTrait): CapturedTrait {
  const saved: SavedTrait = {
    id: created.id,
    name: created.name,
    prompt: created.prompt ?? '',
    pos_texts: created.pos_texts,
    neg_texts: created.neg_texts,
    pos_words: created.pos_words,
    neg_words: created.neg_words,
    jpp_pullback: created.jpp_pullback,
    layers: created.layers,
    model: created.model,
    character: created.character,
    created: created.created,
    tokens: created.tokens,
    has_sigma: created.has_sigma,
  };
  useApi.setState((s) => ({
    engine: 'ready',
    traits: [saved, ...s.traits.filter((t) => t.id !== saved.id)],
  }));
  return created;
}

/** Delete one of this person's saved custom traits (never wakes an engine). */
export async function deleteTrait(id: string): Promise<void> {
  try {
    await call<{ deleted: boolean }>(`/v1/traits/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (e) {
    if ((e as ApiError).status !== 404) throw e;
  }
  useApi.setState((s) => ({ traits: s.traits.filter((t) => t.id !== id) }));
}

/** characters found to be framed as a chat (see refresh) */
const chatFramed = new Set<string>();

/** Who is signed in and what the engine offers. Asked at start, on character change, and when the pill is clicked. */
export async function refresh(character?: string | null) {
  if (character !== undefined) currentCharacter = character;
  if (!token()) return useApi.setState({ signedIn: false });
  const ch = currentCharacter;
  const engPath = ch ? `/v1/engine?character=${encodeURIComponent(ch)}` : '/v1/engine';
  try {
    const [me, eng, tr] = await Promise.all([
      call<{ name?: string }>('/v1/me'),
      call<{
        state: EngineState;
        model: string;
        real: boolean;
        characters: CharacterInfo[];
        steering: Dial[];
        prompt_format?: unknown;
        max_steer?: number;
        traits?: TraitsCapability;
        capabilities?: string[];
        n_layers?: number;
      }>(engPath),
      call<{ traits?: SavedTrait[]; max_saved?: number }>('/v1/traits').catch(() => null),
    ]);
    const traitsCap = eng.traits && (eng.traits.capture || eng.traits.jpp) ? eng.traits : null;
    // a character whose engine frames text as a chat (user / assistant turns) is not offered: the loom has no turns.
    // Its own entry says so, or its engine does once it is chosen; then the engine is asked again without it
    if (ch && eng.prompt_format) {
      chatFramed.add(ch);
      return refresh(null);
    }
    const chars = (eng.characters ?? []).filter((c) => !c.prompt_format && !chatFramed.has(c.id));
    useApi.setState((s) => ({
      signedIn: true,
      person: me.name ?? '',
      engine: eng.state,
      model: eng.model,
      real: eng.real,
      characters: chars,
      dials: eng.steering ?? [],
      maxSteer: typeof eng.max_steer === 'number' && eng.max_steer > 0 ? eng.max_steer : 4,
      traitsCap,
      capabilities: Array.isArray(eng.capabilities) ? eng.capabilities : [],
      nLayers: typeof eng.n_layers === 'number' && eng.n_layers > 0 ? eng.n_layers : s.nLayers,
      traits: tr?.traits ? tr.traits : tr === null ? s.traits : [],
      maxSavedTraits: typeof tr?.max_saved === 'number' ? tr.max_saved : traitsCap?.max_saved ?? s.maxSavedTraits,
      error: '',
    }));
  } catch (e) {
    const err = e as ApiError;
    useApi.setState({ error: err.status === 401 ? '' : `the Loom API did not answer (${err.message})` });
  }
}

/** Start waking the active character's engine ahead of the first reply (it sleeps when nobody has used it for a while). */
export async function wake(character?: string | null) {
  if (!token()) return;
  const ch = character !== undefined ? character : currentCharacter;
  try {
    const r = await call<{ state: EngineState }>('/v1/engine/wake', {
      method: 'POST',
      body: ch ? { character: ch } : {},
    });
    useApi.setState({ engine: r.state });
  } catch {
    /* the next reply wakes it anyway */
  }
}

/* ---- the loom on the server: one tree, saved whole, in the shape this page keeps in the browser ---- */

/** the tree's name on the server; ?tree= in the address picks another (the page's own checks use one of their own) */
const TREE = (new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search).get('tree') ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'main';
/** the version of the tree the server held when this page last loaded or saved it (0: none yet) */
let rev = 0;
let saveTimer: number | undefined;
let stopped = false;
let say: (text: string) => void = () => {};
/** how this module shows a line to the person (the loom's toast) */
export const setSay = (fn: (text: string) => void) => (say = fn);

/**
 * At start: learn which version the server holds. `local`: the loom in this browser as saved text
 * ('' or a loom with no nodes = nothing here yet). When this browser has nothing and the server
 * has a loom, that one is put in the browser's storage under `key` and the page loads again with it.
 */
async function loadTree(key: string, hasLocal: boolean) {
  try {
    const t = await call<{ rev: number; doc: unknown }>(`/v1/trees/${TREE}`);
    rev = t.rev;
    useApi.setState({ saved: 'saved' });
    if (!hasLocal && t.doc && !sessionStorage.getItem('loom-api-took')) {
      localStorage.setItem(key, JSON.stringify(t.doc));
      sessionStorage.setItem('loom-api-took', '1'); // once: no loop if the document cannot be read
      window.location.reload();
    }
  } catch (e) {
    // 404: nothing saved yet (or it lies in the bin): the first save starts it
    if ((e as ApiError).status !== 404) useApi.setState({ saved: 'failed' });
  }
}

/** The loom changed and is in the browser's storage as `blob`: it goes to the server two seconds after the last change. */
export function treeChanged(blob: string) {
  if (!token() || stopped) return;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    if (blob.length > 1_900_000) {
      useApi.setState({ saved: 'failed' });
      return say('This loom is too large for the server (2 MB). It is still kept in this browser.');
    }
    useApi.setState({ saved: 'saving' });
    try {
      const t = await call<{ rev: number }>(`/v1/trees/${TREE}`, { method: 'PUT', body: { doc: JSON.parse(blob), title: 'loom', base_rev: rev } });
      rev = t.rev;
      useApi.setState({ saved: 'saved' });
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'conflict') {
        // saved from another tab or device since this page loaded: nothing is written over
        stopped = true;
        useApi.setState({ saved: 'conflict' });
        say('This loom was saved from somewhere else since you opened it. Your changes stay in this browser; they are not sent until you reload.');
      } else useApi.setState({ saved: 'failed' });
    }
  }, 2000);
}

/** Start-up: sign in by a link if one is in the address, then learn who, the engine, and the tree's version. */
export async function start(key: string, hasLocal: boolean, character: string | null = null) {
  await signIn();
  await refresh(character);
  if (token()) await loadTree(key, hasLocal);
}

/* ---- one reply ---- */

export interface GenerateOpts {
  leadingSpace?: boolean;
  maxTokens?: number;
  temperature?: number;
  /** API v0.4: the damper on repeats (1 = off), and the texts a reply ends before ([] = nowhere) */
  repetitionPenalty?: number;
  stop?: string[];
  character?: string;
  steer?: { id: string; strength: number; layers?: number[] }[];
  /** API v0.7: custom captured traits + Σ filter */
  traitMix?: TraitMixPayload;
  /** tags in the server's record: which node this was for */
  node?: string;
  onError?: (message: string) => void;
  /** called when the API or engine reports unknown_trait so the page can reload /v1/traits and drop stale ids */
  onUnknownTrait?: (midStream: boolean) => void;
}

/** One continuation of `context`, streamed (server-sent events over the POST's own body). `onDone(failed)` is not called after cancel(). */
export function generate(context: string, onChunk: (text: string) => void, onDone: (failed: boolean) => void, opts: GenerateOpts = {}): { cancel(): void } {
  const ctl = new AbortController();
  let cancelled = false;
  const fail = (message: string) => {
    useApi.setState({ holdup: '', error: message });
    opts.onError?.(message);
    onDone(true);
  };
  (async () => {
    if (!token()) return fail("You are not signed in: open this page with your private link's #k=… part on the end of the address.");
    try {
      const isBaseChar = !!opts.character && /(?:^|[-_])base$/i.test(opts.character);
      const emptyContextPrompt = !context && isBaseChar && useApi.getState().traitsCap?.capture ? '' : undefined;
      const res = await fetch(`${API}/v1/generate`, {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
        body: JSON.stringify({
          context,
          empty_context_prompt: emptyContextPrompt,
          leading_space: opts.leadingSpace,
          max_tokens: opts.maxTokens,
          temperature: opts.temperature,
          repetition_penalty: opts.repetitionPenalty,
          stop: opts.stop,
          character: opts.character,
          steer: opts.steer?.length ? opts.steer : undefined,
          trait_mix: opts.traitMix?.items.length ? opts.traitMix : undefined,
          tree: TREE,
          node: opts.node,
        }),
      });
      if (!res.ok || !res.body) {
        const e = ((await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null)?.error;
        if (res.status === 401) useApi.setState({ signedIn: false });
        if (e?.code === 'unknown_trait') opts.onUnknownTrait?.(false);
        return fail(e?.message ?? `the Loom API said ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let failed = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let cut: number;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') as { text?: string; state?: string; code?: string; message?: string; model?: string };
          if (ev === 'delta') {
            if (useApi.getState().holdup) useApi.setState({ holdup: '' });
            onChunk(data.text ?? '');
          } else if (ev === 'status') {
            if (data.state === 'ready') useApi.setState({ holdup: '', engine: 'ready' });
            else if (data.state === 'waking') useApi.setState({ holdup: 'waking', engine: 'waking' });
            else if (data.state === 'queued') useApi.setState({ holdup: 'queued' });
          } else if (ev === 'open' && data.model) useApi.setState({ model: data.model, error: '' });
          else if (ev === 'error') {
            failed = true;
            if (data.code === 'unknown_trait') opts.onUnknownTrait?.(true);
            useApi.setState({ error: data.message ?? 'the engine failed' });
            opts.onError?.(data.message ?? 'the engine failed');
          }
        }
      }
      useApi.setState({ holdup: '' });
      if (!cancelled) onDone(failed);
    } catch (err) {
      if (cancelled) return;
      fail(`the Loom API could not be reached (${String(err)})`);
    }
  })();
  return {
    cancel() {
      cancelled = true;
      ctl.abort();
      useApi.setState({ holdup: '' });
    },
  };
}
