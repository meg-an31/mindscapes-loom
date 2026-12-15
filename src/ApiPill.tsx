import { refresh, useApi, wake } from './api';

/** The engine's state, who is signed in, and whether the loom is saved on the server. A click wakes the engine and asks again. */
export function ApiPill() {
  const a = useApi();
  let text: string;
  let title: string;
  let kind = '';
  if (!a.signedIn) {
    text = 'not signed in';
    title = a.error || "Open this page with your private link's #k=… part on the end of its address. The key is swapped for a session and taken out of the address bar.";
    kind = 'error';
  } else if (a.error) {
    text = 'engine trouble';
    title = `${a.error}\nClick to ask again.`;
    kind = 'error';
  } else {
    const saved = a.saved === 'saved' ? 'saved' : a.saved === 'saving' ? 'saving…' : a.saved === 'conflict' ? 'not saved: reload' : a.saved === 'failed' ? 'not saved' : '';
    text = `${a.model || 'engine'} · ${a.engine === 'unknown' ? '…' : a.engine}${saved ? ` · ${saved}` : ''}`;
    title = `${a.person ? `Signed in as ${a.person}. ` : ''}${a.real ? '' : 'This engine is a stand-in: it writes made-up words. '}The engine sleeps when nobody uses it; a reply wakes it, and so does a click here.`;
    kind = a.engine === 'ready' ? 'ready' : a.engine === 'waking' ? 'loading' : 'idle';
  }
  return (
    <button
      className={`model-pill ${kind}`}
      title={title}
      onClick={() => {
        void wake().then(() => refresh());
      }}
    >
      <span className="model-dot" aria-hidden="true" />
      <span className="model-text">{text}</span>
    </button>
  );
}
