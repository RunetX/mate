/** Shared by the Markdown renderer and the extension host. A webview message is not trusted. */
export function externalWebUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^/]/i.test(value) || /[\s\x00-\x1f\x7f<>"\\]/.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch {
    // An incomplete link can also occur during streaming.
  }
  return undefined;
}
