import { describe, expect, it } from 'vitest';
import { AtlassianClient } from '../src/atlassian';
import type { SeedOp, SiteState } from '../src/plan';

/**
 * Pins the REST client's endpoints and payloads with a fake fetch (no network).
 * Session 22: the client used the removed /rest/api/3/search (410 Gone), never
 * set the `parent` field the engine reads for epic membership, sent transitions
 * without the `transition` wrapper, and used the retiring Confluence v1 content API.
 */
type Call = { method: string; path: string; body?: unknown };

function fakeSite(responses: (call: Call) => unknown) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace('https://dev.atlassian.net', '');
    const call: Call = { method: init.method ?? 'GET', path, body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return new Response(JSON.stringify(responses(call) ?? {}), { status: 200 });
  }) as unknown as typeof fetch;
  const client = new AtlassianClient(
    { site: 'https://dev.atlassian.net', email: 'e@example.com', apiToken: 't', projectKey: 'TF', spaceKey: 'TF' },
    fetchImpl,
  );
  return { client, calls };
}

describe('AtlassianClient', () => {
  it('reads state through the enhanced Jira search (paged) and the Confluence v2 pages API', async () => {
    const { client, calls } = fakeSite(({ path }) => {
      if (path.startsWith('/rest/api/3/search/jql') && !path.includes('nextPageToken')) {
        return { issues: [{ key: 'TF-1', fields: { summary: 'Payments reliability', status: { statusCategory: { key: 'new' } } } }], nextPageToken: 'p2' };
      }
      if (path.startsWith('/rest/api/3/search/jql')) {
        return { issues: [{ key: 'TF-2', fields: { summary: 'Add idempotency keys', parent: { key: 'TF-1' } } }], isLast: true };
      }
      if (path.endsWith('/remotelink')) return [];
      if (path.startsWith('/wiki/api/v2/spaces')) return { results: [{ id: '98' }] };
      if (path.startsWith('/wiki/api/v2/pages')) return { results: [{ id: 7, title: 'Decision: idempotency key scope' }] };
      return {};
    });
    const state = await client.fetchState();
    expect(calls.some((c) => c.path.startsWith('/rest/api/3/search?'))).toBe(false);
    expect(calls.filter((c) => c.path.startsWith('/rest/api/3/search/jql'))).toHaveLength(2);
    expect(decodeURIComponent(calls[0].path)).toContain('fields=summary,status,assignee,labels,parent');
    expect(calls.some((c) => c.path.includes('/wiki/rest/api/'))).toBe(false);
    expect(calls.find((c) => c.path.startsWith('/wiki/api/v2/pages'))!.path).toContain('space-id=98');
    expect(state.issues).toEqual([
      { key: 'TF-1', summary: 'Payments reliability', statusCategory: 'indeterminate', assigneeAccountId: undefined, parentKey: undefined },
      { key: 'TF-2', summary: 'Add idempotency keys', statusCategory: 'indeterminate', assigneeAccountId: undefined, parentKey: 'TF-1' },
    ]);
    expect(state.pages).toEqual([{ id: '7', title: 'Decision: idempotency key scope' }]);
  });

  it('creates children inside their epic, wraps transitions, and attaches with set-parent', async () => {
    let next = 0;
    const { client, calls } = fakeSite(({ method, path }) => {
      if (method === 'POST' && path === '/rest/api/3/issue') return { key: `TF-${(next += 1)}` };
      if (path.endsWith('/transitions') && method === 'GET') return { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }] };
      if (path.startsWith('/wiki/api/v2/spaces')) return { results: [{ id: '98' }] };
      if (method === 'POST' && path === '/wiki/api/v2/pages') return { id: '501' };
      return {};
    });
    const ops: SeedOp[] = [
      { op: 'create-page', title: 'Idempotency design notes', decision: false },
      { op: 'create-issue', issue: { summary: 'Payments reliability', type: 'epic', status: 'open', linkedPageTitles: [] } },
      {
        op: 'create-issue',
        issue: { summary: 'Retry backoff tuning', type: 'story', status: 'done', epicSummary: 'Payments reliability', linkedPageTitles: ['Idempotency design notes'] },
      },
      { op: 'set-parent', key: 'TF-9', summary: 'Old child', parentSummary: 'Payments reliability' },
    ];
    const empty: SiteState = { issues: [], remoteLinks: {}, pages: [] };
    await client.apply(ops, {}, empty);

    const page = calls.find((c) => c.method === 'POST' && c.path === '/wiki/api/v2/pages')!;
    expect(page.body).toMatchObject({ spaceId: '98', status: 'current', title: 'Idempotency design notes', body: { representation: 'storage' } });
    const creates = calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
    expect((creates[0].body as { fields: Record<string, unknown> }).fields.parent).toBeUndefined();
    expect((creates[1].body as { fields: Record<string, unknown> }).fields.parent).toEqual({ key: 'TF-1' });
    const transition = calls.find((c) => c.method === 'POST' && c.path.endsWith('/transitions'))!;
    expect(transition.body).toEqual({ transition: { id: '31' } });
    const link = calls.find((c) => c.method === 'POST' && c.path.endsWith('/remotelink'))!;
    expect(link.path).toBe('/rest/api/3/issue/TF-2/remotelink');
    const attach = calls.find((c) => c.method === 'PUT' && c.path === '/rest/api/3/issue/TF-9')!;
    expect(attach.body).toEqual({ fields: { parent: { key: 'TF-1' } } });
  });
});
