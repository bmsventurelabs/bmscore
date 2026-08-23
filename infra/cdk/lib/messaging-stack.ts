/**
 * Messaging — SQS queues and EventBridge Scheduler (plan.md §52).
 *
 * Intentionally a shell in Phase 1. The queues, dead-letter queues and schedule
 * groups belong to Phase 4 (Events + Dynamic Workflows). The stack exists now so
 * Phase 4 adds resources to an already-deployed stack rather than introducing a new
 * one late, and so the stack list matches plan.md line 2025 from the start.
 */
import { Stack, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';

export interface MessagingStackProps extends StackProps {
  config: BmsCoreConfig;
}

export class MessagingStack extends Stack {
  constructor(scope: Construct, id: string, props: MessagingStackProps) {
    super(scope, id, props);
    // Phase 4: agent/workflow queues, DLQs, EventBridge Scheduler group.
    void props.config;
  }
}
