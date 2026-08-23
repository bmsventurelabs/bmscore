import type { Session } from '$lib/server/session';

declare global {
  namespace App {
    interface Locals {
      session: Session | null;
    }
    interface PageData {
      user?: { userId: string; email?: string } | null;
    }
  }
}

export {};
