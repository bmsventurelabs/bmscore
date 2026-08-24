<script lang="ts">
  /**
   * Agent Test panel (plan.md §45, lines 1764-1785).
   *
   * Shows high-level tool activity — "Searching Work Orders" — and the agent's reply.
   * It never shows chain-of-thought, and cannot: the API emits no event carrying it.
   *
   * The stream is read with `fetch` + a reader rather than `EventSource`, because
   * `EventSource` can only issue GETs and cannot attach a body. Parsing SSE by hand is
   * a few lines; smuggling a message into a query string would have been worse.
   */
  import { Button } from '$lib/components/ui/button/index.js';
  import { Textarea } from '$lib/components/ui/textarea/index.js';
  import * as Alert from '$lib/components/ui/alert/index.js';
  import { Badge } from '$lib/components/ui/badge/index.js';
  import SendIcon from '@lucide/svelte/icons/send';
  import WrenchIcon from '@lucide/svelte/icons/wrench';
  import type { AgentThreadView } from '$lib/server/api';

  let {
    agentKey,
    org,
    threads = [],
    canRun,
  }: {
    agentKey: string;
    org: string;
    threads?: AgentThreadView[];
    canRun: boolean;
  } = $props();

  type Entry =
    | { kind: 'user'; text: string }
    | { kind: 'agent'; text: string }
    | { kind: 'activity'; text: string }
    | { kind: 'error'; text: string };

  let entries = $state<Entry[]>([]);
  let message = $state('');
  let running = $state(false);
  let usage = $state<{ input: number; output: number; model: string } | null>(null);

  /** Set once a conversation is under way; until then the most recent one is resumed. */
  let startedThreadId = $state<string | null>(null);
  const mostRecentThread = $derived(threads[0]?.threadId ?? null);

  /** Threads are created lazily so opening the page does not litter empty ones. */
  async function ensureThread(): Promise<string> {
    const existing = startedThreadId ?? mostRecentThread;
    if (existing) {
      startedThreadId = existing;
      return existing;
    }

    const response = await fetch(`/agents/${agentKey}/threads?org=${org}`, { method: 'POST' });
    if (!response.ok) throw new Error('Could not start a conversation');
    const { thread } = (await response.json()) as { thread: AgentThreadView };
    startedThreadId = thread.threadId;
    return thread.threadId;
  }

  /** Appends to the last agent entry, or starts one — tokens arrive in fragments. */
  function appendAgentText(text: string) {
    const last = entries[entries.length - 1];
    if (last?.kind === 'agent') {
      entries[entries.length - 1] = { kind: 'agent', text: last.text + text };
    } else {
      entries = [...entries, { kind: 'agent', text }];
    }
  }

  function handleEvent(name: string, payload: Record<string, unknown>) {
    switch (name) {
      case 'tool_call':
        entries = [...entries, { kind: 'activity', text: String(payload.summary ?? '') }];
        break;
      case 'token':
        appendAgentText(String(payload.text ?? ''));
        break;
      case 'done': {
        const u = payload.usage as { inputTokens?: number; outputTokens?: number } | undefined;
        usage = {
          input: u?.inputTokens ?? 0,
          output: u?.outputTokens ?? 0,
          model: String(payload.model ?? ''),
        };
        break;
      }
      case 'error':
        entries = [...entries, { kind: 'error', text: String(payload.message ?? 'Run failed') }];
        break;
      // `tool_result` is consumed but not rendered: a line per call is enough activity,
      // and a matching "…done" for each would double the noise without adding meaning.
    }
  }

  async function send() {
    const text = message.trim();
    if (!text || running) return;

    running = true;
    usage = null;
    message = '';
    entries = [...entries, { kind: 'user', text }];

    try {
      const thread = await ensureThread();
      const response = await fetch(`/agents/${agentKey}/chat?org=${org}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ thread_id: thread, message: text }),
      });

      if (!response.ok || !response.body) {
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        entries = [
          ...entries,
          { kind: 'error', text: body?.error?.message ?? 'The agent could not be reached.' },
        ];
        return;
      }

      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;

        // SSE frames are separated by a blank line; a frame can arrive split across
        // reads, so only complete ones are consumed and the remainder stays buffered.
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          let name = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) name = line.slice(7).trim();
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (!data) continue;
          try {
            handleEvent(name, JSON.parse(data) as Record<string, unknown>);
          } catch {
            // A malformed frame is not worth destroying the conversation over.
          }
        }
      }
    } catch (error) {
      entries = [
        ...entries,
        { kind: 'error', text: error instanceof Error ? error.message : 'The run failed.' },
      ];
    } finally {
      running = false;
    }
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  }
</script>

<div class="space-y-4">
  {#if !canRun}
    <Alert.Root>
      <Alert.Description>
        Publish this agent before testing it. Testing runs the published version, so what you try
        here is exactly what your team gets.
      </Alert.Description>
    </Alert.Root>
  {/if}

  <div class="min-h-48 space-y-3 rounded-lg border bg-muted/30 p-4">
    {#if entries.length === 0}
      <p class="text-sm text-muted-foreground">
        Ask it something — "which work orders are critical right now?"
      </p>
    {/if}

    {#each entries as entry, i (i)}
      {#if entry.kind === 'user'}
        <div class="flex justify-end">
          <div class="max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground">
            {entry.text}
          </div>
        </div>
      {:else if entry.kind === 'activity'}
        <div class="flex items-center gap-2 text-xs text-muted-foreground">
          <WrenchIcon class="size-3" />
          <span>{entry.text}</span>
        </div>
      {:else if entry.kind === 'error'}
        <Alert.Root variant="destructive">
          <Alert.Description>{entry.text}</Alert.Description>
        </Alert.Root>
      {:else}
        <div class="max-w-[85%] text-sm whitespace-pre-wrap">{entry.text}</div>
      {/if}
    {/each}

    {#if running}
      <p class="text-xs text-muted-foreground">Thinking…</p>
    {/if}
  </div>

  {#if usage}
    <div class="flex items-center gap-2 text-xs text-muted-foreground">
      <Badge variant="outline">{usage.model}</Badge>
      <span>{usage.input} in / {usage.output} out tokens</span>
    </div>
  {/if}

  <div class="flex gap-2">
    <Textarea
      bind:value={message}
      rows={2}
      placeholder="Ask the agent something…"
      disabled={!canRun || running}
      onkeydown={onKeydown}
    />
    <Button onclick={send} disabled={!canRun || running || !message.trim()}>
      <SendIcon class="size-4" />
    </Button>
  </div>
  <p class="text-xs text-muted-foreground">⌘/Ctrl + Enter to send.</p>
</div>
