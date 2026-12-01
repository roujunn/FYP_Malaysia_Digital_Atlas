import { useState } from 'react';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { api } from '../api';

// Correction loop, step 1: the user rates an answer. Good is saved at once and
// clicking 👍 again withdraws it.
// Bad only opens the error report form: nothing is saved until the form is
// submitted, and clicking 👎 again or Cancel withdraws it. Reports are reviewed
// before anything changes.
export default function AnswerFeedback({ sessionId, messageId }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [rating, setRating] = useState('');
  const [error, setError] = useState('');
  const [grouped, setGrouped] = useState(0);

  async function saveRating(value) {
    await api('/api/feedback/rating', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, messageId, rating: value }) });
    setRating(value);
  }

  async function toggleGood() {
    if (busy || sent) return;
    const liked = rating === 'good' && !open;
    setBusy(true); setError(''); setOpen(false);
    try {
      await api('/api/feedback/rating', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, messageId, rating: liked ? 'none' : 'good' }) });
      setRating(liked ? '' : 'good');
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  function toggleBad() {
    if (busy || sent) return;
    setError('');
    setOpen(value => !value);
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true); setError('');
    try {
      const { report } = await api('/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...values, sessionId, messageId }) });
      await saveRating('bad');
      setGrouped(report?.grouped ? report.reportCount : 0);
      setSent(true); setOpen(false);
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  const showBad = sent || open;
  return <div className="answer-feedback">
    <div className="answer-rating" role="group" aria-label="Rate this answer">
      <button type="button" className={rating === 'good' && !showBad ? 'active' : ''} aria-pressed={rating === 'good' && !showBad} disabled={busy || sent} onClick={toggleGood} title={rating === 'good' && !showBad ? 'Remove like' : 'Good answer'}><ThumbsUp size={13} /></button>
      <button type="button" className={showBad ? 'active bad' : ''} aria-pressed={showBad} disabled={busy || sent} onClick={toggleBad} title={open ? 'Cancel' : 'Bad answer: report what is wrong'}><ThumbsDown size={13} /></button>
      {rating === 'good' && !showBad && <small role="status">Thanks for the feedback.</small>}
      {sent && <small role="status">{grouped ? `This error was already reported. Your report was added to it (${grouped} reports).` : 'Report submitted for review.'} Answers have not been changed.</small>}
    </div>
    {open && <form onSubmit={submit} className="correction-form">
      <label>Error type<select name="category">
        <option value="entity">Wrong place / abbreviation</option>
        <option value="category">Misunderstood a feature type (e.g. "surau" should mean mosque)</option>
        <option value="attribute">Wrong fact or attribute</option>
        <option value="spatial">Distance / spatial calculation</option>
        <option value="other">Other</option>
      </select></label>
      <label>What is wrong?<textarea name="problem" required maxLength={2000} rows={2} /></label>
      <label>Suggested correction<textarea name="suggestedCorrection" required maxLength={2000} rows={2} /></label>
      <label>Evidence or source<textarea name="evidence" required maxLength={2000} rows={2} placeholder="Dataset record, source link, or explanation" /></label>
      <small>The original question and saved answer will be attached automatically.</small>
      {error && <p role="alert">{error}</p>}
      <div><button disabled={busy}>{busy ? 'Submitting...' : 'Submit report'}</button> <button type="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button></div>
    </form>}
    {!open && error && <p role="alert">{error}</p>}
  </div>;
}
