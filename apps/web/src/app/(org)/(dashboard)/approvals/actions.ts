'use server';

import { revalidatePath } from 'next/cache';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export interface DecideApprovalState {
  error?: string;
  decided?: string;
}

/**
 * Approves or rejects one approval.
 *
 * The API answers **202, not 200**: the decision is recorded, then a `workflow_resume`
 * message is published for the worker to pick up. The workflow does not resume inline
 * and may not have resumed by the time this returns, which is why the UI says
 * "recorded" rather than implying the automation has already moved on.
 *
 * Racing decisions are safe at the database: the UPDATE is guarded by
 * `WHERE status = 'pending'`, so a second manager gets a conflict rather than
 * overwriting the first answer.
 */
export async function decideApprovalAction(
  _prev: DecideApprovalState,
  formData: FormData,
): Promise<DecideApprovalState> {
  const workspaceKey = String(formData.get('workspace_key') ?? '');
  const approvalId = Number(formData.get('approval_id'));
  const status = String(formData.get('status') ?? '');
  const note = String(formData.get('note') ?? '').trim();

  if (!workspaceKey || !Number.isInteger(approvalId)) return { error: 'Missing approval.' };
  if (status !== 'approved' && status !== 'rejected') {
    return { error: 'Choose approve or reject.' };
  }

  const { session, selected } = await resolveOrganisation('/approvals');

  try {
    await api.decideApproval(
      session,
      selected.organisation_id,
      workspaceKey,
      approvalId,
      { status, ...(note ? { note } : {}) },
    );
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not record the decision. Please try again.' };
  }

  revalidatePath('/approvals');
  return { decided: String(approvalId) };
}
