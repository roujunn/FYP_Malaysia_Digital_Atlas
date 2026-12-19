import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const normalize = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
function required(value, label, max = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label} is required (maximum ${max} characters).`);
  return value.trim();
}

const CATEGORIES = ['entity', 'category', 'attribute', 'spatial', 'other'];
const isAliasRule = item => item.status === 'approved' && item.rule?.alias && item.rule.type !== 'category';
const isCategoryRule = item => item.status === 'approved' && item.rule?.type === 'category';

// options.kinds: { key: label } of feature categories a "category" rule may point to.
export function createCorrectionStore(filename, options = {}) {
  const kinds = options.kinds || {};
  let records = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : [];
  if (!Array.isArray(records)) throw new Error('Invalid correction store');
  function save(next) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(`${filename}.tmp`, JSON.stringify(next, null, 2));
    fs.renameSync(`${filename}.tmp`, filename);
    records = next;
  }
  return {
    list: () => structuredClone(records),
    submit(input, session) {
      const index = session?.messages.findIndex(message => message.id === input.messageId && message.role === 'ai');
      if (index === undefined || index < 0) fail('Saved answer not found. Reopen the conversation and try again.', 404);
      const message = session.messages[index];
      const question = session.messages.slice(0, index).reverse().find(item => item.role === 'user')?.text;
      if (!question) fail('Original question not found.', 404);
      if (!CATEGORIES.includes(input.category)) fail('Choose an error category.');
      const open = records.filter(item => ['pending', 'in_progress'].includes(item.status));
      const sameAnswer = entry => entry.sessionId === session.id && entry.messageId === message.id;
      if (open.some(item => sameAnswer(item) || (item.duplicates || []).some(sameAnswer))) fail('This answer already has a pending report or one in progress.', 409);
      const details = {
        sessionId: session.id, messageId: message.id,
        problem: required(input.problem, 'What went wrong'),
        suggestedCorrection: required(input.suggestedCorrection, 'Suggested correction'),
        evidence: required(input.evidence, 'Evidence'),
        createdAt: new Date().toISOString(),
      };
      // The same error (same question and error type) is already waiting for
      // review: add this report to it instead of creating a second one.
      const group = open.find(item => item.category === input.category && normalize(item.question) === normalize(question));
      if (group) {
        const updated = { ...group, duplicates: [...(group.duplicates || []), details] };
        save(records.map(record => record.id === group.id ? updated : record));
        return { id: group.id, status: group.status, grouped: true, reportCount: updated.duplicates.length + 1 };
      }
      const report = {
        id: randomUUID(), ...details,
        question, answer: message.text, result: message.result || null,
        category: input.category, duplicates: [],
        status: 'pending', history: [],
      };
      save([report, ...records]);
      return { id: report.id, status: report.status, grouped: false, reportCount: 1 };
    },
    review(id, input, entities) {
      const item = records.find(record => record.id === id);
      if (!item) fail('Report not found.', 404);
      const reason = required(input.reason, 'Review reason');
      if (!['approved', 'rejected', 'disabled', 'in_progress', 'resolved'].includes(input.status)) fail('Invalid review status.');
      if (['in_progress', 'resolved'].includes(input.status)) {
        if (['entity', 'category'].includes(item.category)) fail('Place and feature-type reports use the approval/disable workflow.');
        const allowed = input.status === 'resolved' ? ['in_progress'] : ['pending', 'rejected', 'resolved'];
        if (!allowed.includes(item.status)) fail('Start work on the report before resolving it, or reopen a closed report.', 409);
      }
      if (input.status === 'disabled' && item.status !== 'approved') fail('Only approved corrections can be disabled.');
      let rule = null;
      if (input.status === 'approved' && item.category === 'category') {
        // Teach the interpreter a word for an existing feature category.
        const keyword = required(input.keyword, 'Keyword', 40);
        if (!/^[\p{L}\p{N}][\p{L}\p{N} '-]{1,39}$/u.test(keyword)) fail('Use a word or short phrase of 2–40 characters.');
        if (!kinds[input.kindKey]) fail('Select the correct feature category.');
        if (!replaceAlias(item.question, keyword, keyword).matched) fail('The keyword must occur in the reported question.');
        if (records.some(other => other.id !== id && isCategoryRule(other) && normalize(other.rule.keyword) === normalize(keyword))) fail('An approved rule already covers this keyword. Disable it first.', 409);
        rule = { type: 'category', keyword, kindKey: input.kindKey, kindLabel: kinds[input.kindKey] };
      } else if (input.status === 'approved') {
        if (item.category !== 'entity') fail('Only place and feature-type corrections can be activated. Other reports require a data or code fix.');
        const alias = required(input.alias, 'Alias', 60);
        if (!/^[\p{L}\p{N}][\p{L}\p{N} .'-]{1,59}$/u.test(alias)) fail('Use a place name or abbreviation of 2–60 characters.');
        const entity = entities.find(entry => entry.entity_id === input.entityId);
        if (!entity || !entity.name) fail('Select an existing dataset entity.');
        if (!['question', 'global'].includes(input.scope)) fail('Choose a correction scope.');
        if (normalize(alias) === normalize(entity.name)) fail('Alias and canonical name must differ.');
        if (records.some(other => other.id !== id && isAliasRule(other) && normalize(other.rule.alias) === normalize(alias) &&
          (input.scope === 'global' || other.rule.scope === 'global' || normalize(other.question) === normalize(item.question)))) fail('An approved rule already overlaps this alias and scope. Disable it first.', 409);
        rule = { type: 'alias', alias, entityId: entity.entity_id, canonicalName: entity.name, scope: input.scope };
        if (!replaceAlias(item.question, alias, entity.name).matched) fail('The alias must occur in the reported question.');
      }
      const updated = { ...item, status: input.status, rule: rule || item.rule || null, reviewReason: reason,
        reviewedAt: new Date().toISOString(), history: [...item.history, { status: input.status, reason, rule, at: new Date().toISOString() }] };
      save(records.map(record => record.id === id ? updated : record));
      return structuredClone(updated);
    },
    apply(question, entities) {
      // Apply at most one unambiguous rule. Never chain replacements or treat
      // report text as instructions. Recheck entity identity after data changes.
      const matches = records.filter(item => isAliasRule(item) &&
        (item.rule.scope === 'global' || normalize(item.question) === normalize(question)) &&
        entities.some(entity => entity.entity_id === item.rule.entityId && entity.name === item.rule.canonicalName))
        .map(item => ({ item, replacement: replaceAlias(question, item.rule.alias, item.rule.canonicalName) }))
        .filter(entry => entry.replacement.matched);
      if (matches.length > 1) return { question, clarification: 'More than one approved place correction matches. Please use the full place name and state.' };
      if (!matches.length) return { question, applied: [] };
      const { item, replacement } = matches[0];
      const corrected = normalize(question) === normalize(item.rule.alias) ? `Where is ${item.rule.canonicalName}?` : replacement.text;
      return { question: corrected, applied: [{ id: item.id, alias: item.rule.alias, entityId: item.rule.entityId, canonicalName: item.rule.canonicalName }] };
    },
    // Approved feature-type rules, passed to both interpreters (rules + LLM).
    learnedKeywords: () => records.filter(isCategoryRule).map(item => ({ id: item.id, keyword: item.rule.keyword, kindKey: item.rule.kindKey })),
    // Step 5 of the correction loop: which error types recur, and which are
    // not yet covered ("gap" = at least two verified reports, no rule or fix).
    stats(ratings = []) {
      const byCategory = {};
      for (const category of CATEGORIES) {
        const items = records.filter(item => item.category === category);
        const count = status => items.filter(item => item.status === status).length;
        const verified = items.filter(item => ['approved', 'in_progress', 'resolved', 'disabled'].includes(item.status)).length;
        byCategory[category] = {
          total: items.length, pending: count('pending'), inProgress: count('in_progress'), resolved: count('resolved'),
          approved: count('approved'), rejected: count('rejected'), disabled: count('disabled'), verified,
          gap: verified >= 2 && count('approved') === 0 && count('resolved') === 0,
        };
      }
      return {
        ratings: { good: ratings.filter(item => item.rating === 'good').length, bad: ratings.filter(item => item.rating === 'bad').length },
        byCategory,
        activeRules: { alias: records.filter(isAliasRule).length, category: records.filter(isCategoryRule).length },
      };
    },
  };
}

function replaceAlias(question, alias, canonicalName) {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
  const matched = pattern.test(question);
  pattern.lastIndex = 0;
  return { matched, text: question.replace(pattern, () => canonicalName) };
}

// Thumbs up / down ratings on answers (one per answer; the latest rating wins).
// rating "none" withdraws a thumbs-up. A thumbs-down is only saved with an
// error report, so it cannot be withdrawn.
export function createRatingStore(filename) {
  let ratings = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : [];
  if (!Array.isArray(ratings)) throw new Error('Invalid rating store');
  return {
    list: () => structuredClone(ratings),
    rate(input, session) {
      if (!['good', 'bad', 'none'].includes(input.rating)) fail('Rating must be good, bad or none.');
      const message = session?.messages.find(item => item.id === input.messageId && item.role === 'ai');
      if (!message) fail('Saved answer not found. Reopen the conversation and try again.', 404);
      const entry = { sessionId: session.id, messageId: message.id, rating: input.rating, intent: message.result?.interpretation?.intent || null, at: new Date().toISOString() };
      const same = item => item.sessionId === entry.sessionId && item.messageId === entry.messageId;
      if (input.rating === 'none' && ratings.find(same)?.rating === 'bad') fail('This answer has been reported, so its rating cannot be withdrawn.', 409);
      const rest = ratings.filter(item => !same(item));
      const next = input.rating === 'none' ? rest : [entry, ...rest];
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(`${filename}.tmp`, JSON.stringify(next, null, 2));
      fs.renameSync(`${filename}.tmp`, filename);
      ratings = next;
      return entry;
    },
  };
}

export function registerCorrectionRoutes(app, { store, sessions, entities, token, ratings, kinds = {} }) {
  const route = handler => (req, res) => {
    try { handler(req, res); } catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'Correction storage could not be updated.' }); }
  };
  const admin = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!token || token.length < 32) return res.status(503).json({ error: 'Admin review is disabled. Set ADMIN_REVIEW_TOKEN to a random value of at least 32 characters in server/.env, then restart the server.' });
    const supplied = Buffer.from((req.get('Authorization') || '').replace(/^Bearer /, ''));
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(401).json({ error: 'Invalid admin access token.' });
    next();
  };
  app.post('/api/feedback', route((req, res) => res.status(201).json({ report: store.submit(req.body, sessions.get(req.body.sessionId, req)) })));
  app.get('/api/admin/feedback', admin, route((req, res) => res.json({ reports: store.list() })));
  if (ratings) app.post('/api/feedback/rating', route((req, res) => res.status(201).json({ rating: ratings.rate(req.body, sessions.get(req.body.sessionId, req)) })));
  app.get('/api/admin/feedback/stats', admin, route((req, res) => res.json({ stats: store.stats(ratings ? ratings.list() : []) })));
  app.get('/api/admin/kinds', admin, route((req, res) => res.json({ kinds: Object.entries(kinds).map(([key, label]) => ({ key, label })) })));
  app.get('/api/admin/entities', admin, route((req, res) => {
    const term = normalize(req.query.q);
    if (term.length < 2) return res.json({ entities: [] });
    res.json({ entities: entities().filter(entity => normalize(entity.name).includes(term)).slice(0, 30)
      .map(({ entity_id, name, entity_type, state, district }) => ({ entity_id, name, entity_type, state, district })) });
  }));
  app.patch('/api/admin/feedback/:id', admin, route((req, res) => res.json({ report: store.review(req.params.id, req.body, entities()) })));
}
