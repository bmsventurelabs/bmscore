/**
 * Construction Operations (plan.md §41, lines 1632-1662).
 *
 * "Issue → triage → assignment → work → inspection → approval → close". The inspection
 * stage is what distinguishes this from Maintenance: a resolved site issue waits for an
 * inspection to pass before anyone may close it, which is `wait.record` (§36) rather
 * than a second approval.
 */
import type { TemplateDefinition } from './types.js';

const ISSUE_STATUS = ['Open', 'Assigned', 'In Progress', 'Awaiting Inspection', 'Closed'];
const SEVERITY_CHOICES = ['Minor', 'Moderate', 'Major', 'Critical'];
const INSPECTION_RESULT = ['Pending', 'Passed', 'Failed'];

export const constructionTemplate: TemplateDefinition = {
  key: 'construction',
  name: 'Construction Operations',
  description:
    'Site issues across projects, triaged by an AI coordinator and held open until an ' +
    'inspection passes and a manager signs off.',

  collections: [
    {
      name: 'Projects',
      description: 'Contracted work, each covering one or more sites.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Client', type: 'text' },
        { name: 'Start Date', type: 'date' },
        { name: 'Target Completion', type: 'date' },
      ],
    },
    {
      name: 'Crews',
      description: 'Teams available to be assigned to site work.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Foreman', type: 'text' },
        { name: 'Size', type: 'number' },
        { name: 'Available', type: 'boolean' },
      ],
    },
    {
      name: 'Contractors',
      description: 'Subcontracted trades.',
      fields: [
        { name: 'Company', type: 'text', required: true },
        { name: 'Contact Name', type: 'text' },
        { name: 'Phone', type: 'text' },
        { name: 'Trade', type: 'text' },
      ],
    },
    {
      name: 'Evidence',
      description: 'Photos and documents recording site conditions and completed work.',
      fields: [
        { name: 'Description', type: 'long_text' },
        { name: 'Captured At', type: 'datetime' },
        { name: 'Photo', type: 'file' },
      ],
    },
    {
      name: 'Sites',
      description: 'Physical locations where work happens.',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Address', type: 'long_text' },
        { name: 'Site Manager', type: 'text' },
        { name: 'Project', type: 'relationship', relatedCollectionName: 'Projects' },
      ],
    },
    {
      name: 'Inspections',
      description: 'Sign-off checks carried out against resolved site issues.',
      fields: [
        { name: 'Title', type: 'text', required: true },
        { name: 'Result', type: 'single_select', options: { choices: INSPECTION_RESULT } },
        { name: 'Inspected On', type: 'date' },
        { name: 'Notes', type: 'long_text' },
        { name: 'Site', type: 'relationship', relatedCollectionName: 'Sites' },
        { name: 'Evidence', type: 'relationship', relatedCollectionName: 'Evidence' },
      ],
    },
    {
      name: 'Site Issues',
      description: 'A defect or obstruction raised on site.',
      fields: [
        { name: 'Title', type: 'text', required: true },
        { name: 'Description', type: 'long_text' },
        { name: 'Severity', type: 'single_select', options: { choices: SEVERITY_CHOICES } },
        { name: 'Status', type: 'single_select', options: { choices: ISSUE_STATUS } },
        { name: 'Raised On', type: 'datetime' },
        { name: 'Site', type: 'relationship', relatedCollectionName: 'Sites' },
        { name: 'Crew', type: 'relationship', relatedCollectionName: 'Crews' },
        { name: 'Contractor', type: 'relationship', relatedCollectionName: 'Contractors' },
        { name: 'Inspection', type: 'relationship', relatedCollectionName: 'Inspections' },
        { name: 'Evidence', type: 'relationship', relatedCollectionName: 'Evidence' },
      ],
    },
  ],

  agent: {
    name: 'Construction Coordinator',
    description: 'Triages site issues and decides which need escalating.',
    instructions: [
      'You coordinate issues raised on construction sites.',
      '',
      'When given a site issue, read it along with the site it concerns, then judge how',
      'severe it is. Reply with exactly one word — Minor, Moderate, Major or Critical —',
      'and nothing else. Treat anything that risks injury, blocks other trades, or',
      'threatens structural integrity as Critical.',
      '',
      'Use the tools available to you to look up the issue and its site before deciding.',
      'Never guess at details you can look up.',
    ].join('\n'),
    grants: [
      { collectionName: 'Site Issues', read: true, update: true },
      { collectionName: 'Sites', read: true },
      { collectionName: 'Crews', read: true },
      { collectionName: 'Inspections', read: true },
    ],
    canStartWorkflow: true,
  },

  workflow: {
    name: 'Site issue triage',
    description: 'Triages a new site issue, then holds it open until inspection passes.',
    triggerCollectionName: 'Site Issues',
    buildDefinition: (keys) => {
      const siteIssues = keys.collectionKey('Site Issues');
      const status = keys.fieldKey('Site Issues', 'Status');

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
            collection: siteIssues,
            record_id: { $ref: 'trigger.record_id' },
            values: { [status]: 'Assigned' },
            next: 'await_inspection',
          },
          {
            id: 'ask_manager',
            type: 'approval.request',
            title: 'Critical site issue needs sign-off',
            description: { $ref: 'triage.text' },
            on_approved: 'assign',
            on_rejected: null,
          },
          // §36's "WAIT UNTIL Inspection.Status = Passed", against the issue's own
          // status field: nothing stays in memory while this waits.
          {
            id: 'await_inspection',
            type: 'wait.record',
            collection: siteIssues,
            record_id: { $ref: 'trigger.record_id' },
            field: status,
            equals: 'Awaiting Inspection',
            next: 'close_it',
          },
          {
            id: 'close_it',
            type: 'record.update',
            collection: siteIssues,
            record_id: { $ref: 'trigger.record_id' },
            values: { [status]: 'Closed' },
          },
        ],
      };
    },
  },
};
