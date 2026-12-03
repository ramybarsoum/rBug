import { linearRequest, type LinearCtx, type LinearIssue } from './linear.js';

export interface MatchInput {
  route: string;
  description: string;
}

export interface MatchCandidate {
  id: string;
  identifier: string;
  title: string;
  /** Withheld (null) when the reporter may not read the report. */
  url: string | null;
  state: string;
  /** Same page or component as the new report. These are listed first. */
  same_page: boolean;
  /** One plain line about what the report is about. Null for redacted candidates and clear titles. */
  summary: string | null;
  /** Whether "same problem" may be offered: only for candidates the reporter can read in full. */
  joinable: boolean;
  /** Component id from the ranking, replaced by the component name in responses. */
  component: string | null;
  /** True when the text was withheld because the reporter may not read it. */
  redacted: boolean;
}

/** A ranked candidate with its issue, so the caller can apply the read gate before anything is returned. */
export type RankedCandidate = MatchCandidate & { issue: LinearIssue };

export function issueComponentId(description: string | null | undefined): string | null {
  return description?.match(/^\*\*Component:\*\* `([^`]+)`/m)?.[1] ?? null;
}

export function issueReporterEmail(description: string | null | undefined): string | null {
  return description?.match(/^\*\*Reporter:\*\* .*\(([^()\s]+@[^()\s]+)\)\s*$/m)?.[1] ?? null;
}

/** Strict: only the route and the description are accepted. No screenshots, no evidence, no free fields. */
export function parseMatchInput(body: unknown): MatchInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes('route') || !keys.includes('description')) return null;
  const { route, description } = body as Record<string, unknown>;
  if (typeof route !== 'string' || !route.startsWith('/') || route.length > 300 || /[?#\s]/.test(route)) return null;
  if (typeof description !== 'string') return null;
  const trimmed = description.trim();
  if (trimmed.length < 10 || trimmed.length > 10_000) return null;
  return { route, description: trimmed };
}

const STOP_WORDS = new Set(
  'the and for with this that when from have has was are not does cannot cant can could would should there their then into after before bug report screen page button clicking click please happens happened'.split(' '),
);

export function matchTerms(text: string): string[] {
  return [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
    .filter((t) => !STOP_WORDS.has(t))
    .slice(0, 8);
}

/** Issues rBug wrote have this header, so matching never touches unrelated Linear issues. */
export function isRBugIssue(description: string | null | undefined): boolean {
  return !!description && description.includes('**Reporter:**') && description.includes('**Severity:**') && description.includes('## What happened');
}

export function whatHappened(issue: Pick<LinearIssue, 'description' | 'title'>): string {
  return (
    issue.description
      ?.split('## What happened\n')[1]
      ?.split('\n## ')[0]
      ?.split('\n---')[0]
      ?.trim() || issue.title
  ).slice(0, 180);
}

const ISSUE_FIELDS = 'id identifier title url description state { name type } team { id } updatedAt';
const OPEN = { type: { nin: ['completed', 'canceled'] } };

/** Whether an issue may be offered or joined: rBug's own, in this team, and still open. */
export function isJoinable(issue: LinearIssue, teamId: string): boolean {
  return (
    isRBugIssue(issue.description) &&
    issue.team?.id === teamId &&
    !['completed', 'canceled'].includes(issue.state.type)
  );
}

export interface FindOptions {
  teamId: string;
  route: string;
  componentId?: string | null;
  description: string;
  lookbackDays: number;
  now?: () => number;
}

/**
 * Open rBug issues in the destination that look like the new report.
 * Same page or component first, then text matches from Linear search. Needs two shared words either way
 * for text, one for same page.
 */
export async function findSimilarIssues(ctx: LinearCtx, o: FindOptions): Promise<RankedCandidate[]> {
  const terms = matchTerms(o.description);
  if (terms.length === 0) return [];
  const since = new Date((o.now ?? Date.now)() - o.lookbackDays * 86_400_000).toISOString();
  const base = {
    team: { id: { eq: o.teamId } },
    state: OPEN,
    createdAt: { gte: since },
  };
  const samePage = [
    { description: { contains: `**Page:** \`${o.route}\`` } },
    ...(o.componentId ? [{ description: { contains: `**Component:** \`${o.componentId}\`` } }] : []),
  ];

  const [same, text] = await Promise.allSettled([
    linearRequest<{ issues: { nodes: LinearIssue[] } }>(
      ctx,
      `query SamePageIssues($filter: IssueFilter!) {
        issues(first: 50, filter: $filter, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } }
      }`,
      { filter: { ...base, or: samePage } },
    ),
    terms.length >= 2
      ? linearRequest<{ searchIssues: { nodes: LinearIssue[] } }>(
          ctx,
          `query SimilarIssues($term: String!, $filter: IssueFilter) {
            searchIssues(term: $term, first: 25, filter: $filter) { nodes { ${ISSUE_FIELDS} } }
          }`,
          { term: terms.join(' '), filter: base },
        )
      : Promise.resolve({ searchIssues: { nodes: [] } }),
  ]);
  if (same.status === 'rejected' && text.status === 'rejected') throw new Error('Linear matching failed');

  const score = (issue: LinearIssue) => {
    const have = new Set(matchTerms(`${issue.title} ${whatHappened(issue)}`));
    return terms.filter((t) => have.has(t)).length;
  };
  const seen = new Set<string>();
  const out: RankedCandidate[] = [];
  const add = (issues: LinearIssue[], samePageGroup: boolean, min: number) => {
    const ranked = issues
      .filter((i) => isJoinable(i, o.teamId))
      .map((issue) => ({ issue, score: score(issue) }))
      .filter((x) => x.score >= min)
      .sort((a, b) => b.score - a.score);
    for (const { issue } of ranked) {
      if (seen.has(issue.id)) continue;
      seen.add(issue.id);
      out.push({
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        state: issue.state.name,
        same_page: samePageGroup,
        component: issueComponentId(issue.description),
        redacted: false,
        summary: null,
        joinable: true,
        issue,
      });
    }
  };
  if (same.status === 'fulfilled') add(same.value.issues.nodes, true, 1);
  if (text.status === 'fulfilled') add(text.value.searchIssues.nodes, false, 2);
  return out;
}
