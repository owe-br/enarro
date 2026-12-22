const WIDTH = 480;
const HEIGHT = 720;

/**
 * Opens the small window where a person decides on one AI app's request, over whatever they are
 * doing. A request has one window: asked again, the open one comes back to the front.
 */
export async function openRequestWindow(requestId: string): Promise<void> {
  const url = `${chrome.runtime.getURL("request.html")}?id=${requestId}`;
  const [open] = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.TAB],
    documentUrls: [url],
  });
  if (open) {
    await chrome.windows.update(open.windowId, { focused: true });
    return;
  }
  const size = { url, type: "popup", width: WIDTH, height: HEIGHT, focused: true } as const;
  const behind = await chrome.windows.getLastFocused().catch(() => null);
  if (behind?.left !== undefined && behind.top !== undefined && behind.width && behind.height) {
    const left = Math.round(behind.left + (behind.width - WIDTH) / 2);
    const top = Math.round(behind.top + Math.max(0, (behind.height - HEIGHT) / 2));
    // Chrome refuses a place that is mostly off the screen. It then picks one itself, below.
    const placed = await chrome.windows.create({ ...size, left, top }).catch(() => null);
    if (placed) return;
  }
  await chrome.windows.create(size);
}
