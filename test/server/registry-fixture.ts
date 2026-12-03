import type { OwnershipRegistry } from '../../src/server/ownership.js';

export const registry: OwnershipRegistry = {
  version: 1,
  roles: {
    'web-frontend': { primary: 'owner-a@example.com', backup: 'owner-b@example.com' },
    'platform-backend': { primary: 'user-c' },
    triage: { primary: 'user-t' },
  },
  triage: { role: 'triage' },
  components: [{
    id: 'concierge-requests',
    name: 'Concierge requests',
    match: { routes: ['/concierge/**'], endpoints: ['GET /api/concierge/requests*'] },
    owners: { frontend: 'web-frontend', backend: 'platform-backend' },
  }],
};
