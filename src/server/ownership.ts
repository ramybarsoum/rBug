import { parse } from 'yaml';
import { linearRequest, type LinearCtx } from './linear.js';

export const LAYERS = ['frontend', 'backend', 'mobile', 'data'] as const;
export type Layer = (typeof LAYERS)[number];

export interface OwnershipRegistry {
  version: 1;
  /** role -> Linear user id (or email) */
  roles: Record<string, { primary: string; backup?: string }>;
  /** Fallback role, for example a weekly rotation. Never a hardcoded person in code. */
  triage: { role: string };
  components: Array<{
    id: string;
    name: string;
    linearProjectId?: string;
    match: {
      /** Glob on the page pathname: "/concierge/**" */
      routes?: string[];
      /** "GET /api/concierge/requests*" */
      endpoints?: string[];
      /** Glob on stack-frame file paths: "src/features/concierge/**" */
      sources?: string[];
    };
    /** layer -> role */
    owners: Partial<Record<Layer, string>>;
  }>;
}

export class OwnershipError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid ownership registry:\n- ${issues.join('\n- ')}`);
    this.name = 'OwnershipError';
  }
}

/** Stored verbatim in the signed metadata block, so it may only use characters the block can carry. */
export const COMPONENT_ID = /^[a-z0-9][a-z0-9._-]*$/;

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function unknownKeys(obj: Obj, allowed: readonly string[], where: string, issues: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) issues.push(`${where}: unknown field "${key}"`);
  }
}

/**
 * Validates a registry given as an object or as YAML/JSON text. Throws OwnershipError listing every problem:
 * unknown role references, duplicate component ids, components with no owners, a missing triage role.
 */
export function loadOwnership(input: OwnershipRegistry | string): OwnershipRegistry {
  const issues: string[] = [];
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = parse(input);
    } catch (err) {
      throw new OwnershipError([`could not parse as YAML or JSON (${err instanceof Error ? err.message.split('\n')[0] : 'error'})`]);
    }
  }
  if (!isObj(raw)) throw new OwnershipError(['registry must be an object']);
  unknownKeys(raw, ['version', 'roles', 'triage', 'components'], 'registry', issues);
  if (raw.version !== 1) issues.push('version must be 1');

  const roles: OwnershipRegistry['roles'] = {};
  if (!isObj(raw.roles) || Object.keys(raw.roles).length === 0) {
    issues.push('roles must define at least one role');
  } else {
    for (const [name, role] of Object.entries(raw.roles)) {
      if (!isObj(role)) {
        issues.push(`roles.${name}: must be an object with a primary`);
        continue;
      }
      unknownKeys(role, ['primary', 'backup'], `roles.${name}`, issues);
      if (!text(role.primary)) {
        issues.push(`roles.${name}: primary is required`);
        continue;
      }
      if (role.backup !== undefined && !text(role.backup)) {
        issues.push(`roles.${name}: backup must be a non-empty string`);
        continue;
      }
      roles[name] = { primary: role.primary, ...(role.backup ? { backup: role.backup as string } : {}) };
    }
  }

  let triageRole = '';
  if (!isObj(raw.triage) || !text(raw.triage.role)) {
    issues.push('triage.role is required');
  } else {
    unknownKeys(raw.triage, ['role'], 'triage', issues);
    triageRole = raw.triage.role;
    if (!Object.hasOwn(roles, triageRole)) issues.push(`triage.role references unknown role "${triageRole}"`);
  }

  const components: OwnershipRegistry['components'] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw.components)) {
    issues.push('components must be a list');
  } else {
    raw.components.forEach((item, index) => {
      const where = `components[${index}]`;
      if (!isObj(item)) {
        issues.push(`${where}: must be an object`);
        return;
      }
      unknownKeys(item, ['id', 'name', 'linearProjectId', 'match', 'owners'], where, issues);
      if (!text(item.id)) {
        issues.push(`${where}: id is required`);
        return;
      }
      const label = `component "${item.id}"`;
      if (!COMPONENT_ID.test(item.id)) {
        issues.push(`${label}: id must be lowercase letters, digits, dots, hyphens or underscores, starting with a letter or digit (for example "orders-list"). It is stored in a signed issue block.`);
      }
      if (seen.has(item.id)) issues.push(`${label}: duplicate component id`);
      seen.add(item.id);
      if (!text(item.name)) issues.push(`${label}: name is required`);
      if (item.linearProjectId !== undefined && !text(item.linearProjectId)) {
        issues.push(`${label}: linearProjectId must be a non-empty string`);
      }

      const match: OwnershipRegistry['components'][number]['match'] = {};
      if (item.match !== undefined) {
        if (!isObj(item.match)) {
          issues.push(`${label}: match must be an object`);
        } else {
          unknownKeys(item.match, ['routes', 'endpoints', 'sources'], `${label} match`, issues);
          for (const key of ['routes', 'endpoints', 'sources'] as const) {
            const value = item.match[key];
            if (value === undefined) continue;
            if (!Array.isArray(value) || !value.every(text)) {
              issues.push(`${label}: match.${key} must be a list of non-empty strings`);
            } else {
              match[key] = value as string[];
            }
          }
        }
      }

      const owners: OwnershipRegistry['components'][number]['owners'] = {};
      if (!isObj(item.owners) || Object.keys(item.owners).length === 0) {
        issues.push(`${label}: has no owners`);
      } else {
        for (const [layer, role] of Object.entries(item.owners)) {
          if (!(LAYERS as readonly string[]).includes(layer)) {
            issues.push(`${label}: unknown layer "${layer}" (use ${LAYERS.join(', ')})`);
          } else if (!text(role)) {
            issues.push(`${label}: owners.${layer} must be a role name`);
          } else if (!Object.hasOwn(roles, role)) {
            issues.push(`${label}: owners.${layer} references unknown role "${role}"`);
          } else {
            owners[layer as Layer] = role;
          }
        }
      }
      components.push({
        id: item.id,
        name: text(item.name) ? item.name : item.id,
        ...(text(item.linearProjectId) ? { linearProjectId: item.linearProjectId } : {}),
        match,
        owners,
      });
    });
  }

  if (issues.length > 0) throw new OwnershipError(issues);
  return { version: 1, roles, triage: { role: triageRole }, components };
}

export interface LinearUser {
  id: string;
  name?: string | null;
  email: string | null;
  active: boolean;
}

export interface UserDirectory {
  /** All Linear users including deactivated ones, cached. Null when Linear cannot be reached and nothing is cached. */
  users(): Promise<LinearUser[] | null>;
}

const USER_TTL_MS = 10 * 60 * 1000;
const MAX_USER_PAGES = 10;

/** One cached `users` query, 10 minute TTL. */
export function createUserDirectory(
  ctx: LinearCtx,
  options: { ttlMs?: number; now?: () => number } = {},
): UserDirectory {
  const ttl = options.ttlMs ?? USER_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { at: number; users: LinearUser[] } | null = null;
  let inflight: Promise<LinearUser[]> | null = null;

  async function load(): Promise<LinearUser[]> {
    const users: LinearUser[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_USER_PAGES; page++) {
      const data: {
        users: {
          nodes: Array<{ id: string; name?: string | null; email?: string | null; active: boolean }>;
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } = await linearRequest(
        ctx,
        `query Users($after: String) {
          users(first: 100, after: $after, includeDisabled: true) {
            nodes { id name email active }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { after },
      );
      for (const u of data.users.nodes) users.push({ id: u.id, name: u.name ?? null, email: u.email ?? null, active: u.active });
      if (!data.users.pageInfo.hasNextPage) break;
      after = data.users.pageInfo.endCursor;
    }
    return users;
  }

  return {
    async users() {
      if (cached && now() - cached.at < ttl) return cached.users;
      try {
        inflight ??= load().finally(() => {
          inflight = null;
        });
        const users = await inflight;
        cached = { at: now(), users };
        return users;
      } catch {
        return cached?.users ?? null;
      }
    },
  };
}

export interface ResolvedRole {
  /** The role that supplied the assignee (the triage role when the requested role was unavailable). */
  role: string;
  via: 'primary' | 'backup' | 'triage' | 'unresolved';
  /** Linear user id to assign, or null when nobody could be resolved. */
  assigneeId: string | null;
}

function findUser(users: LinearUser[], ref: string): LinearUser | undefined {
  const needle = ref.trim().toLowerCase();
  return users.find((u) => u.id.toLowerCase() === needle || u.email?.toLowerCase() === needle);
}

/**
 * Primary, then backup if the primary is deactivated or unknown in Linear. If both are unavailable, the triage
 * role. When Linear cannot be queried at all, a plain user id is trusted as is; an email cannot be resolved.
 */
export function resolveRole(
  registry: OwnershipRegistry,
  role: string,
  users: LinearUser[] | null,
): ResolvedRole {
  const attempt = (name: string): { via: 'primary' | 'backup'; id: string } | null => {
    const entry = registry.roles[name];
    if (!entry) return null;
    for (const [via, ref] of [['primary', entry.primary], ['backup', entry.backup]] as const) {
      if (!ref) continue;
      if (users === null) {
        if (!ref.includes('@')) return { via, id: ref };
        continue;
      }
      const user = findUser(users, ref);
      if (user?.active) return { via, id: user.id };
    }
    return null;
  };

  const direct = attempt(role);
  if (direct) return { role, via: direct.via, assigneeId: direct.id };
  if (role !== registry.triage.role) {
    const triage = attempt(registry.triage.role);
    if (triage) return { role: registry.triage.role, via: 'triage', assigneeId: triage.id };
  }
  return { role: registry.triage.role, via: 'unresolved', assigneeId: null };
}

/** A glob segment with a wildcard mixed into a word, such as "order*" or "*-detail". */
export function isPartialWildcard(segment: string): boolean {
  return /[*?]/.test(segment) && !/^\*+$/.test(segment);
}

/**
 * The path segments evidence may keep: every literal segment of the registry's route and endpoint globs
 * exactly as written (digits, dots and underscores included, "oauth2", "export.csv"). A trailing wildcard
 * ("order*") contributes only its prefix and the prefix plus "s" ("order", "orders"), because anything
 * else it could match may be a token or a name. Other partial wildcards contribute nothing. Whole-segment
 * wildcards add nothing. Everything else in a URL is masked as ":id".
 */
export function routeWords(registry: OwnershipRegistry): string[] {
  const words = new Set<string>();
  const add = (glob: string) => {
    for (const segment of glob.split('/')) {
      if (!segment || /^\*+$/.test(segment) || segment === ':id') continue;
      if (!isPartialWildcard(segment)) {
        words.add(segment.toLowerCase());
        continue;
      }
      const prefix = /^([^*?]+)\*+$/.exec(segment)?.[1];
      if (prefix) {
        words.add(prefix.toLowerCase());
        words.add(`${prefix.toLowerCase()}s`);
      }
    }
  };
  for (const c of registry.components) {
    for (const g of c.match.routes ?? []) add(g);
    for (const g of c.match.endpoints ?? []) add(g.trim().replace(/^\S+\s+/, ''));
  }
  return [...words].sort();
}
