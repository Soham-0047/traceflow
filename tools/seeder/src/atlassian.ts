import type { SeedOp, SiteState } from './plan';
import { SEED_LABEL } from './plan';
import type { SeedIssue, SeedPage } from './story';

/*
 * The Atlassian REST client for the seeder. UNVERIFIED against a real site until
 * its first run on Soham's dev site (TF-05). Kept as one small class so the
 * planner stays testable without a network; test/atlassian.test.ts pins the
 * endpoints and payloads with a fake fetch.
 *
 * Endpoints (session 22, aligned with packages/core/src/site-loader.ts):
 *  - Jira search: GET /rest/api/3/search/jql (the old /rest/api/3/search answers
 *    410 Gone on Jira Cloud), paged by nextPageToken with a repeated-token guard.
 *  - Epic membership: the `parent` field, set when a child is created and
 *    repaired with PUT /rest/api/3/issue/{key}; the engine reads exactly that.
 *  - Confluence: the v2 API (space id from its key, pages listed by cursor,
 *    created with POST /wiki/api/v2/pages); v1 content is being retired.
 */

export interface SeederConfig {
  site: string;
  email: string;
  apiToken: string;
  projectKey: string;
  spaceKey: string;
}

const PAGE_BODY = (page: SeedPage) =>
  page.decision
    ? '<p>Status: proposed. Approvals are not recorded in activity data, so TraceFlow keeps this decision proposed.</p>'
    : '<p>Seeded by TraceFlow for the demo story. Edit freely; TraceFlow only reads.</p>';

const MAX_SEARCH_PAGES = 20;
const MAX_PAGE_LISTINGS = 20;

export class AtlassianClient {
  private spaceIdCache: string | undefined;

  constructor(
    private readonly config: SeederConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const auth = Buffer.from(`${this.config.email}:${this.config.apiToken}`).toString('base64');
    const response = await this.fetchImpl(`${this.config.site}${path}`, {
      ...init,
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`${init.method ?? 'GET'} ${path} failed: ${response.status} ${body.slice(0, 300)}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }

  /** The Confluence space id for SEED_SPACE_KEY (the v2 API addresses spaces by id). */
  private async spaceId(): Promise<string> {
    if (this.spaceIdCache) return this.spaceIdCache;
    const found = (await this.call(
      `/wiki/api/v2/spaces?${new URLSearchParams({ keys: this.config.spaceKey, limit: '1' }).toString()}`,
    )) as { results?: { id: string }[] };
    const id = found.results?.[0]?.id;
    if (!id) {
      throw new Error(`Confluence space "${this.config.spaceKey}" was not found. Create it first (SEED_SPACE_KEY is its key).`);
    }
    this.spaceIdCache = String(id);
    return this.spaceIdCache;
  }

  /** Read the current state: seeded issues (by label), their remote links, and space pages. */
  async fetchState(): Promise<SiteState> {
    const raw: rawIssue[] = [];
    const seenTokens = new Set<string>();
    let token: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
      const params = new URLSearchParams({
        jql: `project = "${this.config.projectKey}" AND labels = "${SEED_LABEL}" ORDER BY key ASC`,
        fields: 'summary,status,assignee,labels,parent',
        maxResults: '100',
      });
      if (token) params.set('nextPageToken', token);
      const body = (await this.call(`/rest/api/3/search/jql?${params.toString()}`)) as {
        issues?: rawIssue[];
        nextPageToken?: string;
        isLast?: boolean;
      };
      raw.push(...(body.issues ?? []));
      token = body.nextPageToken;
      if (body.isLast || !token || seenTokens.has(token)) break;
      seenTokens.add(token);
    }

    const issues: SiteState['issues'] = raw.map((i) => ({
      key: i.key,
      summary: i.fields.summary ?? i.key,
      statusCategory: i.fields.status?.statusCategory?.key === 'done' ? 'done' : 'indeterminate',
      assigneeAccountId: i.fields.assignee?.accountId,
      parentKey: i.fields.parent?.key,
    }));

    const remoteLinks: Record<string, string[]> = {};
    for (const issue of issues) {
      const links = (await this.call(`/rest/api/3/issue/${encodeURIComponent(issue.key)}/remotelink`)) as {
        object?: { url?: string };
      }[];
      remoteLinks[issue.key] = (Array.isArray(links) ? links : []).map((l) => l.object?.url ?? '').filter(Boolean);
    }

    const spaceId = await this.spaceId();
    const pages: SiteState['pages'] = [];
    const seenCursors = new Set<string>();
    let next: string | undefined = `/wiki/api/v2/pages?${new URLSearchParams({ 'space-id': spaceId, status: 'current', limit: '250' }).toString()}`;
    for (let listing = 0; next && listing < MAX_PAGE_LISTINGS; listing += 1) {
      seenCursors.add(next);
      const body = (await this.call(next)) as { results?: { id: string; title: string }[]; _links?: { next?: string } };
      pages.push(...(body.results ?? []).map((p) => ({ id: String(p.id), title: p.title })));
      const link = body._links?.next;
      next = typeof link === 'string' && link.startsWith('/wiki/api/v2/pages?') && !seenCursors.has(link) ? link : undefined;
    }

    return { issues, remoteLinks, pages };
  }

  /**
   * Execute the plan. Pages created in this run are linked immediately after
   * creation; children are created with their epic as `parent` (the planner
   * orders epics first), and `set-parent` resolves epics created in this run.
   */
  async apply(ops: SeedOp[], map: Record<string, string>, state: SiteState): Promise<string[]> {
    const log: string[] = [];
    const pageIdsByTitle = new Map<string, string>();
    const keyBySummary = new Map(state.issues.map((i) => [i.summary, i.key]));

    for (const op of ops) {
      switch (op.op) {
        case 'create-page': {
          const created = (await this.call('/wiki/api/v2/pages', {
            method: 'POST',
            body: JSON.stringify({
              spaceId: await this.spaceId(),
              status: 'current',
              title: op.title,
              body: { representation: 'storage', value: PAGE_BODY({ title: op.title, decision: op.decision }) },
            }),
          })) as { id: string };
          pageIdsByTitle.set(op.title, String(created.id));
          log.push(`created page "${op.title}" (${created.id})`);
          break;
        }
        case 'create-issue': {
          const parentKey = op.issue.epicSummary ? keyBySummary.get(op.issue.epicSummary) : undefined;
          const key = await this.createIssue(op.issue, map, parentKey);
          keyBySummary.set(op.issue.summary, key);
          log.push(`created issue ${key}: ${op.issue.summary}${parentKey ? ` (in ${parentKey})` : ''}`);
          if (op.issue.status === 'done') {
            await this.transitionDone(key);
            log.push(`transitioned ${key} to done`);
          }
          for (const title of op.issue.linkedPageTitles) {
            const pageId = pageIdsByTitle.get(title);
            if (pageId) await this.link(key, pageId, title);
          }
          break;
        }
        case 'set-parent': {
          const parentKey = keyBySummary.get(op.parentSummary);
          if (!parentKey) {
            log.push(`skipped ${op.key} (${op.summary}): epic "${op.parentSummary}" not found`);
            break;
          }
          await this.call(`/rest/api/3/issue/${encodeURIComponent(op.key)}`, {
            method: 'PUT',
            body: JSON.stringify({ fields: { parent: { key: parentKey } } }),
          });
          log.push(`attached ${op.key} (${op.summary}) to epic ${parentKey}`);
          break;
        }
        case 'assign-issue': {
          await this.call(`/rest/api/3/issue/${encodeURIComponent(op.key)}/assignee`, {
            method: 'PUT',
            body: JSON.stringify({ accountId: op.accountId }),
          });
          log.push(`assigned ${op.key} (${op.summary})`);
          break;
        }
        case 'transition-issue': {
          await this.transitionDone(op.key);
          log.push(`transitioned ${op.key} (${op.summary}) to done`);
          break;
        }
        case 'link-issue-to-page': {
          const pageId = pageIdsByTitle.get(op.pageTitle) ?? (await this.pageIdByTitle(op.pageTitle));
          if (pageId) {
            await this.link(op.key, pageId, op.pageTitle);
            log.push(`linked ${op.key} (${op.summary}) to "${op.pageTitle}"`);
          }
          break;
        }
      }
    }
    return log;
  }

  private async createIssue(issue: SeedIssue, map: Record<string, string>, parentKey: string | undefined): Promise<string> {
    const accountId = issue.fictionalAssignee ? map[issue.fictionalAssignee] : undefined;
    const created = (await this.call('/rest/api/3/issue', {
      method: 'POST',
      body: JSON.stringify({
        fields: {
          project: { key: this.config.projectKey },
          issuetype: { name: issue.type === 'other' ? 'Task' : issue.type.charAt(0).toUpperCase() + issue.type.slice(1) },
          summary: issue.summary,
          labels: [SEED_LABEL],
          ...(parentKey ? { parent: { key: parentKey } } : {}),
          ...(accountId ? { assignee: { accountId } } : {}),
        },
      }),
    })) as { key: string };
    return created.key;
  }

  private async transitionDone(key: string): Promise<void> {
    const transitions = (await this.call(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`)) as {
      transitions?: { id: string; to?: { statusCategory?: { key?: string } } }[];
    };
    const done = (transitions.transitions ?? []).find((t) => t.to?.statusCategory?.key === 'done');
    if (!done) throw new Error(`No transition to a done status found for ${key}. Transition it by hand.`);
    await this.call(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      method: 'POST',
      body: JSON.stringify({ transition: { id: done.id } }),
    });
  }

  private async link(key: string, pageId: string, title: string): Promise<void> {
    await this.call(`/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`, {
      method: 'POST',
      body: JSON.stringify({
        object: { url: `${this.config.site}/wiki/spaces/${this.config.spaceKey}/pages/${pageId}`, title },
      }),
    });
  }

  private async pageIdByTitle(title: string): Promise<string | undefined> {
    const params = new URLSearchParams({ 'space-id': await this.spaceId(), title, status: 'current', limit: '1' });
    const found = (await this.call(`/wiki/api/v2/pages?${params.toString()}`)) as { results?: { id: string }[] };
    const id = found.results?.[0]?.id;
    return id === undefined ? undefined : String(id);
  }
}

interface rawIssue {
  key: string;
  fields: {
    summary?: string;
    status?: { statusCategory?: { key?: string } };
    assignee?: { accountId?: string };
    parent?: { key?: string };
  };
}
