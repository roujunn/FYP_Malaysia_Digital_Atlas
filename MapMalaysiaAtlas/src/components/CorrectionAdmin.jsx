import { useState } from 'react';
import { api } from '../api';
const statusLabel = status => status === 'in_progress' ? 'In progress' : status.charAt(0).toUpperCase() + status.slice(1);
const CATEGORY_LABELS = { entity: 'Wrong place', category: 'Feature type', attribute: 'Fact / attribute', spatial: 'Spatial calculation', other: 'Other' };
const isRuleCategory = category => ['entity', 'category'].includes(category);

// Correction loop, step 5: which error types recur and which are not covered yet.
function CorrectionStats({ stats }) {
  if (!stats) return null;
  const rows = Object.entries(stats.byCategory);
  const gaps = rows.filter(([, row]) => row.gap).map(([category]) => CATEGORY_LABELS[category]);
  return <div className="correction-stats">
    <h3>Feedback overview</h3>
    <p>Ratings: {stats.ratings.good} good, {stats.ratings.bad} bad · Active rules: {stats.activeRules.alias} place, {stats.activeRules.category} feature type</p>
    <table>
      <thead><tr><th>Error type</th><th>Total</th><th>Pending</th><th>Verified</th><th>Active rules</th><th>Resolved</th><th>Rejected</th></tr></thead>
      <tbody>{rows.map(([category, row]) => <tr key={category} className={row.gap ? 'gap' : ''}>
        <td>{CATEGORY_LABELS[category]}</td><td>{row.total}</td><td>{row.pending}</td><td>{row.verified}</td><td>{row.approved}</td><td>{row.resolved}</td><td>{row.rejected}</td>
      </tr>)}</tbody>
    </table>
    <small>{gaps.length ? `Needs attention: ${gaps.join(', ')} errors were verified at least twice but have no active rule or fix yet.` : 'No recurring error type without a rule or fix.'}</small>
  </div>;
}

function ReviewCard({ report, request, onUpdated, kinds }) {
  const [reason, setReason] = useState('');
  const [alias, setAlias] = useState(report.rule?.alias || '');
  const [scope, setScope] = useState(report.rule?.scope || 'question');
  const [query, setQuery] = useState('');
  const [entities, setEntities] = useState([]);
  const [entityId, setEntityId] = useState('');
  const [keyword, setKeyword] = useState(report.rule?.keyword || '');
  const [kindKey, setKindKey] = useState(report.rule?.kindKey || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function search(event) {
    event.preventDefault(); setBusy(true); setError(''); setEntityId('');
    try { setEntities((await request(`/api/admin/entities?q=${encodeURIComponent(query)}`)).entities); }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  async function review(status) {
    setBusy(true); setError('');
    try {
      const data = await request(`/api/admin/feedback/${report.id}`, { method: 'PATCH', body: JSON.stringify({ status, reason, alias, scope, entityId, keyword, kindKey }) });
      onUpdated(data.report); setReason('');
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  return <article className="review-card">
    <h3>{CATEGORY_LABELS[report.category] || report.category} · {statusLabel(report.status)}</h3>
    <small>{new Date(report.createdAt).toLocaleString()}{report.duplicates?.length ? ` · reported ${report.duplicates.length + 1} times` : ''}</small>
    <dl><dt>Original question</dt><dd>{report.question}</dd><dt>Original answer</dt><dd>{report.answer}</dd>
      <dt>Reported problem</dt><dd>{report.problem}</dd><dt>Suggested correction</dt><dd>{report.suggestedCorrection}</dd><dt>Evidence</dt><dd>{report.evidence}</dd></dl>
    {report.duplicates?.length > 0 && <details><summary>Other reports of the same error ({report.duplicates.length})</summary>
      {report.duplicates.map(item => <dl key={`${item.sessionId}-${item.messageId}`}><dt>{new Date(item.createdAt).toLocaleString()}</dt><dd>{item.problem}</dd><dt>Suggested correction</dt><dd>{item.suggestedCorrection}</dd><dt>Evidence</dt><dd>{item.evidence}</dd></dl>)}
    </details>}
    <details><summary>Saved query results</summary><pre>{JSON.stringify(report.result, null, 2)}</pre></details>
    {report.rule && (report.rule.type === 'category'
      ? <p>Rule: "{report.rule.keyword}" means {report.rule.kindLabel}</p>
      : <p>Rule: {report.rule.alias} → {report.rule.canonicalName} ({report.rule.scope})</p>)}
    {report.reviewReason && <p>Last review: {report.reviewReason}</p>}
    <div className="correction-form">
      {report.category === 'entity' && report.status !== 'approved' && <>
        <label>Alias appearing in the original question<input value={alias} onChange={event => setAlias(event.target.value)} maxLength={60} /></label>
        <label>Apply to<select value={scope} onChange={event => setScope(event.target.value)}><option value="question">Only this exact question</option><option value="global">All questions containing this alias</option></select></label>
        <form onSubmit={search}>
          <label>Find the correct dataset place<input value={query} onChange={event => { setQuery(event.target.value); setEntities([]); setEntityId(''); }} minLength={2} required /></label>
          <button disabled={busy || query.trim().length < 2}>Search places</button>
        </form>
        <label>Canonical entity<select value={entityId} onChange={event => setEntityId(event.target.value)}><option value="">Select a matching dataset record</option>{entities.map((entity, index) => <option key={`${entity.entity_id}-${index}`} value={entity.entity_id}>{entity.name} — {entity.entity_type} / {entity.state || entity.district || entity.entity_id}</option>)}</select></label>
        <small>Only the first 30 matches are shown. Refine the search if needed. Verify the source before approving.</small>
      </>}
      {report.category === 'category' && report.status !== 'approved' && <>
        <label>Word or phrase from the question<input value={keyword} onChange={event => setKeyword(event.target.value)} maxLength={40} /></label>
        <label>It should mean<select value={kindKey} onChange={event => setKindKey(event.target.value)}><option value="">Select a feature category</option>{kinds.map(kind => <option key={kind.key} value={kind.key}>{kind.label}</option>)}</select></label>
        <small>Approved rules are added to both the LLM and the rule-based interpreter for all later questions.</small>
      </>}
      {!isRuleCategory(report.category) && <p>This report requires a data or code fix. It cannot override answers automatically.</p>}
      <label>{isRuleCategory(report.category) ? 'Why is this decision correct? Include the verified source.' : 'Review notes: describe planned work, or the completed fix and verification.'}<textarea value={reason} onChange={event => setReason(event.target.value)} required maxLength={2000} rows={3} /></label>
      {!isRuleCategory(report.category) && <small>Mark resolved only after fixing and verifying the issue. Changing status does not change AI answers.</small>}
      {error && <p role="alert">{error}</p>}
      <div className="review-actions">
        {!isRuleCategory(report.category) && ['pending', 'rejected', 'resolved'].includes(report.status) && <button disabled={busy || !reason.trim()} onClick={() => review('in_progress')}>{report.status === 'pending' ? 'Mark in progress' : 'Reopen report'}</button>}
        {!isRuleCategory(report.category) && report.status === 'in_progress' && <button disabled={busy || !reason.trim()} onClick={() => review('resolved')}>Mark resolved</button>}
        {report.category === 'entity' && report.status !== 'approved' && <button disabled={busy || !reason.trim() || !alias.trim() || !entityId} onClick={() => review('approved')}>Approve correction</button>}
        {report.category === 'category' && report.status !== 'approved' && <button disabled={busy || !reason.trim() || !keyword.trim() || !kindKey} onClick={() => review('approved')}>Approve rule</button>}
        {report.status === 'approved' ? <button disabled={busy || !reason.trim()} onClick={() => review('disabled')}>Disable correction</button> : <button disabled={busy || !reason.trim()} onClick={() => review('rejected')}>Reject report</button>}
      </div>
    </div>
    <details><summary>Review history ({report.history.length})</summary>{report.history.map((event, index) => <p key={index}>{event.at} · {statusLabel(event.status)}: {event.reason}</p>)}</details>
  </article>;
}

export default function CorrectionAdmin({ onClose }) {
  const [token, setToken] = useState('');
  const [authenticated, setAuthenticated] = useState(false);
  const [reports, setReports] = useState([]);
  const [stats, setStats] = useState(null);
  const [kinds, setKinds] = useState([]);
  const [filter, setFilter] = useState('pending');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = (url, options = {}) => api(url, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
  async function load(event) {
    event?.preventDefault(); setBusy(true); setError('');
    try {
      const [feedback, overview, kindList] = await Promise.all([request('/api/admin/feedback'), request('/api/admin/feedback/stats'), request('/api/admin/kinds')]);
      setReports(feedback.reports); setStats(overview.stats); setKinds(kindList.kinds); setAuthenticated(true);
    }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  return <section className="correction-admin">
    <h2>Feedback review</h2>
    <p>Review reported mistakes. Verified place and feature-type corrections become rules that later questions use; other error types need a data or code fix.</p>
    <button type="button" onClick={onClose}>Back to atlas</button>
    {!authenticated ? <form className="correction-form" onSubmit={load}>
      <label>Admin access token<input type="password" value={token} onChange={event => setToken(event.target.value)} required autoComplete="off" /></label>
      <small>Use ADMIN_REVIEW_TOKEN configured in server/.env. The token is kept only in memory while this page is open.</small>
      <button disabled={busy}>{busy ? 'Checking...' : 'Unlock review'}</button>
    </form> : <>
      <div className="review-actions"><label>Status <select value={filter} onChange={event => setFilter(event.target.value)}>{['pending', 'in_progress', 'resolved', 'approved', 'rejected', 'disabled', 'all'].map(status => <option key={status} value={status}>{statusLabel(status)}</option>)}</select></label>
        <button disabled={busy} onClick={load}>Refresh</button><button onClick={() => { setToken(''); setReports([]); setAuthenticated(false); }}>Lock review</button></div>
      <CorrectionStats stats={stats} />
      {!reports.some(report => filter === 'all' || report.status === filter) && <p>No reports in this view.</p>}
      {reports.filter(report => filter === 'all' || report.status === filter).map(report => <ReviewCard key={report.id} report={report} request={request} kinds={kinds} onUpdated={updated => { setReports(previous => previous.map(item => item.id === updated.id ? updated : item)); request('/api/admin/feedback/stats').then(data => setStats(data.stats)).catch(() => {}); }} />)}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
