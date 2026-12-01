import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createSessionStore } from './session-store.js';
import { prepareQuestion, completePlaceFollowUp } from './query-language.js';
import { api } from '../src/api.js';

test('API client handles empty proxy errors, invalid JSON and valid responses', async (t) => {
  const mockedFetch = t.mock.method(globalThis, 'fetch');
  mockedFetch.mock.mockImplementation(async () => new Response('', { status: 500 }));
  await assert.rejects(api('/api/chat'), /backend is running on port 5000/);
  mockedFetch.mock.mockImplementation(async () => new Response('<html>Error</html>', { status: 500 }));
  await assert.rejects(api('/api/chat'), /invalid response/);
  mockedFetch.mock.mockImplementation(async () => new Response('{"error":"Chat session not found"}', { status: 404 }));
  await assert.rejects(api('/api/chat'), /Chat session not found/);
  mockedFetch.mock.mockImplementation(async () => new Response('{"reply":{"answer":"Johor Bahru"}}'));
  assert.equal((await api('/api/chat')).reply.answer, 'Johor Bahru');
  mockedFetch.mock.mockImplementation(async () => new Response(null, { status: 204 }));
  assert.deepEqual(await api('/api/sessions/id', { method: 'DELETE' }), {});
  mockedFetch.mock.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(api('/api/chat'), /Cannot connect/);
});

test('session history, names and map results survive reopening; deletion persists', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-session-test-'));
  const filename = path.join(directory, 'sessions.json');
  try {
    const store = createSessionStore(filename);
    const owner = 'browser-a-000000000001';
    const session = store.create(owner);
    store.append(session.id, { role: 'user', text: 'Where is JB?' });
    store.append(session.id, { role: 'ai', text: 'Johor Bahru', result: { focus: 'Johor Bahru', mapMarkers: [{ latitude: 1.4927, longitude: 103.7414 }] } });
    assert.equal(store.list(owner)[0].title, 'Where is JB?');
    // Private history: another browser cannot list or open this chat.
    assert.equal(store.list('browser-b-000000000002').length, 0);
    assert.equal(store.owned(session.id, 'browser-b-000000000002'), undefined);
    assert.throws(() => store.create(''), /browser ID/);
    store.rename(session.id, 'My Johor trip');
    const reopened = createSessionStore(filename);
    assert.equal(reopened.get(session.id).messages[1].result.focus, 'Johor Bahru');
    assert.equal(reopened.list(owner)[0].title, 'My Johor trip');
    assert.equal(reopened.list(owner)[0].messageCount, 2);
    assert.equal(reopened.delete(session.id), true);
    assert.equal(createSessionStore(filename).list(owner).length, 0);
  } finally { if (fs.existsSync(filename)) fs.unlinkSync(filename); fs.rmdirSync(directory); }
});

test('unreadable history is preserved rather than silently replaced', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-corrupt-test-'));
  const filename = path.join(directory, 'sessions.json');
  try {
    fs.writeFileSync(filename, 'broken');
    assert.throws(() => createSessionStore(filename));
    assert.equal(fs.readFileSync(filename, 'utf8'), 'broken');
  } finally { fs.unlinkSync(filename); fs.rmdirSync(directory); }
});

test('short forms and punctuation normalize without changing unrelated words', () => {
  assert.equal(prepareQuestion('JB').normalized, 'Where is Johor Bahru?');
  assert.equal(prepareQuestion(' where is K.L.? ').normalized, 'where is Kuala Lumpur?');
  assert.equal(prepareQuestion('Hotels in pj').normalized, 'Hotels in Petaling Jaya');
  assert.equal(prepareQuestion('tell me where is jb?').normalized, 'where is Johor Bahru?');
  assert.equal(prepareQuestion('Could you tell me where JB is?').normalized, 'where is Johor Bahru?');
  assert.equal(prepareQuestion('Please show me where is KL?').normalized, 'where is Kuala Lumpur?');
  assert.equal(prepareQuestion('tell me about jb').normalized, 'tell me about Johor Bahru');
  assert.equal(prepareQuestion('show me hotels near jb').normalized, 'show me hotels near Johor Bahru');
  assert.equal(prepareQuestion('J.B hotels').normalized, 'Johor Bahru hotels');
  assert.equal(prepareQuestion('show k.lampur').normalized, 'show k.lampur');
  assert.equal(prepareQuestion('show klang').normalized, 'show klang');
  assert.equal(prepareQuestion('show hotels in KK').normalized, 'show hotels in Kota Kinabalu');
  assert.equal(prepareQuestion('where is K.K.?').normalized, 'where is Kota Kinabalu?');
  assert.equal(prepareQuestion('kb').normalized, 'Where is Kota Bharu?');
  assert.ok(prepareQuestion('show hotels in KV').clarification);
  assert.ok(prepareQuestion('hi').clarification);
  // Landmark names keep their short form (benchmark Q15).
  assert.equal(prepareQuestion('restaurants near KL Sentral').normalized, 'restaurants near KL Sentral');
  assert.equal(prepareQuestion('hotels near kl tower').normalized, 'hotels near kl tower');
});

test('a chat saved before private history is adopted only by the browser holding its ID', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-legacy-test-'));
  const filename = path.join(directory, 'sessions.json');
  try {
    const legacy = { id: 'legacy-session', title: 'Old chat', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messages: [] };
    fs.writeFileSync(filename, JSON.stringify([legacy]));
    const store = createSessionStore(filename);
    assert.equal(store.list('browser-a-000000000001').length, 0, 'not listed to anyone before adoption');
    assert.equal(store.owned('legacy-session', 'browser-a-000000000001').owner, 'browser-a-000000000001');
    assert.equal(store.owned('legacy-session', 'browser-b-000000000002'), undefined, 'a second browser cannot take it');
    assert.equal(createSessionStore(filename).list('browser-a-000000000001').length, 1, 'adoption persists');
  } finally { if (fs.existsSync(filename)) fs.unlinkSync(filename); fs.rmdirSync(directory); }
});

test('a place given after "Which place should I search around?" completes the earlier question', () => {
  const asked = (question) => [
    { role: 'user', text: question },
    { role: 'ai', text: 'Which place should I search around? For example: schools near Kuantan, or hotels within 1 km of KLCC.' },
  ];
  assert.equal(completePlaceFollowUp(asked('hospitals near me'), 'Mersing'), 'hospitals near Mersing');
  assert.equal(completePlaceFollowUp(asked('Show me schools around my location'), 'in Kuantan.'), 'Show me schools around Kuantan');
  assert.equal(completePlaceFollowUp(asked('restaurants nearby'), 'KLCC'), 'restaurants near KLCC');
  // A full new question, or no pending place question, is left alone.
  assert.equal(completePlaceFollowUp(asked('hospitals near me'), 'hotels within 1 km of KLCC'), null);
  assert.equal(completePlaceFollowUp([{ role: 'user', text: 'hi' }, { role: 'ai', text: 'Hello' }], 'Mersing'), null);
  assert.equal(completePlaceFollowUp(undefined, 'Mersing'), null);
});

test('places in neighbouring countries are not resolved as Malaysian places', async () => {
  const { resolvePlace } = await import('./afed.js');
  for (const name of ['Singapore', 'Brunei', 'Bandar Seri Begawan', 'Hat Yai']) assert.equal(await resolvePlace(name), null);
});

test('API creates, queries, reopens, renames and deletes persistent sessions', { timeout: 120000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-api-test-'));
  const filename = path.join(directory, 'sessions.json');
  let child;
  async function start() {
    child = spawn(process.execPath, ['index.js'], {
      cwd: path.dirname(fileURLToPath(import.meta.url)), windowsHide: true,
      env: { ...process.env, PORT: '0', SESSION_STORE_PATH: filename, CORRECTION_STORE_PATH: `${filename}.corrections`, ADMIN_REVIEW_TOKEN: 'integration-test-token-at-least-32-characters', OPENAI_API_KEY: 'test-only', USE_OPENAI_CHAT: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 45000);
      child.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/Server running on port (\d+)/);
        if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
      });
      child.stderr.on('data', chunk => { output += chunk; });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(output)); });
    });
  }
  async function stop() {
    if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  }
  try {
    const userFetch = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, 'X-Atlas-Client': 'browser-a-000000000001' } });
    let base = await start();
    const created = await userFetch(`${base}/api/sessions`, { method: 'POST' });
    assert.equal(created.status, 201);
    const { session } = await created.json();
    // Private history: a different browser cannot see, open, use or delete this chat.
    const otherBrowser = { 'X-Atlas-Client': 'browser-b-000000000002' };
    assert.equal((await (await fetch(`${base}/api/sessions`, { headers: otherBrowser })).json()).sessions.length, 0);
    assert.equal((await fetch(`${base}/api/sessions/${session.id}`, { headers: otherBrowser })).status, 404);
    assert.equal((await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers: otherBrowser })).status, 404);
    assert.equal((await fetch(`${base}/api/sessions/${session.id}`, { method: 'PATCH', headers: { ...otherBrowser, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Taken' }) })).status, 404);
    assert.equal((await fetch(`${base}/api/chat`, { method: 'POST', headers: { ...otherBrowser, 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, message: 'JB' }) })).status, 404);
    assert.equal((await fetch(`${base}/api/sessions`, { method: 'POST' })).status, 400, 'a browser ID is required');
    const chat = await userFetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, message: 'JB' }) });
    assert.equal(chat.status, 200);
    const answer = await chat.json();
    assert.ok(answer.reply.userFriendlyAnswer.includes('Johor Bahru'));
    assert.ok(answer.reply.mapMarkers.length);
    // Independently assert location-only output, not merely equivalent wording.
    for (const message of ['tell me where is jb?', 'Could you tell me where JB is?', 'Please show me where is Johor Bahru?']) {
      const response = await userFetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) });
      assert.equal(response.status, 200);
      const { reply } = await response.json();
      assert.equal(reply.focus, 'Johor Bahru');
      assert.equal(reply.spatialAnalysis.queryType, 'Location lookup');
      assert.equal(reply.mapMarkers.length, 1);
      assert.equal(reply.mapMarkers[0].label, 'Johor Bahru');
      assert.ok(!reply.userFriendlyAnswer.includes('Kulai'));
      assert.ok(reply.mapMarkers.every(marker => marker.label !== 'Kulai'));
    }
    const clarify = await userFetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, message: 'hotels in KV' }) });
    assert.ok((await clarify.json()).clarification);
    assert.ok(answer.messageId);
    const feedback = await userFetch(`${base}/api/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, messageId: answer.messageId, category: 'entity', problem: 'Regression fixture: confirm alias resolution', suggestedCorrection: 'Johor Bahru', evidence: 'Existing atlas entity' }) });
    assert.equal(feedback.status, 201);
    const report = (await feedback.json()).report;
    const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer integration-test-token-at-least-32-characters' };
    const candidates = (await (await userFetch(`${base}/api/admin/entities?q=Johor%20Bahru`, { headers: adminHeaders })).json()).entities;
    const target = candidates.find(entity => entity.name === 'Johor Bahru');
    assert.ok(target);
    const approved = await userFetch(`${base}/api/admin/feedback/${report.id}`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'approved', reason: 'Verified atlas entity for regression', alias: 'JB', entityId: target.entity_id, scope: 'question' }) });
    assert.equal(approved.status, 200);
    const corrected = await userFetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, message: 'JB' }) });
    assert.equal((await corrected.json()).reply.appliedCorrections[0].id, report.id);
    const invalid = await userFetch(`${base}/api/sessions/${session.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: ' ' }) });
    assert.equal(invalid.status, 400);
    await userFetch(`${base}/api/sessions/${session.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Saved trip' }) });
    await stop();
    base = await start();
    const restored = (await (await userFetch(`${base}/api/sessions/${session.id}`)).json()).session;
    assert.equal(restored.title, 'Saved trip');
    assert.equal(restored.messages.length, 6);
    assert.deepEqual(restored.messages[1].result, answer.reply);
    assert.equal((await userFetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await userFetch(`${base}/api/sessions/${session.id}`)).status, 404);
  } finally {
    await stop();
    if (fs.existsSync(filename)) fs.unlinkSync(filename);
    if (fs.existsSync(`${filename}.tmp`)) fs.unlinkSync(`${filename}.tmp`);
    if (fs.existsSync(`${filename}.corrections`)) fs.unlinkSync(`${filename}.corrections`);
    fs.rmdirSync(directory);
  }
});
