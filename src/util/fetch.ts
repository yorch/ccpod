const DOWNLOAD_TIMEOUT_MS = 30_000;

/** Like fetch, but gives up on a server that stalls, body included. */
export async function fetchWithTimeout(
  url: string,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; text: string }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return {
      ok: res.ok,
      status: res.status,
      text: res.ok ? await res.text() : '',
    };
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') {
      throw new Error(
        `Download of ${url} timed out after ${timeoutMs / 1000}s`,
      );
    }
    throw err;
  }
}
