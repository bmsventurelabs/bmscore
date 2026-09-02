import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ApiRequestError, api, type AgentThreadView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveCollections } from '@/lib/server/collections';
import { AgentEditor } from '../agent-editor';

export const metadata: Metadata = { title: 'AI · bmscore' };

export default async function AgentPage({
  params,
}: {
  params: Promise<{ workspaceKey: string; agentKey: string }>;
}) {
  const { workspaceKey, agentKey } = await params;
  const base = `/w/${encodeURIComponent(workspaceKey)}/ai`;
  const { session, selected } = await resolveOrganisation(`${base}/${agentKey}`);
  const organisationId = selected.organisation_id;

  let detail;
  try {
    detail = await api.getAgent(session, organisationId, workspaceKey, agentKey);
  } catch (error) {
    if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
      notFound();
    }
    throw error;
  }

  // The agent list is the layout's, and `resolveCollections` is the array Data already
  // asked for — both `cache()`-deduped, so this page fetches only what is its own.
  const [collections, { models }] = await Promise.all([
    resolveCollections(session, organisationId, workspaceKey),
    api.listModels(session, organisationId, workspaceKey),
  ]);

  // Channels and the provider catalogue. Both tolerate failure: a member without admin
  // rights cannot list channels, and the rest of this screen is still worth rendering —
  // the Channels tab then simply shows none, which is what that person can act on anyway.
  const [channels, channelProviders] = await Promise.all([
    api
      .listChannels(session, organisationId, workspaceKey)
      .then((result) => result.channels)
      .catch(() => []),
    api
      .listChannelProviders(session)
      .then((result) => result.providers)
      .catch(() => []),
  ]);

  // Threads are scoped to whoever created them, so this is the caller's own
  // conversations and nobody else's.
  let threads: AgentThreadView[];
  try {
    threads = (await api.listThreads(session, organisationId, workspaceKey, agentKey)).threads;
  } catch {
    threads = [];
  }

  return (
    <AgentEditor
      // Remounts per agent so a half-typed draft never carries across.
      key={agentKey}
      workspaceKey={workspaceKey}
      agent={detail.agent}
      models={models}
      collections={collections}
      threads={threads}
      channels={channels}
      channelProviders={channelProviders}
      canEdit={selected.role === 'owner' || selected.role === 'admin'}
    />
  );
}
