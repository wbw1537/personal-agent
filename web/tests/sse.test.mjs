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

test('reads streamed A2UI and cumulative done messages while skipping malformed A2UI frames', async () => {
  const create = { version: '1.0', createSurface: { surfaceId: 'fixture' } };
  const update = { version: '1.0', updateDataModel: { surfaceId: 'fixture', path: '/label', value: '更新' } };
  const done = { turnId: 'fixture', text: '', a2ui: [create, update] };
  const stream = chunks(`event: a2ui\ndata: ${JSON.stringify({ messages: [create] })}\n\n` +
    'event: a2ui\ndata: {\n\nevent: a2ui\ndata: {"messages":{}}\n\n' +
    `event: a2ui\ndata: ${JSON.stringify({ messages: [update] })}\n\n` +
    `event: done\ndata: ${JSON.stringify(done)}\n\n`, 2);
  const events = [];
  for await (const event of readTurnEvents(stream)) events.push(event);
  assert.deepEqual(events, [
    { type: 'a2ui', messages: [create] }, { type: 'a2ui', messages: [update] }, { type: 'done', ...done },
  ]);
});

test('accepts A2UI first delivered on done and keeps valid text if done A2UI is invalid', async () => {
  const a2ui = [{ version: '1.0', deleteSurface: { surfaceId: 'fixture' } }];
  const valid = { turnId: 'first', text: '', a2ui };
  const invalid = { turnId: 'second', text: 'Available reply' };
  const events = [];
  for await (const event of readTurnEvents(chunks(
    `event: done\ndata: ${JSON.stringify(valid)}\n\n` +
    `event: done\ndata: ${JSON.stringify({ ...invalid, a2ui: {} })}\n\n`, 7,
  ))) events.push(event);
  assert.deepEqual(events, [{ type: 'done', ...valid }, { type: 'done', ...invalid }]);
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
