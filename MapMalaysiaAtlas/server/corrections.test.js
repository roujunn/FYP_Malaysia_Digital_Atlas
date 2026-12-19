import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createCorrectionStore, registerCorrectionRoutes } from './corrections.js';

const entities = [{ entity_id: 'city-1', name: 'Johor Bahru' }, { entity_id: 'city-2', name: 'Kuala Lumpur' }];
const session = { id: 'session-1', messages: [{ role: 'user', text: 'Where is JayBee?' }, { id: 'answer-1', role: 'ai', text: 'Unknown place', result: { mapMarkers: [] } }] };
const feedback = { sessionId: session.id, messageId: 'answer-1', category: 'entity', problem: 'Alias was not understood', suggestedCorrection: 'Johor Bahru', evidence: 'Verified against city-1 in the test dataset' };
const approval = { status: 'approved', reason: 'Verified canonical record city-1', alias: 'JayBee', entityId: 'city-1', scope: 'question' };
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-correction-'));
  const filename = path.join(directory, 'corrections.json');
  return { filename, store: createCorrectionStore(filename), cleanup() {
    for (const file of [filename, `${filename}.tmp`]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  } };
}

test('approved corrections persist, respect scope, recheck entity identity and can be disabled', () => {
  const { store, filename, cleanup } = fixture();
  try {
    const report = store.submit(feedback, session);
    assert.equal(store.apply(session.messages[0].text, entities).question, session.messages[0].text);
    assert.throws(() => store.review(report.id, { ...approval, entityId: 'invented' }, entities), /existing dataset entity/);
    store.review(report.id, approval, entities);
    assert.equal(store.apply('Where is JayBee?', entities).question, 'Where is Johor Bahru?');
    assert.equal(store.apply('Hotels in JayBee', entities).question, 'Hotels in JayBee');
    assert.equal(store.apply('Where is JayBee?', []).applied.length, 0);
    assert.equal(createCorrectionStore(filename).apply('Where is JayBee?', entities).applied[0].id, report.id);
    store.review(report.id, { ...approval, scope: 'global' }, entities);
    assert.equal(store.apply('Hotels in JayBee', entities).question, 'Hotels in Johor Bahru');
    assert.equal(store.apply('JayBeeville', entities).question, 'JayBeeville');
    assert.equal(store.apply('JayBee', entities).question, 'Where is Johor Bahru?');
    store.review(report.id, { status: 'disabled', reason: 'Withdrawn for review' }, entities);
    assert.equal(store.apply('Where is JayBee?', entities).applied.length, 0);
    assert.equal(store.list()[0].history.length, 3);
  } finally { cleanup(); }
});

test('rejects duplicates, forged answers, non-entity approval and conflicting rules', () => {
  const { store, cleanup } = fixture();
  try {
    const first = store.submit({ ...feedback, answer: 'Forged text' }, session);
    assert.equal(store.list()[0].answer, 'Unknown place');
    assert.throws(() => store.submit(feedback, session), /pending report/);
    assert.throws(() => store.submit({ ...feedback, messageId: 'fake' }, session), /not found/);
    // Another user reports the same error on the same question: grouped, not duplicated.
    const other = structuredClone(session); other.id = 'session-2';
    const grouped = store.submit(feedback, other);
    assert.deepEqual([grouped.id, grouped.grouped, grouped.reportCount], [first.id, true, 2]);
    assert.equal(store.list().length, 1);
    assert.throws(() => store.submit(feedback, other), /pending report/);
    store.review(first.id, { ...approval, scope: 'global' }, entities);
    const second = store.submit(feedback, session);
    assert.throws(() => store.review(second.id, approval, entities), /overlaps/);
    store.review(second.id, { status: 'rejected', reason: 'Duplicate alias' }, entities);
    const spatial = store.submit({ ...feedback, category: 'spatial' }, session);
    assert.throws(() => store.review(spatial.id, approval, entities), /Only place and feature-type/);
  } finally { cleanup(); }
});

test('non-alias reports track work, resolution and reopening without changing answers', () => {
  const { store, filename, cleanup } = fixture();
  try {
    const report = store.submit({ ...feedback, category: 'other' }, session);
    assert.throws(() => store.review(report.id, { status: 'resolved', reason: 'Too early' }, entities), /Start work/);
    assert.throws(() => store.review(report.id, { status: 'in_progress', reason: ' ' }, entities), /Review reason/);
    store.review(report.id, { status: 'in_progress', reason: 'Investigate location intent' }, entities);
    assert.throws(() => store.submit(feedback, session), /in progress/);
    store.review(report.id, { status: 'resolved', reason: 'Fixed parser and verified regression case' }, entities);
    const restored = createCorrectionStore(filename);
    assert.equal(restored.list()[0].status, 'resolved');
    assert.equal(restored.list()[0].history.length, 2);
    assert.deepEqual(restored.apply('Where is JayBee?', entities).applied, []);
    restored.review(report.id, { status: 'in_progress', reason: 'Regression found; reopening' }, entities);
    assert.equal(restored.list()[0].status, 'in_progress');
  } finally { cleanup(); }
});

test('review routes require server-side authorization and accept a complete feedback workflow', async () => {
  const { store, cleanup } = fixture();
  const app = express(); app.use(express.json());
  const token = 'test-only-admin-token-with-at-least-32-characters';
  registerCorrectionRoutes(app, { store, sessions: { get: id => id === session.id ? session : undefined }, entities: () => entities, token });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  try {
    assert.equal((await fetch(`${base}/api/admin/feedback`)).status, 401);
    assert.equal((await fetch(`${base}/api/admin/entities?q=Johor`)).status, 401);
    assert.equal((await fetch(`${base}/api/admin/feedback/id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    const submitted = await fetch(`${base}/api/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(feedback) });
    assert.equal(submitted.status, 201);
    const { report } = await submitted.json();
    const reviewed = await fetch(`${base}/api/admin/feedback/${report.id}`, { method: 'PATCH', headers, body: JSON.stringify(approval) });
    assert.equal(reviewed.status, 200);
    assert.equal((await (await fetch(`${base}/api/admin/feedback`, { headers })).json()).reports[0].status, 'approved');
    assert.equal(store.apply('Where is JayBee?', entities).question, 'Where is Johor Bahru?');
  } finally { await new Promise(resolve => server.close(resolve)); cleanup(); }
});
