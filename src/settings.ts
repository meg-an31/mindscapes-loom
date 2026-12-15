/* How the engine writes: the choices in the ⋮ menu that hold for every reply from now on. A node
   remembers the settings its text was written under; text written under other settings goes into
   a new node, so one node is always one way of writing. */
import { create } from 'zustand';
import {
  refresh,
  refreshTraits,
  useApi,
  type CaptureStyle,
  type Dial,
  type DoseMode,
  type GenerateOpts,
  type LayerBand,
  type SigmaMode,
} from './api';

export interface TraitMixSettings {
  items: Record<string, number>;
  sigmaMode: SigmaMode;
  sigmaBlend: number;
  layerBand?: LayerBand;
  /** absent = 'legacy' (every node written before the dose row existed) */
  doseMode?: DoseMode;
  /** covariance shaping (absent = 0): share of the plain direction kept, flattening of the built-in covariance, loudest built-in directions cut */
  keep?: number;
  flat?: number;
  cut?: number;
  /** id of the saved trait used only as a "world": its covariance filters the push, at a weight too small to push */
  world?: string;
}

export interface NodeSettings {
  model: string;
  temperature: number;
  /** how many tokens a reply may be; null = the API's own length (150) */
  tokens: number | null;
  /** the damper on repeats (1 = off) and the text a reply ends before ('' = nowhere); a node from before these has neither: REPEAT and '' */
  repeat?: number;
  stop?: string;
  /** a character of the engine (an id from the API), or none */
  character: string | null;
  /** the steering dials that are not at rest: id -> strength */
  dials: Record<string, number>;
  /** API v0.8.2: optional layer-band override per active dial (omitted when 'all') */
  dialBands?: Record<string, LayerBand>;
  /** API v0.7: custom captured traits + Σ filter (omitted when empty) */
  traitMix?: TraitMixSettings;
}

export const LAYER_BANDS: LayerBand[] = ['all', 'sem', 'wide', 'middle', 'core'];
export const layerBandLabel = (b: LayerBand) => (b === 'middle' ? 'mid' : b);

/** Resolve a named layer band ('sem'/'wide'/'middle'/'core') into a strict subset of sorted `available` layers, or undefined for 'all'. */
export function bandLayers(band: LayerBand | undefined, available: number[], totalLayers?: number): number[] | undefined {
  if (!band || band === 'all' || available.length <= 1) return undefined;
  const sortedL = [...new Set(available)].sort((a, b) => a - b);
  const maxL = sortedL[sortedL.length - 1];
  const nTot = totalLayers && totalLayers > maxL ? totalLayers : Math.max(maxL + 1, maxL + sortedL[0], sortedL.length);
  let sub: number[];
  if (band === 'sem') {
    const lo = nTot === 32 ? 4 : Math.round(nTot * 0.125);
    const hi = nTot === 32 ? 16 : Math.round(nTot * 0.5);
    sub = sortedL.filter((l) => l >= lo && l <= hi);
  } else if (band === 'wide') {
    const lo = Math.round(nTot * 0.125);
    const hi = Math.round(nTot * 0.875) - 1;
    sub = sortedL.filter((l) => l >= lo && l <= hi);
  } else if (band === 'middle') {
    const lo = nTot === 32 ? 10 : Math.round(nTot * 0.3125);
    const hi = nTot === 32 ? 22 : Math.round(nTot * 0.6875);
    sub = sortedL.filter((l) => l >= lo && l <= hi);
  } else {
    const targets = nTot === 32 ? [12, 16, 20] : [Math.round(nTot * 0.375), Math.round(nTot * 0.5), Math.round(nTot * 0.625)];
    const picked = new Set<number>();
    for (const t of targets) {
      let best = sortedL[0];
      let bestD = Math.abs(best - t);
      for (const l of sortedL) {
        const dist = Math.abs(l - t);
        if (dist < bestD) {
          best = l;
          bestD = dist;
        }
      }
      picked.add(best);
    }
    sub = [...picked].sort((a, b) => a - b);
  }
  if (!sub.length || sub.length >= sortedL.length) return undefined;
  return sub;
}

/** Strict-subset layer bands applicable to a given sorted layer list (always starts with 'all'). */
export function availableLayerBands(available: number[]): { band: LayerBand; count: number; layers?: number[] }[] {
  const sortedL = [...new Set(available)].sort((a, b) => a - b);
  const out: { band: LayerBand; count: number; layers?: number[] }[] = [{ band: 'all', count: sortedL.length }];
  const seen = new Set<string>([sortedL.join(',')]);
  for (const b of ['wide', 'middle', 'core'] as LayerBand[]) {
    const sub = bandLayers(b, sortedL);
    if (sub && sub.length > 0) {
      const k = sub.join(',');
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ band: b, count: sub.length, layers: sub });
      }
    }
  }
  return out;
}

export const TEMPERATURES = [0, 0.3, 0.8, 1, 1.3];
/** 1 = token by token */
export const TOKEN_COUNTS: (number | null)[] = [1, 5, 20, 50, null];
/** API v0.4: the repeat damper and where a reply ends, sent with every reply */
export const REPEAT = 1.1;
export const REPEATS = [1, 1.05, 1.1, 1.2, 1.3];
export const STOPS: [string, string][] = [['', 'nowhere'], ['\n\n', 'a blank line'], ['\n', 'a new line']];
export const stopWords = (s: string) => STOPS.find(([t]) => t === s)?.[1] ?? JSON.stringify(s);
export const SIGMA_BLENDS = [0, 0.25, 0.5, 0.75, 1];

type GenFields = {
  temperature: number;
  tokens: number | null;
  repeat: number;
  stop: string;
  character: string | null;
  dials: Record<string, number>;
  dialBands: Record<string, LayerBand>;
  traitMix: Record<string, number>;
  sigmaMode: SigmaMode;
  sigmaBlend: number;
  traitLayerBand: LayerBand;
  traitDose: DoseMode;
  traitWorld: string | null;
  traitKeep: number;
  traitFlat: number;
  traitCut: number;
  captureStyle: CaptureStyle;
};

interface GenState extends GenFields {
  set(p: Partial<GenFields>): void;
}

const isLayerBand = (v: unknown): v is LayerBand => v === 'all' || v === 'sem' || v === 'wide' || v === 'middle' || v === 'core';
const cleanBands = (d: Record<string, LayerBand>): Record<string, LayerBand> =>
  Object.fromEntries(Object.entries(d).filter(([, v]) => isLayerBand(v) && v !== 'all'));

const round2 = (x: number) => Math.round(x * 100) / 100;
const cleanMap = (d: Record<string, number>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(d)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v !== 0)
      .map(([k, v]) => [k, round2(v)]),
  );

const KEY = 'mindscapes-loom-api-gen-v1';
function saved(): GenFields {
  const d: GenFields = {
    temperature: 0.8,
    tokens: null,
    repeat: REPEAT,
    stop: '',
    character: null,
    dials: {},
    dialBands: {},
    traitMix: {},
    sigmaMode: 'off',
    sigmaBlend: 0,
    traitLayerBand: 'all',
    traitDose: 's1_ctrl',
    traitWorld: null,
    traitKeep: 0,
    traitFlat: 0,
    traitCut: 0,
    captureStyle: 'fewshot',
  };
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (typeof o.temperature === 'number' && o.temperature >= 0 && o.temperature <= 2) d.temperature = o.temperature;
    if (o.tokens === null || (Number.isInteger(o.tokens) && o.tokens > 0)) d.tokens = o.tokens ?? null;
    if (typeof o.repeat === 'number' && o.repeat >= 0.5 && o.repeat <= 2) d.repeat = o.repeat;
    if (typeof o.stop === 'string' && o.stop.length <= 64) d.stop = o.stop;
    if (typeof o.character === 'string') d.character = o.character;
    if (o.dials && typeof o.dials === 'object') d.dials = cleanMap(o.dials as Record<string, number>);
    if (o.dialBands && typeof o.dialBands === 'object') d.dialBands = cleanBands(o.dialBands as Record<string, LayerBand>);
    if (o.traitMix && typeof o.traitMix === 'object') d.traitMix = cleanMap(o.traitMix as Record<string, number>);
    if (isLayerBand(o.traitLayerBand)) d.traitLayerBand = o.traitLayerBand;
    // stored as `traitDoseMode`: `traitDose` was written for a few minutes on 30 Nov while natural was the default, and is not read
    if (o.traitDoseMode === 'legacy' || o.traitDoseMode === 'natural' || o.traitDoseMode === 's1_ctrl') d.traitDose = o.traitDoseMode;
    if (o.captureStyle === 'fewshot' || o.captureStyle === 'interview') d.captureStyle = o.captureStyle;
  } catch {
    /* no storage: the choices last until the page closes */
  }
  return d;
}

export const useGen = create<GenState>((set, get) => ({
  ...saved(),
  set(p) {
    const prevChar = get().character;
    const patch: Partial<GenFields> = { ...p };
    if (p.dials) patch.dials = cleanMap(p.dials);
    if (p.dialBands) patch.dialBands = cleanBands(p.dialBands);
    if (p.traitMix) patch.traitMix = cleanMap(p.traitMix);
    set(patch);
    try {
      const { temperature, tokens, repeat, stop, character, dials, dialBands, traitMix, sigmaMode, sigmaBlend, traitLayerBand, traitDose, traitWorld, traitKeep, traitFlat, traitCut, captureStyle } = get();
      localStorage.setItem(KEY, JSON.stringify({ temperature, tokens, repeat, stop, character, dials, dialBands, traitMix, sigmaMode, sigmaBlend, traitLayerBand, traitDoseMode: traitDose, traitWorld, traitKeep, traitFlat, traitCut, captureStyle }));
    } catch {
      /* see saved() */
    }
    // Switching character can switch engines (and thus model, dials, and custom-trait capability).
    if ('character' in p && p.character !== prevChar) void refresh(p.character ?? null);
  },
}));

const sorted = (d: Record<string, number>) => Object.fromEntries(Object.entries(d).filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b)));

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Active custom traits valid for the currently selected engine, clamped to its limits. */
export function activeTraitItems(
  mix: Record<string, number>,
  api = useApi.getState(),
): Record<string, number> {
  const cap = api.traitsCap;
  if (!cap?.capture) return {};
  const valid = new Set(api.traits.filter((t) => !api.model || t.model === api.model).map((t) => t.id));
  const out: Record<string, number> = {};
  let count = 0;
  for (const [id, raw] of Object.entries(mix)) {
    if (!valid.has(id) || !Number.isFinite(raw) || raw === 0) continue;
    const w = round2(clamp(raw, cap.min, cap.max));
    if (w === 0) continue;
    out[id] = w;
    if (++count >= cap.max_active) break;
  }
  return sorted(out);
}

/** Called when /v1/generate reports unknown_trait: reloads /v1/traits and drops missing ids from active mix. */
export async function handleUnknownTrait(midStream: boolean) {
  const fresh = await refreshTraits();
  const g = useGen.getState();
  if (midStream) {
    // The real engine lost its own copy even if the API still lists it: clear active mix so the user isn't stuck.
    if (Object.keys(g.traitMix).length || g.traitWorld) g.set({ traitMix: {}, traitWorld: null });
    return;
  }
  const ids = new Set(fresh.map((t) => t.id));
  if (g.traitWorld && !ids.has(g.traitWorld)) g.set({ traitWorld: null });
  const kept = Object.fromEntries(Object.entries(g.traitMix).filter(([id]) => ids.has(id)));
  if (Object.keys(kept).length !== Object.keys(g.traitMix).length) g.set({ traitMix: kept });
}

/** A "world" rides in the mix at this weight: enough for the engine to use its covariance, too little to push. */
export const WORLD_WEIGHT = 0.02;
/** The plain lines a pasted world is contrasted with when it is saved (they only shape its tiny push, not its covariance). */
export const WORLD_PLAIN_LINES = [
  'The meeting is at three on Tuesday.',
  'Please send the report by the end of the day.',
  'The shop opens at nine and closes at five.',
  'He parked the car and went inside.',
  'I need to buy milk and bread.',
  'The form has to be signed twice.',
  'She answered the phone and wrote down the number.',
  'The bus was ten minutes late.',
];
/** Cut a pasted passage into at most 8 pieces of at most `maxChars`, at sentence ends where it can (the engine's limits for examples). */
export function worldChunks(text: string, maxChars = 500): string[] {
  const lim = Math.max(80, Math.min(480, maxChars));
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return [];
  const sents = flat.match(/[^.!?]+[.!?]+["”’')\]]*\s*|[^.!?]+$/g) ?? [flat];
  const out: string[] = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (const raw of sents) {
    let s = raw.trim();
    while (s.length > lim) {
      // one sentence longer than a piece: cut it at the last space that fits
      push();
      const at = s.lastIndexOf(' ', lim);
      out.push(s.slice(0, at > 40 ? at : lim).trim());
      s = s.slice(at > 40 ? at : lim).trim();
      if (out.length >= 8) return out.slice(0, 8);
    }
    if (cur && cur.length + 1 + s.length > lim) push();
    if (out.length >= 8) return out.slice(0, 8);
    cur = cur ? `${cur} ${s}` : s;
  }
  push();
  return out.slice(0, 8);
}
/** The world in use: a saved trait on this engine's model that carries a covariance; null when none is chosen or it is gone. */
export function worldTraitId(g = useGen.getState(), a = useApi.getState()): string | null {
  if (!g.traitWorld || !a.traitsCap) return null;
  const t = a.traits.find((x) => x.id === g.traitWorld);
  return t && t.has_sigma && (!a.model || t.model === a.model) ? t.id : null;
}

/** The settings a reply that starts now is written under. Only characters, dials and traits the engine offers count. */
export function settingsNow(): NodeSettings {
  const g = useGen.getState();
  const a = useApi.getState();
  const character = a.characters.some((c) => c.id === g.character) ? g.character : null;
  const rawDials = sorted(Object.fromEntries(Object.entries(g.dials).filter(([id]) => a.dials.some((d) => d.id === id))));
  const items = activeTraitItems(g.traitMix, a);
  const hasTraits = Object.keys(items).length > 0 && a.traitsCap != null;
  // A non-empty trait_mix takes 1 slot of max_steer alongside dials.
  const dialEntries = Object.entries(rawDials);
  const maxDials = Math.max(0, a.maxSteer - (hasTraits ? 1 : 0));
  const dials = Object.fromEntries(dialEntries.slice(0, maxDials));
  const cap = a.traitsCap;
  const sigmaMode: SigmaMode = cap?.sigma_modes.includes(g.sigmaMode) ? g.sigmaMode : cap?.sigma_modes[0] ?? 'half';
  // a world counts only beside at least one pushing trait, and needs a free place in the mix unless it already pushes
  const worldId = worldTraitId(g, a);
  const world = hasTraits && worldId && cap && (worldId in items || Object.keys(items).length < cap.max_active) ? worldId : undefined;
  const sigmaBlend = round2(clamp(g.sigmaBlend, 0, 1));
  const canSteerLayers = a.capabilities.includes('steer_layers');
  const dialBandsEntries = canSteerLayers
    ? Object.entries(g.dialBands ?? {}).filter(([id, b]) => id in dials && b !== 'all')
    : [];
  const dialBands = dialBandsEntries.length ? (Object.fromEntries(dialBandsEntries.sort(([x], [y]) => x.localeCompare(y))) as Record<string, LayerBand>) : undefined;
  const traitBand: LayerBand | undefined = a.capabilities.includes('trait_layers') && g.traitLayerBand !== 'all' ? g.traitLayerBand : undefined;
  // only engines that say they take a dose mode are sent one; 'legacy' is their default, so it is left out
  const traitDose: DoseMode | undefined = a.capabilities.includes('trait_dose_mode') && g.traitDose !== 'legacy' ? g.traitDose : undefined;
  // covariance shaping: only on engines that list it, only with the covariance on; flat and cut act on the built-in
  // covariance (full-rank prose / passage-mean), which the engine has on natural and thermostat (s1_ctrl) doses
  const canShape = a.capabilities.includes('trait_sigma_shape') && sigmaMode !== 'off';
  const canBuiltInShape = canShape && (traitDose === 'natural' || traitDose === 's1_ctrl');
  const keep = canShape && g.traitKeep > 0 ? round2(clamp(g.traitKeep, 0, 1)) : undefined;
  const flat = canBuiltInShape && g.traitFlat > 0 ? round2(clamp(g.traitFlat, 0, 1)) : undefined;
  const cut = canBuiltInShape && g.traitCut > 0 ? Math.min(32, Math.round(g.traitCut)) : undefined;
  return {
    model: a.model || 'the engine',
    temperature: g.temperature,
    tokens: g.tokens,
    repeat: g.repeat,
    stop: g.stop,
    character,
    dials,
    ...(dialBands ? { dialBands } : {}),
    ...(hasTraits ? { traitMix: { items, sigmaMode, sigmaBlend, ...(traitBand ? { layerBand: traitBand } : {}), ...(traitDose ? { doseMode: traitDose } : {}), ...(world ? { world } : {}), ...(keep ? { keep } : {}), ...(flat ? { flat } : {}), ...(cut ? { cut } : {}) } } : {}),
  };
}

const normMix = (m?: TraitMixSettings) => {
  if (!m) return '';
  const items = sorted(m.items ?? {});
  if (!Object.keys(items).length) return '';
  return JSON.stringify({ items, sigmaMode: m.sigmaMode, sigmaBlend: round2(m.sigmaBlend), layerBand: m.layerBand ?? 'all', doseMode: m.doseMode ?? 'legacy', world: m.world ?? '', keep: m.keep ?? 0, flat: m.flat ?? 0, cut: m.cut ?? 0 });
};

const normBands = (b?: Record<string, LayerBand>) =>
  JSON.stringify(Object.fromEntries(Object.entries(b ?? {}).filter(([, v]) => v && v !== 'all').sort(([x], [y]) => x.localeCompare(y))));

export const sameSettings = (a: NodeSettings, b: NodeSettings) =>
  a.temperature === b.temperature &&
  a.tokens === b.tokens &&
  (a.repeat ?? REPEAT) === (b.repeat ?? REPEAT) &&
  (a.stop ?? '') === (b.stop ?? '') &&
  a.character === b.character &&
  JSON.stringify(sorted(a.dials ?? {})) === JSON.stringify(sorted(b.dials ?? {})) &&
  normBands(a.dialBands) === normBands(b.dialBands) &&
  normMix(a.traitMix) === normMix(b.traitMix);

export const optsOf = (s: NodeSettings): GenerateOpts => {
  const a = useApi.getState();
  const items = Object.entries(s.traitMix?.items ?? {})
    .filter(([, w]) => w !== 0)
    .map(([id, weight]) => ({ id, weight }));
  const worldInMix = s.traitMix?.world;
  if (items.length && worldInMix && !items.some((it) => it.id === worldInMix) && a.traits.some((t) => t.id === worldInMix)) items.push({ id: worldInMix, weight: WORLD_WEIGHT });
  const stop = s.stop ? [s.stop] : [];
  const canSteerLayers = a.capabilities.includes('steer_layers');
  const steer = Object.entries(s.dials).map(([id, strength]) => {
    const dial = a.dials.find((x) => x.id === id);
    const band = s.dialBands?.[id];
    const sub = canSteerLayers && dial?.layers?.length ? bandLayers(band, dial.layers, a.nLayers) : undefined;
    return sub ? { id, strength, layers: sub } : { id, strength };
  });
  let traitLayers: number[] | undefined;
  if (items.length && s.traitMix?.layerBand && s.traitMix.layerBand !== 'all' && a.capabilities.includes('trait_layers')) {
    const layerSets = items
      .map((it) => a.traits.find((t) => t.id === it.id)?.layers)
      .filter((ls): ls is number[] => Array.isArray(ls) && ls.length > 0);
    let common: number[];
    if (layerSets.length === items.length) {
      common = layerSets[0].filter((l) => layerSets.every((ls) => ls.includes(l))).sort((x, y) => x - y);
    } else {
      const nl = a.nLayers > 0 ? a.nLayers : 32;
      common = Array.from({ length: nl }, (_, i) => i);
    }
    traitLayers = bandLayers(s.traitMix.layerBand, common, a.nLayers);
  }
  return {
    temperature: s.temperature,
    maxTokens: s.tokens ?? undefined,
    repetitionPenalty: s.repeat ?? REPEAT,
    stop,
    character: s.character ?? undefined,
    steer,
    traitMix:
      items.length && s.traitMix
        ? {
            items,
            sigma_mode: s.traitMix.sigmaMode,
            sigma_blend: s.traitMix.sigmaBlend,
            ...(traitLayers ? { layers: traitLayers } : {}),
            ...(s.traitMix.doseMode && s.traitMix.doseMode !== 'legacy' && a.capabilities.includes('trait_dose_mode') ? { dose_mode: s.traitMix.doseMode } : {}),
            ...(a.capabilities.includes('trait_sigma_shape')
              ? {
                  ...(s.traitMix.keep ? { sigma_keep: s.traitMix.keep } : {}),
                  ...(s.traitMix.flat ? { sigma_flat: s.traitMix.flat } : {}),
                  ...(s.traitMix.cut ? { sigma_cut: s.traitMix.cut } : {}),
                }
              : {}),
          }
        : undefined,
  };
};

/** Make a node's settings the ones in use. */
export function applySettings(s: NodeSettings) {
  useGen.getState().set({
    temperature: s.temperature,
    tokens: s.tokens,
    repeat: s.repeat ?? REPEAT,
    stop: s.stop ?? '',
    character: s.character,
    dials: { ...(s.dials ?? {}) },
    dialBands: { ...(s.dialBands ?? {}) },
    traitMix: { ...(s.traitMix?.items ?? {}) },
    ...(s.traitMix
      ? {
          sigmaMode: s.traitMix.sigmaMode,
          sigmaBlend: s.traitMix.sigmaBlend,
          traitLayerBand: s.traitMix.layerBand ?? 'all',
          traitDose: s.traitMix.doseMode ?? 'legacy',
          traitWorld: s.traitMix.world ?? null,
          traitKeep: s.traitMix.keep ?? 0,
          traitFlat: s.traitMix.flat ?? 0,
          traitCut: s.traitMix.cut ?? 0,
        }
      : {}),
  });
}

export const tokensWords = (n: number | null) => (n === null ? 'until it stops' : n === 1 ? 'token by token' : `${n} tokens`);
const nameOf = (list: { id: string; name: string }[], id: string) => list.find((x) => x.id === id)?.name ?? id;
export const sigmaModeLabel = (m: SigmaMode) => (m === 'half' ? 'Σ^.5' : m === 'full' ? 'Σ' : 'off');
export const DOSE_MODES: DoseMode[] = ['legacy', 'natural', 's1_ctrl'];
/** choices for the three covariance-shaping rows */
export const KEEP_STEPS = [0, 0.25, 0.5, 0.75];
export const FLAT_STEPS = [0, 0.5, 1];
export const CUT_STEPS = [0, 2, 5, 10];
export const doseModeLabel = (m: DoseMode) => (m === 'natural' ? 'natural' : m === 's1_ctrl' ? 'thermostat' : 'legacy');
/** A node's settings as lines of "name: value", for its menu. */
export function settingsLines(s: NodeSettings): [string, string][] {
  const a = useApi.getState();
  const mixEntries = Object.entries(s.traitMix?.items ?? {});
  return [
    ['model', s.model],
    ['temperature', String(s.temperature)],
    ['writes', tokensWords(s.tokens)],
    ['repeat damper', String(s.repeat ?? REPEAT)],
    ['ends at', stopWords(s.stop ?? '')],
    ['character', s.character ? nameOf(a.characters, s.character) : 'none'],
    ...Object.entries(s.dials ?? {}).map(([id, v]): [string, string] => {
      const b = s.dialBands?.[id];
      return [nameOf(a.dials, id), `${v > 0 ? '+' : ''}${v}${b && b !== 'all' ? ` · ${layerBandLabel(b)}` : ''}`];
    }),
    ...mixEntries.map(([id, v]): [string, string] => [nameOf(a.traits, id), (v > 0 ? '+' : '') + v]),
    ...(mixEntries.length && s.traitMix
      ? ([
          ...(s.traitMix.sigmaMode !== 'off' ? [['covariance', sigmaModeLabel(s.traitMix.sigmaMode)] as [string, string]] : []),
          ...(s.traitMix.sigmaMode !== 'off' ? [['trait covariance share', `${Math.round(s.traitMix.sigmaBlend * 100)}%`] as [string, string]] : []),
          ...(s.traitMix.layerBand && s.traitMix.layerBand !== 'all' ? [['layers', layerBandLabel(s.traitMix.layerBand)] as [string, string]] : []),
          ...(a.capabilities.includes('trait_dose_mode') ? [['dose', doseModeLabel(s.traitMix.doseMode ?? 'legacy')] as [string, string]] : []),
        ] as [string, string][])
      : []),
  ];
}

export function setTraitWeight(mix: Record<string, number>, id: string, weight: number, min = -2, max = 2): Record<string, number> {
  const w = round2(clamp(weight, min, max));
  if (w === 0) {
    const next = { ...mix };
    delete next[id];
    return next;
  }
  return { ...mix, [id]: w };
}

export function stepTraitWeight(mix: Record<string, number>, id: string, delta: number, min = -2, max = 2): Record<string, number> {
  const step = max - min <= 1 ? 0.25 : 0.5;
  const cur = mix[id] ?? 0;
  return setTraitWeight(mix, id, cur + delta * step, min, max);
}

/** The strengths a dial can be set to in the menu: a few steps each way inside its range, and its rest. */
export function dialSteps(d: { min: number; max: number; default: number; tested?: number }): number[] {
  const parts = [0.125, 0.25, 0.5, 0.75, 1];
  const steps = [...new Set([...parts.map((f) => Number((f * d.min).toPrecision(2))), 0, ...(d.tested == null ? [] : [d.tested]), ...parts.map((f) => Number((f * d.max).toPrecision(2)))])]
    .filter((x) => x >= d.min && x <= d.max)
    .sort((a, b) => a - b);
  return steps.includes(d.default) ? steps : [...steps, d.default].sort((a, b) => a - b);
}

/** Starting strength when a vector is turned on: its tested strength, else its non-zero default, else the gentlest non-zero step. */
export function defaultDialStrength(d: Dial): number {
  if (d.tested != null && d.tested !== 0) return d.tested;
  if (d.default !== 0) return d.default;
  const steps = dialSteps(d);
  const pos = steps.find((x) => x > 0);
  if (pos != null) return pos;
  const neg = [...steps].reverse().find((x) => x < 0);
  return neg ?? 1;
}

export function setDialStrength(dials: Record<string, number>, id: string, strength: number): Record<string, number> {
  if (!strength) return removeDial(dials, id);
  return { ...dials, [id]: strength };
}

export function removeDial(dials: Record<string, number>, id: string): Record<string, number> {
  const next = { ...dials };
  delete next[id];
  return next;
}

/** Swap one active steering vector for another in place (or remove it when `next` is null). */
export function replaceDial(dials: Record<string, number>, oldId: string, next: Dial | null): Record<string, number> {
  if (!next) return removeDial(dials, oldId);
  if (next.id === oldId) return dials;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(dials)) {
    if (k === oldId) out[next.id] = defaultDialStrength(next);
    else if (k !== next.id && v) out[k] = v;
  }
  return out;
}
