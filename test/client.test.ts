import { describe, expect, it, vi } from 'vitest';
import { NaparnikClient } from '../src/api/client';
import { NaparnikApiError } from '../src/api/types';

describe('NaparnikClient', () => {
  it('sends Bearer authorization header and parses GET /public/v1/budget', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          limits: {
            sliding_5h: { used_percent: 25.5, resets_at: '2026-08-25T16:00:00Z' },
            weekly: { used_percent: 10.0, resets_at: '2026-08-27T16:00:00Z' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new NaparnikClient({
      getBaseUrl: () => 'https://code.1c.ai/',
      getToken: async () => 'secret-token-123',
      fetchImpl: mockFetch,
    });

    const budget = await client.getBudget();
    expect(budget.limits.sliding_5h.used_percent).toBe(25.5);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://code.1c.ai/public/v1/budget');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-token-123');
  });

  it('throws friendly NaparnikApiError for 401, 402 budget_exceeded, 424, and 429', async () => {
    const cases: Array<{ status: number; error_type: string; expectedSubstring: string }> = [
      { status: 401, error_type: 'invalid_token', expectedSubstring: 'API-ключ' },
      { status: 402, error_type: 'budget_exceeded', expectedSubstring: 'Исчерпан лимит' },
      { status: 424, error_type: 'insufficient_context', expectedSubstring: 'Недостаточно контекста' },
      { status: 429, error_type: 'rate_limit_exceeded', expectedSubstring: 'Превышен лимит частоты' },
    ];

    for (const c of cases) {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({ error: 'details', error_type: c.error_type }),
          { status: c.status, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const client = new NaparnikClient({
        getBaseUrl: () => 'https://code.1c.ai',
        getToken: async () => 'key',
        fetchImpl: mockFetch,
      });

      try {
        await client.generateTitle('conv-1');
        expect.unreachable('Expected error to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(NaparnikApiError);
        const apiErr = err as NaparnikApiError;
        expect(apiErr.statusCode).toBe(c.status);
        expect(apiErr.errorType).toBe(c.error_type);
        expect(apiErr.message).toContain(c.expectedSubstring);
      }
    }
  });

  it('handles 204 No Content on DELETE /public/v1/conversations/{uuid}', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new NaparnikClient({
      getBaseUrl: () => 'https://code.1c.ai',
      getToken: async () => 'key',
      fetchImpl: mockFetch,
    });

    await expect(client.deleteConversation('conv-42')).resolves.toBeUndefined();
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://code.1c.ai/public/v1/conversations/conv-42');
    expect(init?.method).toBe('DELETE');
  });
});
