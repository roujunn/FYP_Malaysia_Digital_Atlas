import { useEffect, useRef, useState } from "react";
import AnswerFeedback from "./AnswerFeedback";
import { popularQueries } from "../data/mockAtlasData";
import {
  Bot,
  User,
  Send,
  Sparkles,
  MessageSquarePlus,
} from "lucide-react";

function ChatPanel({
  messages,
  sessionId,
  query,
  setQuery,
  onSearch,
  onCreateSession,
  result,
  sessions = [],
  busy = false,
  onSessionAction,
}) {
  const messagesEndRef = useRef(null);
  const messagesContainerRef = useRef(null);
  const [editingId, setEditingId] = useState(null);
  const [title, setTitle] = useState("");
  const [deleteId, setDeleteId] = useState(null);
  const [showPromptChips, setShowPromptChips] = useState(true);
  // A new chat shows the starter questions; after an answer in this chat,
  // follow-up questions built from that answer replace them.
  const hasAsked = messages.some((message) => message.role === "user");
  const followUps = hasAsked ? result?.followUps || [] : [];
  const chipsName = followUps.length ? "follow-up questions" : "suggested questions";

  useEffect(() => {
    const box = messagesContainerRef.current;
    if (!box) return;

    box.scrollTo({
      top: box.scrollHeight,
      behavior: "smooth",
    });
  }, [messages]);

  function submit(event) {
    event?.preventDefault();
    onSearch(query);
  }

  return (
    <section className="chat-panel">
      <div className="chat-header">
        <div>
          <span className="section-kicker">
            <Sparkles size={14} /> AI Atlas Chat
          </span>
          <h2>Ask about Malaysia</h2>
        </div>

        <div className="voice-actions">
          <button type="button" disabled={busy} onClick={onCreateSession}>
            <MessageSquarePlus size={12} />
            New Chat
          </button>
        </div>
      </div>

      <details className="session-history">
        <summary>Chat history ({sessions.length})</summary>
        {!sessions.length && <p>Your conversations will appear here.</p>}
        {sessions.map(session => <div className="session-history-row" key={session.id}>
          {editingId === session.id ? <form onSubmit={async event => {
            event.preventDefault();
            if (!title.trim()) return;
            await onSessionAction("rename", session.id, title.trim()); setEditingId(null);
          }}>
            <input aria-label="Chat title" maxLength={80} value={title} onChange={event => setTitle(event.target.value)} autoFocus />
            <button disabled={busy || !title.trim()}>Save</button>
            <button type="button" onClick={() => setEditingId(null)}>Cancel</button>
          </form> : <>
            <button className={session.id === sessionId ? "active-session" : ""} disabled={busy} onClick={() => onSessionAction("open", session.id)} aria-current={session.id === sessionId ? "true" : undefined}>{session.title}</button>
            <button disabled={busy} onClick={() => { setEditingId(session.id); setTitle(session.title); }}>Rename</button>
            <button className="session-delete" disabled={busy} onClick={() => setDeleteId(session.id)}>Delete</button>
          </>}
          {deleteId === session.id && <div role="alert">
            <p>Delete this conversation and its saved results?</p>
            <button className="session-delete" disabled={busy} onClick={async () => { await onSessionAction("delete", session.id); setDeleteId(null); }}>Delete permanently</button>
            <button onClick={() => setDeleteId(null)}>Cancel</button>
          </div>}
        </div>)}
      </details>
      <div className="chat-session-strip">
        <span>{sessions.find(session => session.id === sessionId)?.title || "New conversation"}</span>
        {result?.interpretation && (
          <b>
            {result.interpretation.intent} · {result.interpretation.mapType}
          </b>
        )}
      </div>

      <div className="chat-messages" ref={messagesContainerRef}>
        {messages.map((message, index) => (
          <div key={index} className={`message-row ${message.role}`}>
            <div className="message-avatar">
              {message.role === "ai" ? <Bot size={16} /> : <User size={16} />}
            </div>

            <div className="message-bubble">{message.text}
              {message.role === "ai" && message.result?.detailedAnswer && message.result.detailedAnswer !== message.text && (
                <details className="answer-details">
                  <summary>Show full details</summary>
                  {message.result.detailedAnswer}
                </details>
              )}
              {message.role === "ai" && typeof message.id === "string" && <AnswerFeedback key={`${sessionId}-${message.id}`} sessionId={sessionId} messageId={message.id} />}
              {!!message.result?.appliedCorrections?.length && <small className="correction-note">Approved correction applied: {message.result.appliedCorrections.map(item => item.type === "category" ? `"${item.keyword}" = ${item.kindKey.replace(/_/g, " ")}` : `${item.alias} = ${item.canonicalName}`).join(", ")}</small>}
            </div>
          </div>
        ))}
        <div ref={messagesEndRef} />
      </div>

      <div className="chat-tools-row">
        <button
          type="button"
          className="mini-toggle"
          onClick={() => setShowPromptChips(!showPromptChips)}
        >
          {showPromptChips ? `Hide ${chipsName}` : `Show ${chipsName}`}
        </button>
      </div>

      {showPromptChips && (
        <div className={`prompt-chips${followUps.length ? "" : " starter-chips"}`}>
          <span className="prompt-chips-label">{followUps.length ? "Follow-up questions" : "Suggested questions"}</span>
          {followUps.length
            ? followUps.map((item) => (
              <button key={item} type="button" disabled={busy} onClick={() => onSearch(item)}>
                {item}
              </button>
            ))
            : popularQueries.map(({ map, question }) => (
              <button key={question} type="button" disabled={busy} data-map={map} onClick={() => onSearch(question)}>
                <small className="prompt-chip-user">{map}</small>
                <span>{question}</span>
              </button>
            ))}
        </div>
      )}

      <div className="chat-input">
        <input
          aria-label="Geographical question"
          disabled={busy}
          maxLength={4000}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && submit(event)}
          placeholder="Try: hotels near KLCC, or how can I travel to Langkawi?"
        />
        <button type="button" disabled={busy || !query.trim()} aria-label="Send question" onClick={submit}>
          <Send size={17} />
        </button>
      </div>
    </section>
  );
}

export default ChatPanel;
