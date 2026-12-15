import { create } from 'zustand';

interface ChatPrefs {
  /** the model carries the text on by itself when you send what you typed */
  autoPrompt: boolean;
  set(p: Partial<Pick<ChatPrefs, 'autoPrompt'>>): void;
}

const KEY = 'mindscapes-loom-api-chat-v1';

function saved(): Pick<ChatPrefs, 'autoPrompt'> {
  const d = { autoPrompt: true };
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (typeof o.autoPrompt === 'boolean') d.autoPrompt = o.autoPrompt;
  } catch {
    /* no storage (private window): the choice lasts until the page closes */
  }
  return d;
}

/** The chat box's choice (the ⋮ menu). It holds for every chat and is kept in this browser. */
export const useChatPrefs = create<ChatPrefs>((set, get) => ({
  ...saved(),
  set(p) {
    set(p);
    try {
      localStorage.setItem(KEY, JSON.stringify({ autoPrompt: get().autoPrompt }));
    } catch {
      /* see saved() */
    }
  },
}));
