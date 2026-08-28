import { describe, expect, it } from 'vitest';
import { describeStep, type StepNames } from './workflow-summary';
import type { WorkflowStep } from './workflow';

const names: StepNames = {
  collections: [{ key: 'site_issues', name: 'Site Issues' }],
  agents: [{ key: 'maintenance_coordinator', name: 'Maintenance Coordinator' }],
  workflows: [{ key: 'escalate', name: 'Escalate to contractor' }],
};

describe('describeStep', () => {
  /*
    The point of the whole module. A node used to read "Ask an agent /
    maintenance_coordinator" — the definition's storage format shown to a person.
  */
  it('resolves an agent key to the agent name', () => {
    const step = { id: 's1', type: 'agent.run', agent_key: 'maintenance_coordinator' };
    expect(describeStep(step as WorkflowStep, names)).toMatchObject({
      category: 'ai',
      action: 'Ask an agent',
      subject: 'Maintenance Coordinator',
      missing: null,
    });
  });

  it('resolves a collection key to the table name', () => {
    const step = { id: 's1', type: 'record.update', collection: 'site_issues', values: {} };
    expect(describeStep(step as WorkflowStep, names).subject).toBe('Site Issues');
  });

  it('resolves an automation key to its name', () => {
    const step = { id: 's1', type: 'workflow.start', workflow_key: 'escalate' };
    expect(describeStep(step as WorkflowStep, names).subject).toBe('Escalate to contractor');
  });

  /*
    A key with no match still shows — the referenced thing may have been renamed or
    deleted since the definition was saved, and the key is at least true. Blanking it
    would make a broken step look like an unconfigured one.
  */
  it('falls back to the raw key when nothing matches it', () => {
    const step = { id: 's1', type: 'agent.run', agent_key: 'deleted_agent' };
    expect(describeStep(step as WorkflowStep, names).subject).toBe('deleted_agent');
  });

  it('reports what an unconfigured step still needs', () => {
    const step = { id: 's1', type: 'record.find', collection: '', filters: [], limit: 1 };
    expect(describeStep(step as WorkflowStep, names)).toMatchObject({
      subject: null,
      missing: 'No table chosen',
    });
  });

  it('treats a wait with a table but no field as incomplete', () => {
    const step = {
      id: 's1',
      type: 'wait.record',
      collection: 'site_issues',
      record_id: 'x',
      field: '',
      equals: 'done',
    };
    expect(describeStep(step as WorkflowStep, names)).toMatchObject({
      subject: 'Site Issues',
      missing: 'No field chosen',
    });
  });

  /*
    A `{$ref}` is a real answer — the step *is* configured — but the path is a machine
    address. Printing `{"$ref":"steps.s1.output.title"}` on a node would be worse than
    saying where it comes from.
  */
  it('says a referenced value comes from an earlier step rather than printing the path', () => {
    const step = {
      id: 's1',
      type: 'approval.request',
      title: { $ref: 'steps.find.records.0.title' },
    };
    expect(describeStep(step as WorkflowStep, names)).toMatchObject({
      subject: 'from an earlier step',
      missing: null,
    });
  });

  it('describes a condition by its operator', () => {
    const step = {
      id: 's1',
      type: 'condition',
      when: { left: 'a', op: 'gte', right: 3 },
    };
    expect(describeStep(step as WorkflowStep, names)).toMatchObject({
      category: 'logic',
      subject: 'is at least',
    });
  });
});
