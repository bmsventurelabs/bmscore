'use client';

import { useEffect, useRef, useState } from 'react';
import { Badge, Box, Button, Flex, NativeSelect, Stack, Text, Textarea } from '@chakra-ui/react';
import { LuPlus, LuSend, LuWrench } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import type { AgentThreadView } from '@/lib/server/api';
import { createThreadAction } from './actions';

/**
 * One turn's worth of activity, as the stream reports it.
 *
 * Tool calls are kept beside the text rather than folded into it: the interesting part
 * of an agent run is usually what it *did*, and a reply that says "I've updated the
 * record" reads very differently next to evidence that it actually called
 * `update_record`.
 */
interface ToolActivity {
  name: string;
  summary: string;
  ok?: boolean;
}

interface Turn {
  role: 'you' | 'agent';
  text: string;
  tools: ToolActivity[];
  error?: string;
  usage?: { total: number };
}

interface ChatPanelProps {
  workspaceKey: string;
  agentKey: string;
  threads: AgentThreadView[];
  published: boolean;
}

/**
 * The Chat tab.
 *
 * Messages are not stored anywhere queryable — the conversation lives in LangGraph
 * checkpoints keyed by the thread id, and there is no history endpoint. So this holds
 * the turns for as long as the tab is open and says plainly that a reload starts blank,
 * rather than implying the transcript was lost.
 */
export function ChatPanel({ workspaceKey, agentKey, threads, published }: ChatPanelProps) {
  const [threadId, setThreadId] = useState<string | null>(threads[0]?.threadId ?? null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Switching thread switches conversation; nothing here can be carried across.
  useEffect(() => {
    setTurns([]);
  }, [threadId]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [turns]);

  useEffect(() => () => abortRef.current?.abort(), []);

  async function startThread() {
    setError(undefined);
    const result = await createThreadAction(workspaceKey, agentKey);
    if (result.error) setError(result.error);
    else if (result.threadId) setThreadId(result.threadId);
  }

  async function send() {
    const message = draft.trim();
    if (!message || !threadId || streaming) return;

    setDraft('');
    setError(undefined);
    setTurns((current) => [
      ...current,
      { role: 'you', text: message, tools: [] },
      { role: 'agent', text: '', tools: [] },
    ]);
    setStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    // Update the last turn in place as events arrive.
    const patch = (change: (turn: Turn) => Turn) =>
      setTurns((current) =>
        current.map((turn, index) => (index === current.length - 1 ? change(turn) : turn)),
      );

    try {
      const response = await fetch('/api/agent-stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceKey, agentKey, threadId, message }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const failure = (await response.json().catch(() => null)) as { error?: string } | null;
        patch((turn) => ({ ...turn, error: failure?.error ?? 'The agent could not be reached.' }));
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE frames are separated by a blank line, and a chunk can split one, so only
        // whole frames are consumed and the remainder stays in the buffer.
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          handleFrame(frame, patch);
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch (streamError) {
      if ((streamError as Error).name !== 'AbortError') {
        patch((turn) => ({ ...turn, error: 'The connection dropped mid-reply.' }));
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
    }
  }

  return (
    <Flex direction="column" height="full" minH={0}>
      <Flex align="center" gap={2} px={3} py={2} borderBottomWidth="1px" borderColor="border">
        <NativeSelect.Root size="xs" flex="1">
          <NativeSelect.Field
            aria-label="Conversation"
            value={threadId ?? ''}
            onChange={(event) => setThreadId(event.target.value || null)}
          >
            {threads.length === 0 ? <option value="">No conversations yet</option> : null}
            {threads.map((thread) => (
              <option key={thread.threadId} value={thread.threadId}>
                {thread.title ?? 'Untitled'}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
        <Button size="xs" variant="outline" onClick={startThread} disabled={streaming}>
          <LuPlus /> New
        </Button>
      </Flex>

      <Box ref={scrollRef} flex="1" minH={0} overflowY="auto" px={3} py={3}>
        {error ? <FormAlert>{error}</FormAlert> : null}

        {!published ? (
          <FormAlert status="info">Only a published agent runs. Publish it to chat.</FormAlert>
        ) : threads.length === 0 ? (
          <Text fontSize="sm" color="fg.muted">
            Start a conversation to talk to this agent.
          </Text>
        ) : turns.length === 0 ? (
          <Text fontSize="sm" color="fg.muted">
            No messages in this session. Replies are not stored anywhere this page can read back, so
            reopening a conversation starts blank — the agent still remembers it.
          </Text>
        ) : null}

        <Stack gap={4} pt={turns.length > 0 ? 1 : 0}>
          {turns.map((turn, index) => (
            <Stack key={index} gap={1.5} align={turn.role === 'you' ? 'flex-end' : 'flex-start'}>
              <Text fontSize="2xs" color="fg.subtle" textTransform="uppercase" letterSpacing="wide">
                {turn.role}
              </Text>

              {turn.tools.length > 0 ? (
                <Stack gap={1} width="full">
                  {turn.tools.map((tool, position) => (
                    <Flex key={position} align="center" gap={1.5}>
                      <Badge
                        size="sm"
                        variant="subtle"
                        colorPalette={tool.ok === false ? 'red' : tool.ok ? 'green' : 'gray'}
                      >
                        <LuWrench /> {tool.name}
                      </Badge>
                      <Text fontSize="xs" color="fg.muted" truncate>
                        {tool.summary}
                      </Text>
                    </Flex>
                  ))}
                </Stack>
              ) : null}

              {turn.text ? (
                <Box
                  maxW="90%"
                  bg={turn.role === 'you' ? 'bg.emphasized' : 'bg.subtle'}
                  borderRadius="l2"
                  px={3}
                  py={2}
                >
                  <Text fontSize="sm" whiteSpace="pre-wrap">
                    {turn.text}
                  </Text>
                </Box>
              ) : turn.role === 'agent' && streaming && index === turns.length - 1 ? (
                <Text fontSize="sm" color="fg.subtle">
                  Thinking…
                </Text>
              ) : null}

              {turn.error ? (
                <Text fontSize="xs" color="fg.error">
                  {turn.error}
                </Text>
              ) : null}
              {turn.usage ? (
                <Text fontSize="2xs" color="fg.subtle">
                  {turn.usage.total.toLocaleString()} tokens
                </Text>
              ) : null}
            </Stack>
          ))}
        </Stack>
      </Box>

      <Flex gap={2} p={3} borderTopWidth="1px" borderColor="border" align="flex-end">
        <Textarea
          size="sm"
          rows={2}
          resize="none"
          placeholder={threadId ? 'Ask the agent…' : 'Start a conversation first'}
          value={draft}
          disabled={!threadId || !published || streaming}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <Button
          size="sm"
          onClick={() => void send()}
          loading={streaming}
          disabled={!threadId || !published || !draft.trim()}
          aria-label="Send"
        >
          <LuSend />
        </Button>
      </Flex>
    </Flex>
  );
}

/**
 * One SSE frame.
 *
 * The five event types are the whole contract: `token`, `tool_call`, `tool_result`,
 * `done`, `error`. An unrecognised one is ignored rather than shown, since a future
 * event type appearing as noise in the transcript is worse than not appearing at all.
 */
function handleFrame(frame: string, patch: (change: (turn: Turn) => Turn) => void) {
  const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
  if (!dataLine) return;

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  } catch {
    return;
  }

  switch (event.type) {
    case 'token':
      patch((turn) => ({ ...turn, text: turn.text + String(event.text ?? '') }));
      break;
    case 'tool_call':
      patch((turn) => ({
        ...turn,
        tools: [
          ...turn.tools,
          { name: String(event.name ?? ''), summary: String(event.summary ?? '') },
        ],
      }));
      break;
    case 'tool_result':
      patch((turn) => ({
        ...turn,
        // Mark the most recent call of that name, which is the one that just returned.
        tools: turn.tools.map((tool, index) =>
          index ===
          turn.tools.reduce(
            (last, candidate, position) => (candidate.name === event.name ? position : last),
            -1,
          )
            ? { ...tool, ok: Boolean(event.ok) }
            : tool,
        ),
      }));
      break;
    case 'done': {
      const usage = event.usage as { totalTokens?: number; total_tokens?: number } | undefined;
      const total = usage?.totalTokens ?? usage?.total_tokens;
      if (typeof total === 'number') patch((turn) => ({ ...turn, usage: { total } }));
      break;
    }
    case 'error':
      patch((turn) => ({ ...turn, error: String(event.message ?? 'The agent run failed.') }));
      break;
    default:
      break;
  }
}
