/* Two sets of colours: grey (the default) and the loom's first, green-tinted one. ?theme=green or
   ?theme=grey in the address picks one, and the choice is kept in this browser. Imported first, so
   the page never shows the other set for a moment. */
const KEY = 'mindscapes-loom-api-theme';
function chosen(): 'green' | 'grey' {
  try {
    const asked = new URLSearchParams(window.location.search).get('theme');
    if (asked === 'green' || asked === 'grey') localStorage.setItem(KEY, asked);
    return localStorage.getItem(KEY) === 'green' ? 'green' : 'grey';
  } catch {
    return 'grey';
  }
}
export const theme = typeof window === 'undefined' ? 'grey' : chosen();
if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
/** a colour that is written in the code and not in the stylesheet: the green set's, or its grey */
export const themed = (green: string, grey: string) => (theme === 'green' ? green : grey);
