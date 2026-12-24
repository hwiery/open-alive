/**
 * Copy text, also on a page the browser does not call secure.
 *
 * A phone reaches the dashboard as `http://100.x.x.x`, where
 * `navigator.clipboard` does not exist. The older `copy` command still works
 * there, as long as it runs directly inside a tap — so call this from the
 * handler itself, with the text already in hand.
 */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission refused or the page lost focus; the command may still work.
    }
  }
  return copyWithCommand(text);
}

function copyWithCommand(text: string): boolean {
  // iOS copies only from a real selection, so give it one.
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true; // no soft keyboard
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
  const focused = document.activeElement;
  document.body.appendChild(area);
  try {
    area.focus({ preventScroll: true });
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}
