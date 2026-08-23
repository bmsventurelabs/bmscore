/**
 * Observability — dashboards and alarms (plan.md §§49-51, §52).
 *
 * Intentionally a shell in Phase 1. Structured logging is already emitted by the
 * applications; dashboards, alarms and SLOs are Phase 6 hardening work
 * (plan.md line 2625). Declared now so the stack set matches plan.md line 2031.
 */
import { Stack, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';

export interface ObservabilityStackProps extends StackProps {
  config: BmsCoreConfig;
}

export class ObservabilityStack extends Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    // Phase 6: CloudWatch dashboards, alarms, per-tenant metrics.
    void props.config;
  }
}
