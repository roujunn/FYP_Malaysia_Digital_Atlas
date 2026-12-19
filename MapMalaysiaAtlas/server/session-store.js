import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Single-process, local-project persistence. Fail visibly rather than overwrite
// unreadable history. Each session belongs to one anonymous browser ID (owner),
// so a user can only list or open their own chats. Use a database and real
// accounts for deployment.
export function createSessionStore(filename) {
  const records = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : [];
  if (!Array.isArray(records)) throw new Error('Invalid session history file');
  const sessions = new Map(records.map(session => [session.id, session]));
  function commit(next) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(`${filename}.tmp`, JSON.stringify([...next.values()]), 'utf8');
    fs.renameSync(`${filename}.tmp`, filename);
    sessions.clear();
    for (const [id, session] of next) sessions.set(id, session);
  }
  // Older conversations predate stable answer IDs. Preserve their content and
  // persist IDs once so feedback can reference the same answer after restart.
  if (records.some(session => session.messages.some(message => typeof message.id !== 'string'))) {
    commit(new Map(records.map(session => [session.id, { ...session, messages: session.messages.map(message =>
      typeof message.id === 'string' ? message : { ...message, id: randomUUID() }) }])));
  }
  // Sessions saved before ownership existed have no owner. They can be adopted
  // only by a browser that already holds their random ID (its saved session).
  function owned(id, owner) {
    const session = owner ? sessions.get(id) : undefined;
    if (!session) return undefined;
    if (session.owner === undefined) {
      const adopted = { ...session, owner };
      commit(new Map(sessions).set(id, adopted));
      return adopted;
    }
    return session.owner === owner ? session : undefined;
  }
  return {
    get: id => sessions.get(id),
    owned,
    list: owner => [...sessions.values()].filter(session => owner && session.owner === owner).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(({ messages, ...session }) => ({ ...session, messageCount: messages.length })),
    create(owner) {
      if (!owner) throw new Error('A browser ID is required to create a chat session.');
      const now = new Date().toISOString();
      const session = { id: randomUUID(), owner, title: 'New chat', createdAt: now, updatedAt: now, messages: [] };
      commit(new Map(sessions).set(session.id, session));
      return session;
    },
    rename(id, title) {
      const current = sessions.get(id);
      if (!current) return null;
      const session = { ...current, title, updatedAt: new Date().toISOString() };
      commit(new Map(sessions).set(id, session));
      return session;
    },
    append(id, message) {
      const current = sessions.get(id);
      if (!current) return;
      const savedMessage = { ...message, id: randomUUID(), time: new Date().toISOString() };
      const session = { ...current, updatedAt: new Date().toISOString(), messages: [...current.messages, savedMessage] };
      if (current.messages.length === 0 && message.role === 'user' && current.title === 'New chat') session.title = message.text.slice(0, 80);
      commit(new Map(sessions).set(id, session));
      return savedMessage;
    },
    delete(id) {
      const next = new Map(sessions);
      const found = next.delete(id);
      if (found) commit(next);
      return found;
    },
  };
}
