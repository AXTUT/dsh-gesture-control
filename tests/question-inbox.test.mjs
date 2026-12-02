import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Execute the exact inbox code that ships, without a UI renderer, network, or Host.
const client = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const start = '// src/question-inbox.js';
const end = '// This separate scene';
assert.equal(client.split(start).length, 2);
assert.equal(client.split(end).length, 2);
const { QuestionInbox } = vm.runInNewContext(start + client.split(start)[1].split(end)[0] + '\n({ QuestionInbox })', { queueMicrotask }, { timeout: 1000 });
const plain = (value) => JSON.parse(JSON.stringify(value));
const choice = (id = 'q') => ({ id, question: 'Choose the next step', options: [{ label: 'One' }, { label: 'Two' }] });
const live = { state: 'open', closed: false, channel: 'waterfall' };
function store(initial) {
  let value = initial;
  const subscribers = new Set();
  return { getSnapshot: () => value, subscribers, subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    set(next, quiet = false) { value = next; if (!quiet) for (const fn of subscribers) fn(); } };
}
function original(sid, questions = [choice()], { callId = 'call-' + sid, kind = 'question', review, send, snap = live } = {}) {
  const state = store(snap), writes = [];
  const unavailable = () => { throw Error('The inbox must not mutate or dismiss the native card'); };
  const card = { key: `question:${sid}:${callId}`, sessionId: sid, callId: callId || undefined, questions, kind, review,
    dismissal: callId ? 'hide' : 'cancel', getSnapshot: state.getSnapshot, subscribe: state.subscribe,
    dismiss: unavailable, takeTime: unavailable, holdFocus: unavailable, engage: unavailable,
    answer(batch) { writes.push(plain(batch)); return send?.(batch) ?? Promise.resolve(); } };
  return { card, state, writes };
}
function fixture(t, pairs, opt = {}) {
  const navigation = store({ id: 'A', draft: 'unsubmitted draft A', scroll: 254 });
  const visible = store(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(id => ({ sessionId: id, title: 'Session ' + id, workspaceTitle: 'Work ' + id })));
  const statuses = store(new Map(pairs.map(p => [p.card.sessionId, { pendingInteraction: p.card }])));
  const online = store(true), projections = store(new Map()), catalog = store(true);
  let changes = 0;
  const inbox = new QuestionInbox({ status: opt.noService ? undefined : statuses, sources: [navigation, visible, online, projections, catalog],
    visible: visible.getSnapshot, current: () => navigation.getSnapshot().id, connected: online.getSnapshot, catalogReady: catalog.getSnapshot,
    settled: (sid, call) => projections.getSnapshot().get(sid)?.settled?.find(x => x.callId === call),
    continued: (sid, call) => projections.getSnapshot().get(sid)?.active?.some(x => x.callId === call && x.state === 'continued'),
    active: () => opt.active?.() ?? true, changed: () => { changes++; },
    canPopup: opt.canPopup, openPopup: opt.openPopup });
  const stop = inbox.start(); t.after(stop);
  return { inbox, navigation, visible, statuses, online, projections, catalog, changes: () => changes, stop };
}
function select(f, id) { const r = f.inbox.rows.find(r => r.sessionId === id); assert.ok(r); f.inbox.select(r); return r; }
function pick(f, row, label = 'One') { f.inbox.edit(row, row.card.questions[f.inbox.page], 'option', label); }

test('A remains byte-for-byte untouched while only B receives its original batch and C stays available', async (t) => {
  const a = original('A'), b = original('B'), c = original('C');
  const f = fixture(t, [a, b, c]);
  const untouched = f.navigation.getSnapshot();
  assert.deepEqual(plain(f.inbox.rows.map(row => row.sessionId)), ['B', 'C']);
  const row = select(f, 'B'); pick(f, row, 'Two');
  assert.deepEqual(b.writes, [], 'choosing only updates the draft');
  await f.inbox.submit(row);
  assert.deepEqual(b.writes, [{ answers: [{ id: 'q', selected: ['Two'] }] }]);
  assert.equal(a.writes.length + c.writes.length, 0);
  assert.equal(f.navigation.getSnapshot(), untouched);
  assert.equal(f.inbox.feedback.kind, 'sent');
  assert.deepEqual(plain(f.inbox.rows.map(row => row.sessionId)), ['C']);
  f.projections.set(new Map([['C', { settled: [{ callId: b.card.callId, answers: b.writes[0].answers }] }]]));
  assert.equal(f.inbox.feedback.kind, 'sent', 'another session cannot settle the receipt');
  f.projections.set(new Map([['B', { settled: [{ callId: b.card.callId, answers: b.writes[0].answers }] }]]));
  assert.equal(f.inbox.feedback.kind, 'recorded');
});

test('single, multi with custom, text and explicit skip form one complete batch, never a chat message', async (t) => {
  const b = original('B', [choice('one'), { ...choice('many'), multiSelect: true }, { id: 'text', question: 'Text?' }, choice('skip')]);
  const f = fixture(t, [b]), row = select(f, 'B');
  pick(f, row);
  assert.equal(f.inbox.batch(row), null);
  await f.inbox.submit(row); assert.equal(b.writes.length, 0);
  f.inbox.goto(row, 1); pick(f, row); pick(f, row, 'Two');
  f.inbox.edit(row, b.card.questions[1], 'custom', ' edge case ');
  f.inbox.goto(row, 2); f.inbox.edit(row, b.card.questions[2], 'custom', '  Remains a text answer  ');
  f.inbox.goto(row, 3); f.inbox.edit(row, b.card.questions[3], 'skip');
  await f.inbox.submit(row);
  assert.deepEqual(b.writes[0], { answers: [
    { id: 'one', selected: ['One'] }, { id: 'many', selected: ['One', 'Two'], custom: 'edge case' },
    { id: 'text', selected: [], custom: 'Remains a text answer' }, { id: 'skip', selected: [] },
  ] });
});

test('approval, plan-review, historical, continued, foreign session and invisible rows never get an answer action', (t) => {
  const f = fixture(t, [original('B', [{ ...choice(), intent: { kind: 'approval' } }]),
    original('C', [choice()], { kind: 'plan-review' }), original('D', [choice()], { review: [] }),
    original('E', [choice()], { snap: { ...live, channel: 'rpc', state: 'continued' } }),
    original('F'), original('G', [choice(), choice()]), original('Z')]);
  f.visible.set(f.visible.getSnapshot().filter(r => r.sessionId !== 'F'));
  assert.equal(f.inbox.rows.length, 0);
  f.statuses.set(new Map([['B', { pendingInteraction: original('C').card }]]));
  assert.equal(f.inbox.rows.length, 0);
});

test('unpublished repaint still rechecks live identity, changed questions, visibility and current menu target', async (t) => {
  const b = original('B'); const f = fixture(t, [b]); let row = select(f, 'B'); pick(f, row);
  const fresh = original('B');
  f.statuses.set(new Map([['B', { pendingInteraction: fresh.card }]]), true);
  await f.inbox.submit(row);
  assert.equal(b.writes.length + fresh.writes.length, 0);
  row = select(f, 'B'); pick(f, row);
  fresh.card.questions[0].question += ' changed';
  await f.inbox.submit(row); assert.equal(fresh.writes.length, 0);
  row = select(f, 'B'); pick(f, row);
  f.navigation.set({ ...f.navigation.getSnapshot(), id: 'B' }, true);
  await f.inbox.submit(row);
  assert.equal(fresh.writes.length, 0); assert.equal(f.inbox.rows.length, 0);
  assert.equal(f.inbox.fallbackAllowed(f.inbox.feedback), false);
});

test('card subscription updates countdown, keeps a still-owned draft, and offers only native review after expiry', async (t) => {
  const b = original('B'), c = original('C'), f = fixture(t, [b, c]);
  const row = select(f, 'B'); pick(f, row);
  const changes = f.changes();
  b.state.set({ ...live, countdown: { running: true, remainingMs: 1260 } });
  assert.ok(f.changes() > changes);
  b.state.set({ ...live, channel: 'none' });
  assert.equal(f.inbox.selected, null); assert.equal(f.inbox.feedback.kind, 'changed');
  b.state.set(live);
  assert.equal(select(f, 'B'), row); assert.deepEqual(plain(f.inbox.draft(row, row.card.questions[0]).selected), ['One']);
  b.state.set({ ...live, state: 'continued', channel: 'rpc' });
  assert.equal(f.inbox.feedback.kind, 'continued'); assert.equal(f.inbox.fallbackAllowed(f.inbox.feedback), true);
  await f.inbox.submit(row);
  assert.equal(b.writes.length, 0);
  f.online.set(false);
  assert.equal(f.inbox.rows.length, 0);
  assert.equal(f.inbox.fallbackAllowed(f.inbox.feedback), false);
});

test('one attempted send, no automatic retries on failure, and a different answer never confirms it', async (t) => {
  let reject;
  const b = original('B', [choice()], { send: () => new Promise((_, fail) => { reject = fail; }) });
  const f = fixture(t, [b]), row = select(f, 'B'); pick(f, row);
  const pending = f.inbox.submit(row);
  await f.inbox.submit(row); assert.equal(b.writes.length, 1);
  reject(Error('uncertain transport')); await pending;
  assert.equal(f.inbox.feedback.kind, 'uncertain'); assert.equal(f.inbox.fallbackAllowed(f.inbox.feedback), true);
  assert.equal(f.inbox.rows.length, 0);
  f.projections.set(new Map([['B', { settled: [{ callId: b.card.callId, answers: [{ id: 'q', selected: ['Two'] }] }] }]]));
  assert.equal(f.inbox.feedback.kind, 'different'); assert.equal(b.writes.length, 1);
});

test('a legacy unkeyed question can be sent but no unrelated projection confirms it', async (t) => {
  const b = original('B', [choice()], { callId: '' });
  const f = fixture(t, [b]), row = select(f, 'B'); pick(f, row);
  await f.inbox.submit(row);
  f.projections.set(new Map([['B', { settled: [{ callId: 'another-call', answers: b.writes[0].answers }] }]]));
  assert.equal(f.inbox.feedback.kind, 'sent');
});

test('numbers select without sending, only an active card can handle a fist', async (t) => {
  let active = true;
  const b = original('B'), f = fixture(t, [b], { active: () => active });
  select(f, 'B');
  await f.inbox.gesture({ type: 'number', number: 2 }, false);
  assert.equal(b.writes.length, 0);
  active = false;
  await f.inbox.gesture({ type: 'fist' }, false); assert.equal(b.writes.length, 0);
  active = true;
  await f.inbox.gesture({ type: 'fist' }, true); assert.equal(b.writes.length, 0);
  await f.inbox.gesture({ type: 'fist' }, false);
  assert.deepEqual(b.writes[0].answers, [{ id: 'q', selected: ['Two'] }]);
});

test('examples can run without a native service; live examples never address a real conversation', async (t) => {
  const b = original('B'), f = fixture(t, [b], { noService: true });
  assert.equal(f.inbox.ready, false); assert.equal(f.inbox.real.length, 0);
  f.inbox.showExample(true);
  const row = select(f, 'example-1'); pick(f, row, '先兼容，再逐步切换');
  await f.inbox.submit(row);
  assert.equal(f.inbox.feedback.kind, 'demoSent');
  assert.deepEqual(plain(f.inbox.rows.map(item => item.sessionId)), ['example-2']);
  f.inbox.showExample(false); assert.equal(f.inbox.rows.length, 0); assert.equal(b.writes.length, 0);
});

test('disconnect, visibility changes, closing, and disposal perform no native action', async (t) => {
  const b = original('B'), f = fixture(t, [b]); let row = select(f, 'B'); pick(f, row);
  f.online.set(false);
  assert.equal(f.inbox.feedback.kind, 'interrupted');
  assert.equal(f.inbox.rows.length, 0); assert.equal(b.state.subscribers.size, 0);
  await f.inbox.submit(row); assert.equal(b.writes.length, 0);
  f.online.set(true); row = select(f, 'B'); pick(f, row); f.inbox.back();
  assert.equal(b.writes.length, 0);
  f.stop();
  assert.equal(f.statuses.subscribers.size + f.visible.subscribers.size + b.state.subscribers.size, 0);
});

const flushPopup = () => new Promise(resolve => queueMicrotask(resolve));
function autoFixture(t, pairs = [], opt = {}) {
  const popup = { allowed: true, opened: [], current: false };
  const f = fixture(t, pairs, { canPopup: () => popup.allowed, openPopup: row => {
    popup.opened.push(row.card);
    popup.current = true;
  }, active: () => popup.current, ...opt });
  return Object.assign(f, { popup });
}
function deliver(f, ...cards) {
  const next = new Map(f.statuses.getSnapshot());
  for (const { card } of cards) next.set(card.sessionId, { pendingInteraction: card });
  f.statuses.set(next);
}

test('a new B question opens directly without input or an answer and does not disturb A', async (t) => {
  const f = autoFixture(t), a = original('A'), b = original('B');
  const main = f.navigation.getSnapshot();
  deliver(f, a, b);
  assert.equal(f.inbox.selected, null);
  await flushPopup();
  assert.equal(f.inbox.selected.card, b.card);
  assert.equal(f.inbox.autoSelected, true);
  assert.deepEqual(f.popup.opened, [b.card]);
  assert.strictEqual(f.navigation.getSnapshot(), main);
  assert.deepEqual(b.writes, []);
  await f.inbox.gesture({ type: 'fist' }, false);
  assert.deepEqual(b.writes, [], 'a bare fist cannot submit a new blank popup');
  assert.deepEqual(a.writes, []);
});

test('observable new questions queue by arrival rather than sidebar order and never replace an edited card', async (t) => {
  const f = autoFixture(t), c = original('C'), b = original('B'), d = original('D');
  f.popup.allowed = false;
  deliver(f, c); await flushPopup();
  deliver(f, b); await flushPopup();
  assert.deepEqual(plain(f.inbox.rows.map(row => row.sessionId)), ['B', 'C']);
  assert.deepEqual(f.popup.opened, []);
  f.popup.allowed = true; f.inbox.schedulePopup(); await flushPopup();
  assert.equal(f.inbox.selected.card, c.card);
  const row = f.inbox.selected; pick(f, row);
  deliver(f, d); await flushPopup();
  assert.equal(f.inbox.selected, row);
  assert.deepEqual(plain(f.inbox.draft(row, c.card.questions[0]).selected), ['One']);
  await f.inbox.submit(row);
  await flushPopup();
  assert.deepEqual(f.popup.opened, [c.card, b.card]);
  assert.equal(f.inbox.selected.card, b.card);
  assert.equal(c.writes.length, 1); assert.equal(b.writes.length + d.writes.length, 0);
});

test('dismiss keeps the original questions and existing queue in the list; only a later call pops', async (t) => {
  const f = autoFixture(t), b = original('B'), c = original('C');
  deliver(f, b, c); await flushPopup();
  f.inbox.back(); f.popup.current = false;
  f.inbox.refresh(); await flushPopup();
  assert.equal(f.inbox.selected, null);
  assert.deepEqual(plain(f.inbox.rows.map(row => row.sessionId)), ['B', 'C']);
  const bClone = original('B');
  deliver(f, bClone); await flushPopup();
  assert.deepEqual(f.popup.opened, [b.card]);
  const b2 = original('B', [choice()], { callId: 'new-B' });
  deliver(f, b2); await flushPopup();
  assert.deepEqual(f.popup.opened, [b.card, b2.card]);
  assert.equal(b.writes.length + c.writes.length + bClone.writes.length + b2.writes.length, 0);
});

test('initial questions, a known foreground question, a nonvisible one and known reconnect replay never pop', async (t) => {
  const old = original('B'), a = original('A'), f = autoFixture(t, [old, a]);
  await flushPopup();
  f.navigation.set({ ...f.navigation.getSnapshot(), id: 'C' });
  await flushPopup();
  const d = original('D');
  const all = f.visible.getSnapshot();
  f.visible.set(all.filter(row => row.sessionId !== 'D'));
  deliver(f, d); await flushPopup();
  f.visible.set(all); await flushPopup();
  assert.deepEqual(f.popup.opened, []);
  f.online.set(false);
  deliver(f, original('B'));
  f.online.set(true); await flushPopup();
  assert.deepEqual(f.popup.opened, []);
  assert.equal(f.inbox.rows.length, 3);
});

test('only a still-live native request may pop after waiting for its channel or the foreground', async (t) => {
  const f = autoFixture(t), b = original('B', [choice()], { snap: { ...live, channel: 'none' } }), c = original('C');
  f.popup.allowed = false;
  deliver(f, b, c);
  await flushPopup();
  assert.deepEqual(f.popup.opened, []);
  c.state.set({ ...live, channel: 'rpc', state: 'continued' });
  f.popup.allowed = true; f.inbox.schedulePopup(); await flushPopup();
  assert.deepEqual(f.popup.opened, []);
  b.state.set(live); await flushPopup();
  assert.deepEqual(f.popup.opened, [b.card]);
  assert.equal(f.inbox.selected.card, b.card);
});

test('a stale opener revalidates exact request and membership before displaying', async (t) => {
  const f = autoFixture(t), b = original('B');
  deliver(f, b);
  f.statuses.set(new Map([['B', { pendingInteraction: original('B').card }]]), true);
  await flushPopup();
  assert.deepEqual(f.popup.opened, []); assert.equal(f.inbox.selected, null);
  const replacement = original('E');
  deliver(f, replacement);
  f.visible.set(f.visible.getSnapshot().filter(row => row.sessionId !== 'E'), true);
  await flushPopup();
  assert.deepEqual(f.popup.opened, []); assert.equal(f.inbox.selected, null);
});

test('render wiring suppresses auto focus and requires a new neutral hand interval', () => {
  assert.match(client, /const automatic = inbox\.autoSelected && previous\?\.row !== selectedRow;\s*const mayMove = !automatic/);
  assert.match(client, /openPopup: \(\) => \{\s*\/\/ [^\n]*\s*if \(camera\.enabled\) camera\.suspend\(\);\s*return view\.select\("inbox"\)/);
  const cameraCode = client.split('// src/camera.js')[1].split('// src/dual-wire.js')[0];
  const Cam = vm.runInNewContext(cameraCode + '\nCameraPreview', { GestureGate: class { reset() {} } });
  const camera = new Cam({ contextKey: () => 'A' });
  const old = camera.contextKey(); camera.suspend();
  assert.notEqual(camera.contextKey(), old);
  assert.equal(camera.acceptAfterVisibility({ pose: 'fist' }, 0), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'fist' }, 900), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'none' }, 1000), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'none' }, 1250), false);
  assert.equal(camera.acceptAfterVisibility({ pose: '1' }, 1400), true);
});

const load = (from, to, names, globals = {}) => {
  assert.equal(client.split(from).length, 2);
  assert.equal(client.split(to).length, 2);
  return vm.runInNewContext(client.split(from)[1].split(to)[0] + '\n({' + names.join(', ') + '})', globals, { timeout: 1000 });
};

test('thumb close requires a ready, connected, non-demo native snapshot', (t) => {
  const f = fixture(t, []), close = () => assert.fail('unverified empty list closed');
  assert.equal(f.inbox.canThumbClose, true);
  f.catalog.set(false);
  assert.equal(f.inbox.emptyState, 'checking'); assert.equal(f.inbox.closeOnThumb(close), false);
  f.catalog.set(true); f.online.set(false);
  assert.equal(f.inbox.emptyState, 'checking'); assert.equal(f.inbox.closeOnThumb(close), false);
  f.online.set(true); f.statuses.set(undefined);
  assert.equal(f.inbox.emptyState, 'checking'); assert.equal(f.inbox.closeOnThumb(close), false);
  f.statuses.set(new Map()); f.inbox.showExample(true);
  assert.equal(f.inbox.canThumbClose, false); assert.equal(f.inbox.closeOnThumb(close), false);
  f.inbox.showExample(false);
  assert.equal(f.inbox.canThumbClose, true);
});

test('a new wait in the authoritative snapshot wins over a stale empty render', (t) => {
  const f = fixture(t, []), b = original('B', [choice()], { snap: { ...live, channel: 'none' } });
  assert.equal(f.inbox.canThumbClose, true);
  f.statuses.set(new Map([['B', { pendingInteraction: b.card }]]), true);
  assert.equal(f.inbox.rows.length, 0);
  assert.equal(f.inbox.closeOnThumb(() => assert.fail('missed the new B request')), false);
  f.inbox.refresh();
  assert.equal(f.inbox.emptyState, 'waiting'); assert.equal(f.inbox.canThumbClose, false);
  b.state.set(live); assert.equal(f.inbox.rows.length, 1);
  b.state.set({ ...live, state: 'continued', channel: 'rpc' });
  assert.equal(f.inbox.emptyState, 'empty'); assert.equal(f.inbox.canThumbClose, true);
});

test('thumb waits for submission and native closure even after the selectable row disappears', async (t) => {
  let release;
  const b = original('B', [choice()], { send: () => new Promise(resolve => { release = resolve; }) });
  const f = fixture(t, [b]), row = select(f, 'B'); pick(f, row);
  const pending = f.inbox.submit(row), close = () => assert.fail('native request is still waiting');
  f.inbox.refresh();
  assert.equal(f.inbox.rows.length, 0);
  assert.equal(f.inbox.flight, true); assert.equal(f.inbox.closeOnThumb(close), false);
  release(); await pending;
  assert.equal(f.inbox.flight, false); assert.equal(f.inbox.feedback.kind, 'sent');
  assert.equal(f.inbox.emptyState, 'waiting'); assert.equal(f.inbox.closeOnThumb(close), false);
  b.state.set({ ...live, closed: true, channel: 'none' });
  assert.equal(f.inbox.emptyState, 'empty');
  let returned;
  assert.equal(f.inbox.closeOnThumb(id => { returned = id; }), true);
  assert.equal(returned, 'A'); assert.equal(b.writes.length, 1);
});

function focusFixture(current = 'A') {
  const body = {}, overlay = { closest: selector => selector === '.dsh-gc' }, editor = { closest: () => null };
  const page = { hidden: false, hasFocus: () => true, body, activeElement: overlay };
  const source = store({ key: current }), binding = { sessionId: 'A', ctx: {} };
  const calls = { focus: 0, send: 0, continued: 0 }, draft = { text: 'draft A', anchor: 2, focus: 5 };
  const adapter = { _currentSource: () => source, _status: () => undefined, _borrow: () => binding,
    _shell: b => {
      assert.strictEqual(b, binding);
      return { focus: () => { calls.focus++; page.activeElement = editor; } };
    }, current: () => ({ sessionId: source.getSnapshot().key }), contextKey: () => source.getSnapshot().key,
    getDraft: () => draft.text, sendDraft: () => { calls.send++; }, continueSession: () => { calls.continued++; } };
  return { page, source, binding, calls, adapter, draft, editor, overlay };
}

test('the native focus face is borrowed only for the same current session and preserves existing focus', () => {
  const { restoreInboxComposer } = load('// This separate scene never falls through to the current session or the peer.\n', '// src/question-inbox-view.js',
    ['restoreInboxComposer'], { GestureController: class {}, snapshot: s => s?.getSnapshot?.() });
  const f = focusFixture();
  assert.equal(restoreInboxComposer(f.adapter, 'A', f.page), true);
  assert.equal(f.page.activeElement, f.editor);
  assert.equal(restoreInboxComposer(f.adapter, 'A', f.page), false);
  f.page.activeElement = f.overlay; f.source.set({ key: 'B' });
  assert.equal(restoreInboxComposer(f.adapter, 'A', f.page), false);
  f.source.set({ key: 'A' }); f.adapter._status = () => ({ pendingInteraction: {} });
  assert.equal(restoreInboxComposer(f.adapter, 'A', f.page), false);
  f.adapter._status = () => undefined;
  const shell = f.adapter._shell;
  f.adapter._shell = b => { const input = shell(b); f.page.activeElement = { closest: () => null }; return input; };
  assert.equal(restoreInboxComposer(f.adapter, 'A', f.page), false, 'a more recent focus movement is respected');
  f.page.activeElement = f.overlay;
  f.adapter._shell = b => { const input = shell(b); f.adapter._borrow = () => ({ ...b }); return input; };
  assert.equal(restoreInboxComposer(f.adapter, 'A', f.page), false, 'same-id generation changed');
  assert.deepEqual(f.calls, { focus: 1, send: 0, continued: 0 });
  assert.deepEqual(f.draft, { text: 'draft A', anchor: 2, focus: 5 });
});

test('real dispatcher and closer consume thumb, require neutral again, and allow the next question to pop', async (t) => {
  const f = autoFixture(t), ui = focusFixture(), b = original('B');
  const { GestureController } = load('// src/controller.js', '// src/gestures.js', ['GestureController']);
  const { InboxGestureController, dismissEmptyInbox } = load('// This separate scene never falls through to the current session or the peer.\n',
    '// src/question-inbox-view.js', ['InboxGestureController', 'dismissEmptyInbox'],
    { GestureController, snapshot: s => s?.getSnapshot?.(), document: ui.page });
  const { CameraPreview } = load('// src/camera.js', '// src/dual-wire.js', ['CameraPreview'],
    { GestureGate: class { reset() {} } });
  let rendered = 0;
  const view = { collapse: () => { f.popup.current = false; } };
  const ctrl = new InboxGestureController(ui.adapter, { busy: false, state: 'idle' }, () => {}, null, f.inbox,
    () => f.popup.current, () => false, () => assert.fail('used manual dismissal'),
    sid => dismissEmptyInbox(view, camera, ui.adapter, sid, ui.page, () => { rendered++; }));
  const camera = new CameraPreview(ctrl);
  camera.enabled = ctrl.actions = true;
  deliver(f, b); await flushPopup();
  await ctrl.dispatch({ type: 'thumb' });
  assert.equal(f.popup.current, true); assert.equal(b.writes.length, 0);
  await ctrl.dispatch({ type: 'number', number: 2 });
  await ctrl.dispatch({ type: 'fist' });
  assert.equal(b.writes.length, 1);
  await ctrl.dispatch({ type: 'thumb' });
  assert.equal(f.popup.current, true, 'cannot close while the native request still waits');
  f.statuses.set(new Map());
  const oldContext = ctrl.contextKey();
  await ctrl.dispatch({ type: 'thumb' });
  assert.equal(f.popup.current, false); assert.equal(rendered, 1);
  assert.equal(ui.page.activeElement, ui.editor);
  assert.deepEqual(ui.draft, { text: 'draft A', anchor: 2, focus: 5 });
  await ctrl.dispatch({ type: 'thumb' }, oldContext);
  assert.deepEqual(ui.calls, { focus: 1, send: 0, continued: 0 });
  assert.equal(camera.acceptAfterVisibility({ pose: 'thumb' }, 0), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'thumb' }, 800), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'none' }, 1000), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'none' }, 1250), false);
  assert.equal(camera.acceptAfterVisibility({ pose: 'thumb' }, 1400), true);
  await ctrl.dispatch({ type: 'thumb' });
  assert.equal(ui.calls.send, 1, 'a separate, fresh thumb in normal chat keeps its original meaning');
  deliver(f, b); await flushPopup();
  assert.equal(f.popup.current, false, 'a replay of B does not open again');
  const c = original('C'); deliver(f, c); await flushPopup();
  assert.deepEqual(f.popup.opened, [b.card, c.card]);
  assert.equal(f.inbox.selected.card, c.card); assert.equal(c.writes.length, 0);
  assert.equal(ui.page.activeElement, ui.editor, 'automatic popup does not take composer focus');
});

test('the hint is shown only in actionable empty state and busy rendering is not labeled empty', (t) => {
  const { renderQuestionInbox } = load('// src/question-inbox-view.js — render the exact request in a compact, non-modal inbox.\n', 'const inboxCss = `', ['renderQuestionInbox'],
    { h: (tag, props, ...children) => ({ tag, props, children }) });
  const f = fixture(t, []), base = { inbox: f.inbox, t: key => key, local: true, busy: false, connected: true, actions: true };
  const render = (props = {}) => JSON.stringify(renderQuestionInbox({ ...base, ...props }));
  assert.match(render(), /inboxThumbHint/); assert.doesNotMatch(render({ actions: false }), /inboxThumbHint/);
  assert.doesNotMatch(render({ busy: true }), /inboxThumbHint/);
  assert.doesNotMatch(render({ connected: false }), /inboxThumbHint/);
  const b = original('B', [choice()], { snap: { ...live, channel: 'none' } }); deliver(f, b);
  assert.match(render(), /inboxWaiting/); assert.doesNotMatch(render(), /inboxThumbHint|inboxEmpty/);
  f.inbox.flight = true;
  assert.match(render(), /inboxSubmitting/); assert.doesNotMatch(render(), /inboxThumbHint|inboxEmpty/);
});
