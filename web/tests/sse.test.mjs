import assert from 'node:assert/strict';
import test from 'node:test';
import { readTurnEvents, sseFrames } from '../src/sse.ts';

function chunks(text, size) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) controller.enqueue(bytes.slice(offset, offset + size));
      controller.close();
    },
  });
}

test('reads turn events and tool metadata across byte boundaries', async () => {
  const wire = [
    '\uFEFF: keepalive\r\n\r\n',
    'event: meta\r\ndata:{"turnId":"fixture"}\r\n\r\n',
    'event: status\ndata: {"phase":"tool_start","tool":"codemode",\n',
    'data: "summary":"查询日程"}\n\n',
    'event: status\rdata: {"phase":"tool_end","tool":"codemode","durationMs":152,"isError":false}\r\r',
    'event: text_delta\r\ndata: {"delta":"你好 🪴"}\r\n\r\n',
    'event: scene\ndata: {"xml":"<scene/>"}\n\n',
    'event: done\ndata: {"turnId":"fixture","text":"你好 🪴"}\n\n',
    'event: error\ndata: {"category":"capacity","message":"Agent busy"}\n\n',
  ].join('');
  const expected = [
    { type: 'meta', turnId: 'fixture' },
    { type: 'status', phase: 'tool_start', tool: 'codemode', summary: '查询日程' },
    { type: 'status', phase: 'tool_end', tool: 'codemode', durationMs: 152, isError: false },
    { type: 'text_delta', delta: '你好 🪴' },
    { type: 'done', turnId: 'fixture', text: '你好 🪴' },
    { type: 'error', category: 'capacity', message: 'Agent busy' },
  ];
  for (const size of [1, 5, 41, 1024]) {
    const events = [];
    for await (const event of readTurnEvents(chunks(wire, size))) events.push(event);
    assert.deepEqual(events, expected);
  }
});

test('resets event metadata on empty frames and discards an incomplete last frame', async () => {
  const stream = chunks('event: ignored\n\nid: 1\n: comment\ndata: first\ndata:\n\n' +
    'event: text_delta\ndata: {"delta":"partial"}\n', 3);
  const frames = [];
  for await (const frame of sseFrames(stream)) frames.push(frame);
  assert.deepEqual(frames, [{ event: 'message', data: 'first\n' }]);
});

test('cancels and releases the body when the consumer stops on done', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: done\ndata: {"turnId":"fixture","text":"done"}\n\n'));
    },
    cancel() { cancelled = true; },
  });
  for await (const event of readTurnEvents(stream)) {
    assert.equal(event.type, 'done');
    break;
  }
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});
