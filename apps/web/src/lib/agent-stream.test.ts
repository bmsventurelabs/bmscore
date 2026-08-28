import { describe, expect, it } from 'vitest';
import { parseFrame, takeFrames } from './agent-stream';

const frame = (payload: unknown) => `event: message\ndata: ${JSON.stringify(payload)}`;

describe('parseFrame', () => {
  it('reads a token', () => {
    expect(parseFrame(frame({ type: 'token', text: 'Critical' }))).toEqual({
      type: 'token',
      text: 'Critical',
    });
  });

  it('reads a tool call with its rendered summary', () => {
    expect(
      parseFrame(frame({ type: 'tool_call', name: 'read_records', summary: 'Site Issues' })),
    ).toEqual({ type: 'tool_call', name: 'read_records', summary: 'Site Issues' });
  });

  it('reads a tool result, which carries no reason', () => {
    expect(parseFrame(frame({ type: 'tool_result', name: 'read_records', ok: false }))).toEqual({
      type: 'tool_result',
      name: 'read_records',
      ok: false,
    });
  });

  it('accepts either spelling of the token total', () => {
    expect(parseFrame(frame({ type: 'done', usage: { totalTokens: 120 } }))?.type).toBe('done');
    expect(parseFrame(frame({ type: 'done', usage: { total_tokens: 120 } }))).toEqual({
      type: 'done',
      totalTokens: 120,
    });
  });

  it('reports a run failure with its message', () => {
    expect(parseFrame(frame({ type: 'error', message: 'Model unavailable.' }))).toEqual({
      type: 'error',
      message: 'Model unavailable.',
    });
  });

  it('has something to say for an error with no message', () => {
    expect(parseFrame(frame({ type: 'error' }))?.type).toBe('error');
  });

  /*
    There is no event type for model reasoning, deliberately — the agents package records
    that the safest way to honour "do not expose chain-of-thought" is to have no channel
    for it. An unrecognised type must therefore be dropped, not rendered.
  */
  it('ignores an event type it does not know', () => {
    expect(parseFrame(frame({ type: 'reasoning', text: 'internal' }))).toBeNull();
  });

  it.each([': heartbeat', 'event: ping', '', 'data: not json'])(
    'returns null rather than throwing on %p',
    (input) => {
      expect(parseFrame(input)).toBeNull();
    },
  );
});

describe('takeFrames', () => {
  it('consumes whole frames and keeps the remainder', () => {
    const { frames, rest } = takeFrames('data: {"a":1}\n\ndata: {"b":2}\n\ndata: {"c"');
    expect(frames).toEqual(['data: {"a":1}', 'data: {"b":2}']);
    expect(rest).toBe('data: {"c"');
  });

  /*
    A network chunk can split a frame in half. Consuming a partial one truncates the reply
    mid-word, which is invisible until it happens on a slow connection.
  */
  it('holds a partial frame until the rest arrives', () => {
    const first = takeFrames('data: {"type":"tok');
    expect(first.frames).toEqual([]);

    const second = takeFrames(first.rest + 'en","text":"hi"}\n\n');
    expect(second.frames).toHaveLength(1);
    expect(parseFrame(second.frames[0]!)).toEqual({ type: 'token', text: 'hi' });
  });

  it('returns nothing for an empty buffer', () => {
    expect(takeFrames('')).toEqual({ frames: [], rest: '' });
  });
});
