import { afterAll, describe, expect, it } from 'bun:test';
import { fetchWithTimeout } from '../../../src/util/fetch.ts';

const server = Bun.serve({
  fetch: (req) =>
    new URL(req.url).pathname === '/stall'
      ? new Response(
          new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) }),
        )
      : new Response('body'),
  port: 0,
});
afterAll(() => server.stop(true));

describe('fetchWithTimeout', () => {
  it('returns the body', async () => {
    expect(await fetchWithTimeout(`${server.url}ok`)).toEqual({
      ok: true,
      status: 200,
      text: 'body',
    });
  });

  it('gives up when the body stalls', async () => {
    await expect(fetchWithTimeout(`${server.url}stall`, 100)).rejects.toThrow(
      'timed out after 0.1s',
    );
  });
});
