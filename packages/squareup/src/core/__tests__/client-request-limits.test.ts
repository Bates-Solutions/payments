import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSquareClient } from '../client.js';
import { SquareNetworkError, SquareValidationError } from '../errors.js';

/** A fetch that never answers, and rejects only when its request is aborted. */
function hangingFetch() {
  return vi.fn(
    (_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      })
  );
}

function serverErrorFetch() {
  return vi.fn(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({ errors: [{ category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR' }] }),
        {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }
      )
    )
  );
}

describe('SquareClient request limits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('aborts a request that outlasts timeoutInSeconds and throws a TIMEOUT', async () => {
    const fetch = hangingFetch();
    vi.stubGlobal('fetch', fetch);
    const client = createSquareClient({ accessToken: 'test-token', timeoutInSeconds: 0.05 });

    const started = Date.now();
    const error = await client.locations.list().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SquareNetworkError);
    expect(error).toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
    const init = fetch.mock.calls[0]?.[1];
    expect(init?.signal?.aborted).toBe(true);
  });

  it('makes one try with maxRetries 0', async () => {
    const fetch = serverErrorFetch();
    vi.stubGlobal('fetch', fetch);
    const client = createSquareClient({ accessToken: 'test-token', maxRetries: 0 });

    await expect(client.locations.list()).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('passes maxRetries through to the SDK', async () => {
    const fetch = serverErrorFetch();
    vi.stubGlobal('fetch', fetch);
    const client = createSquareClient({ accessToken: 'test-token', maxRetries: 1 });

    // One retry after the SDK's ~1 s backoff.
    await expect(client.locations.list()).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  }, 5000);

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_484, Number.MAX_SAFE_INTEGER])(
    'rejects timeoutInSeconds %s at construction',
    (timeoutInSeconds) => {
      expect(() => createSquareClient({ accessToken: 'test-token', timeoutInSeconds })).toThrow(
        SquareValidationError
      );
    }
  );

  it.each([-1, 0.5, Number.NaN])('rejects maxRetries %s at construction', (maxRetries) => {
    expect(() => createSquareClient({ accessToken: 'test-token', maxRetries })).toThrow(
      SquareValidationError
    );
  });
});
