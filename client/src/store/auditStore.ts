// Append-only audit log store. The only mutator is `append`; `hydrate` is
// used exclusively when a workspace document is opened. See lib/audit.

import { create } from 'zustand';
import { appendAuditEvent, type AuditEvent, type AuditEventInput } from '@/lib/audit/audit';

interface AuditState {
  events: AuditEvent[];
  /** Actor identity for user actions: OIDC subject when the API reports one,
   *  otherwise the local single-user identity. */
  actorId: string;
  projectId: string;
  append: (input: Omit<AuditEventInput, 'projectId' | 'actor'> & { actorType?: 'user' | 'ai' | 'system' }) => void;
  setActorId: (id: string) => void;
  hydrate: (events: AuditEvent[], projectId: string) => void;
}

export const useAuditStore = create<AuditState>((set, get) => ({
  events: [],
  actorId: 'local-user',
  projectId: '',
  append: ({ actorType = 'user', ...input }) => {
    const { actorId, projectId, events } = get();
    const actor = { type: actorType, id: actorType === 'user' ? actorId : actorType === 'ai' ? 'planner' : 'system' };
    set({ events: appendAuditEvent(events, { ...input, actor, projectId }) });
  },
  setActorId: (id) => set({ actorId: id }),
  hydrate: (events, projectId) => set({ events, projectId }),
}));
