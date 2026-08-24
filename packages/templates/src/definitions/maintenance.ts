/**
 * Maintenance Operations (plan.md §40, lines 1599-1628).
 *
 * Collections, agent and workflow are exactly the ones §40 names. The workflow follows
 * its stated shape — "Fault reported → AI triage → assignment → work → completion
 * evidence → approval → close" — compressed to the steps §31 actually provides.
 */
import type { TemplateDefinition } from './types.js';

const STATUS_CHOICES = ['Open', 'Assigned', 'In Progress', 'Awaiting Approval', 'Closed'];
const PRIORITY_CHOICES = ['Low', 'Medium', 'High', 'Critical'];

export const maintenanceTemplate: TemplateDefinition = {
  key: 'maintenance',
  name: 'Maintenance Operations',
  description:
    'Work orders against assets, with an AI coordinator that triages incoming faults and ' +
    'escalates the critical ones for sign-off before they close.',

  // Spokes first: Work Orders links to every one of them, and a relationship can only
  // point at a collection that already exists.
  collections: [
    {
      name: 'Technicians',
      description: 'People who carry out maintenance work.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Phone', type: 'text' },
        { name: 'Trade', type: 'text' },
        { name: 'Available', type: 'boolean' },
      ],
    },
    {
      name: 'Contractors',
      description: 'External companies used for specialist or overflow work.',
      fields: [
        { name: 'Company', type: 'text', required: true },
        { name: 'Contact Name', type: 'text' },
        { name: 'Phone', type: 'text' },
        { name: 'Speciality', type: 'text' },
      ],
    },
    {
      name: 'Parts',
      description: 'Consumables and spares drawn against work orders.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'SKU', type: 'text', unique: true },
        { name: 'Quantity On Hand', type: 'number' },
        { name: 'Unit Cost', type: 'number' },
      ],
    },
    {
      name: 'Assets',
      description: 'Equipment, vehicles and fixtures that can develop faults.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Asset Tag', type: 'text', unique: true },
        { name: 'Location', type: 'text' },
        { name: 'Installed On', type: 'date' },
      ],
    },
    {
      name: 'Evidence',
      description: 'Photos and documents attached to completed work.',
      fields: [
        { name: 'Description', type: 'long_text' },
        { name: 'Captured At', type: 'datetime' },
        { name: 'Photo', type: 'file' },
      ],
    },
    {
      name: 'Work Orders',
      description: 'A reported fault, from triage through to close-out.',
      fields: [
        { name: 'Title', type: 'text', required: true },
        { name: 'Description', type: 'long_text' },
        { name: 'Priority', type: 'single_select', options: { choices: PRIORITY_CHOICES } },
        { name: 'Status', type: 'single_select', options: { choices: STATUS_CHOICES } },
        { name: 'Reported On', type: 'datetime' },
        { name: 'Asset', type: 'relationship', relatedCollectionName: 'Assets' },
        { name: 'Technician', type: 'relationship', relatedCollectionName: 'Technicians' },
        { name: 'Contractor', type: 'relationship', relatedCollectionName: 'Contractors' },
        { name: 'Parts Used', type: 'relationship', relatedCollectionName: 'Parts' },
        { name: 'Evidence', type: 'relationship', relatedCollectionName: 'Evidence' },
      ],
    },
  ],

  agent: {
    name: 'Maintenance Coordinator',
    description: 'Triages incoming work orders and decides what needs escalating.',
    instructions: [
      'You coordinate maintenance work orders.',
      '',
      'When given a work order, read it along with the asset it concerns, then judge how',
      'urgent it is. Reply with exactly one word — Low, Medium, High or Critical — and',
      'nothing else. Treat anything that risks injury, halts production, or affects a',
      'safety-critical asset as Critical.',
      '',
      'Use the tools available to you to look up the work order and its asset before',
      'deciding. Never guess at details you can look up.',
    ].join('\n'),
    grants: [
      { collectionName: 'Work Orders', read: true, update: true },
      { collectionName: 'Assets', read: true },
      { collectionName: 'Technicians', read: true },
    ],
    canStartWorkflow: true,
  },

  workflow: {
    name: 'Work order triage',
    description: 'Triages a new work order and escalates critical ones for approval.',
    triggerCollectionName: 'Work Orders',
    buildDefinition: (keys) => {
      const workOrders = keys.collectionKey('Work Orders');
      const status = keys.fieldKey('Work Orders', 'Status');

      return {
        start: 'triage',
        steps: [
          {
            id: 'triage',
            type: 'agent.run',
            agent_key: keys.agentKey,
            message: { $ref: 'trigger.record_id' },
            next: 'is_critical',
          },
          {
            id: 'is_critical',
            type: 'condition',
            when: { left: { $ref: 'triage.text' }, op: 'contains', right: 'Critical' },
            if_true: 'ask_manager',
            if_false: 'assign',
          },
          {
            id: 'assign',
            type: 'record.update',
            collection: workOrders,
            record_id: { $ref: 'trigger.record_id' },
            values: { [status]: 'Assigned' },
          },
          {
            id: 'ask_manager',
            type: 'approval.request',
            title: 'Critical work order needs sign-off',
            description: { $ref: 'triage.text' },
            on_approved: 'close_it',
            on_rejected: 'assign',
          },
          {
            id: 'close_it',
            type: 'record.update',
            collection: workOrders,
            record_id: { $ref: 'trigger.record_id' },
            values: { [status]: 'Closed' },
          },
        ],
      };
    },
  },
};
