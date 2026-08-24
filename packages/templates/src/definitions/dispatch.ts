/**
 * Dispatch Operations (plan.md §42, lines 1666-1693).
 *
 * "Job → triage → assignment → execution → completion → close". No approval stage —
 * §42 does not name one, and a dispatcher closing a delivered job is not a decision
 * that needs a second person. The workflow instead waits for the driver to mark the
 * job delivered, which is the `wait.record` shape §36 exists for.
 */
import type { TemplateDefinition } from './types.js';

const JOB_STATUS = ['Booked', 'Assigned', 'In Transit', 'Delivered', 'Closed', 'Failed'];
const PRIORITY_CHOICES = ['Standard', 'Express', 'Urgent'];

export const dispatchTemplate: TemplateDefinition = {
  key: 'dispatch',
  name: 'Dispatch Operations',
  description:
    'Jobs assigned to drivers and vehicles, triaged by an AI coordinator and closed ' +
    'automatically once delivery is confirmed.',

  collections: [
    {
      name: 'Drivers',
      description: 'People who run jobs.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Phone', type: 'text' },
        { name: 'Licence Number', type: 'text', unique: true },
        { name: 'Available', type: 'boolean' },
      ],
    },
    {
      name: 'Vehicles',
      description: 'The fleet available to be assigned.',
      fields: [
        { name: 'Registration', type: 'text', required: true, unique: true },
        { name: 'Make', type: 'text' },
        { name: 'Capacity (kg)', type: 'number' },
        { name: 'Odometer', type: 'number' },
      ],
    },
    {
      name: 'Locations',
      description: 'Pickup and drop-off points.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Address', type: 'long_text' },
        { name: 'Contact Name', type: 'text' },
        { name: 'Phone', type: 'text' },
      ],
    },
    {
      name: 'Evidence',
      description: 'Proof of delivery — signatures, photos, notes.',
      fields: [
        { name: 'Description', type: 'long_text' },
        { name: 'Captured At', type: 'datetime' },
        { name: 'Photo', type: 'file' },
      ],
    },
    {
      name: 'Jobs',
      description: 'A single movement from a pickup to a drop-off.',
      fields: [
        { name: 'Reference', type: 'text', required: true },
        { name: 'Description', type: 'long_text' },
        { name: 'Priority', type: 'single_select', options: { choices: PRIORITY_CHOICES } },
        { name: 'Status', type: 'single_select', options: { choices: JOB_STATUS } },
        { name: 'Due At', type: 'datetime' },
        { name: 'Pickup', type: 'relationship', relatedCollectionName: 'Locations' },
        { name: 'Drop Off', type: 'relationship', relatedCollectionName: 'Locations' },
        { name: 'Driver', type: 'relationship', relatedCollectionName: 'Drivers' },
        { name: 'Vehicle', type: 'relationship', relatedCollectionName: 'Vehicles' },
        { name: 'Evidence', type: 'relationship', relatedCollectionName: 'Evidence' },
      ],
    },
  ],

  agent: {
    name: 'Dispatch Coordinator',
    description: 'Triages incoming jobs and flags the ones that need moving first.',
    instructions: [
      'You coordinate dispatch jobs.',
      '',
      'When given a job, read it along with its pickup and drop-off locations, then judge',
      'how urgent it is. Reply with exactly one word — Standard, Express or Urgent — and',
      'nothing else. Treat anything already past its due time, or carrying a stated',
      'deadline within the next few hours, as Urgent.',
      '',
      'Use the tools available to you to look up the job before deciding. Never guess at',
      'details you can look up.',
    ].join('\n'),
    grants: [
      { collectionName: 'Jobs', read: true, update: true },
      { collectionName: 'Drivers', read: true },
      { collectionName: 'Vehicles', read: true },
      { collectionName: 'Locations', read: true },
    ],
    canStartWorkflow: true,
  },

  workflow: {
    name: 'Job dispatch',
    description: 'Triages a new job, assigns it, then closes it once delivery is confirmed.',
    triggerCollectionName: 'Jobs',
    buildDefinition: (keys) => {
      const jobs = keys.collectionKey('Jobs');
      const status = keys.fieldKey('Jobs', 'Status');
      const priority = keys.fieldKey('Jobs', 'Priority');

      return {
        start: 'triage',
        steps: [
          {
            id: 'triage',
            type: 'agent.run',
            agent_key: keys.agentKey,
            message: { $ref: 'trigger.record_id' },
            next: 'is_urgent',
          },
          {
            id: 'is_urgent',
            type: 'condition',
            when: { left: { $ref: 'triage.text' }, op: 'contains', right: 'Urgent' },
            if_true: 'mark_urgent',
            if_false: 'assign',
          },
          {
            id: 'mark_urgent',
            type: 'record.update',
            collection: jobs,
            record_id: { $ref: 'trigger.record_id' },
            values: { [priority]: 'Urgent' },
            next: 'assign',
          },
          {
            id: 'assign',
            type: 'record.update',
            collection: jobs,
            record_id: { $ref: 'trigger.record_id' },
            values: { [status]: 'Assigned' },
            next: 'await_delivery',
          },
          // Parks until a driver marks the job delivered. No process is held open
          // while it waits (plan.md line 1509).
          {
            id: 'await_delivery',
            type: 'wait.record',
            collection: jobs,
            record_id: { $ref: 'trigger.record_id' },
            field: status,
            equals: 'Delivered',
            next: 'close_it',
          },
          {
            id: 'close_it',
            type: 'record.update',
            collection: jobs,
            record_id: { $ref: 'trigger.record_id' },
            values: { [status]: 'Closed' },
          },
        ],
      };
    },
  },
};
