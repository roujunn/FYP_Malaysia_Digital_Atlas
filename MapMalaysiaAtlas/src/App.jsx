import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Map, Moon, Sun } from "lucide-react";
import { api } from "./api";
import MapWorkspace from "./components/MapWorkspace";
import CorrectionAdmin from "./components/CorrectionAdmin";
import ChatPanel from "./components/ChatPanel";
import NotificationToast from "./components/NotificationToast";
import "./styles/App.css";

const initialMessages = [
  {
    role: "ai",
    text: "Hi! Ask me about Malaysia places, map types, spatial query, or graph relationships.",
  },
];

// FR7-05: the planner's map configuration selects the thematic layers.
function layerOverrideFor(result) {
  const keys = result?.mapConfiguration?.thematicLayers;
  return keys?.length ? { mapType: result.recommendedMapType || "administrative", keys } : null;
}

const defaultScenario = {
  focus: "Malaysia", recommendedMapType: "administrative", query: "",
  mapMarkers: [], graph: [], relatedPlaces: [], steps: [],
  userFriendlyAnswer: "", spatialAnalysis: null,
};

function App() {

  // The review page is only reachable at /admin (and still needs the admin
  // token), so normal users never see the "Review feedback" button.
  const onAdminPath = () => /^\/admin\/?$/.test(window.location.pathname);
  const [showAdmin, setShowAdmin] = useState(onAdminPath);
  // Leaving the review page also leaves /admin, so the main atlas never shows
  // the review button. Browser back/forward keeps the page in step with the URL.
  const closeAdmin = () => {
    if (onAdminPath()) window.history.pushState(null, "", "/");
    setActiveGuideStep(-1);
    setShowAdmin(false);
  };
  useEffect(() => {
    const syncWithUrl = () => setShowAdmin(onAdminPath());
    window.addEventListener("popstate", syncWithUrl);
    return () => window.removeEventListener("popstate", syncWithUrl);
  }, []);
  const [sessionId, setSessionId] = useState("");
  const [sessions, setSessions] = useState([]);
  const [busy, setBusy] = useState(true);
  const requestLock = useRef(false);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState(defaultScenario);
  const [selectedMapType, setSelectedMapType] = useState(defaultScenario.recommendedMapType);
  // User's thematic layer combination for a map type; survives map re-mounts.
  const [layerOverride, setLayerOverride] = useState(null);
  const [activeGuideStep, setActiveGuideStep] = useState(-1);
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem("atlasTheme") === "dark" ? "dark" : "light"; } catch { return "light"; }
  });
  const [messages, setMessages] = useState(initialMessages);
  const [mapRevision, setMapRevision] = useState(0);
  const notifiedRevision = useRef(0);
  const latestResult = useRef(null);
  useEffect(() => {
    try { localStorage.setItem("atlasTheme", theme); } catch { /* Theme still works without storage. */ }
  }, [theme]);

  const [notifications, setNotifications] = useState(() => [
    {
      id: Date.now(),
      message: "Ready to explore Malaysia.",
      time: new Date().toLocaleTimeString(),
    },
  ]);

  const [visibleToasts, setVisibleToasts] = useState([]);
  const [showNotificationPanel, setShowNotificationPanel] = useState(false);

  const toastTimers = useRef(new Set());
  useEffect(() => {
    const timers = toastTimers.current;
    return () => timers.forEach(clearTimeout);
  }, []);

  const addNotification = useCallback((message, kind = "info") => {
    const item = { id: crypto.randomUUID(), message, kind, time: new Date().toLocaleTimeString() };
    setNotifications(previous => [item, ...previous].slice(0, 50));
    setVisibleToasts(previous => [item, ...previous].slice(0, 4));
    const timer = setTimeout(() => {
      setVisibleToasts(previous => previous.filter(entry => entry.id !== item.id));
      toastTimers.current.delete(timer);
    }, 5000);
    toastTimers.current.add(timer);
  }, []);

  const onMapReady = useCallback((revision) => {
    if (!revision || revision <= notifiedRevision.current) return;
    notifiedRevision.current = revision;
    // NFR-01 evidence: camera settled on the new result (paired with "atlas-result-received").
    performance.mark("atlas-map-ready", { detail: revision });
    // FR12-02: tell the user when the dynamic map has finished building.
    const current = latestResult.current;
    const markerCount = current?.mapMarkers?.length || 0;
    const layerCount = current?.mapConfiguration?.thematicLayers?.length || 0;
    addNotification(
      current?.mapConfiguration
        ? `Dynamic map ready: ${markerCount} result marker(s) and ${layerCount} thematic layer(s) on the ${current.recommendedMapType} map.`
        : "Map view updated.",
      "success",
    );
  }, [addNotification]);

  function restoreSession(session) {
    setSessionId(session.id);
    setMessages(session.messages.length ? session.messages : initialMessages);
    const savedResult = [...session.messages].reverse().find(item => item.result)?.result || defaultScenario;
    setResult(savedResult);
    latestResult.current = savedResult;
    setSelectedMapType(savedResult.recommendedMapType || "administrative");
    setLayerOverride(layerOverrideFor(savedResult));
    setQuery("");
    setActiveGuideStep(-1);
    setMapRevision(previous => previous + 1);
    try { localStorage.setItem("atlasChatSessionId", session.id); } catch { /* Optional restore preference. */ }
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api("/api/sessions");
        if (cancelled) return;
        setSessions(data.sessions);
        let savedId;
        try { savedId = localStorage.getItem("atlasChatSessionId"); } catch { /* Optional preference. */ }
        // The saved chat is tried even when it is not listed yet: a chat saved
        // before private history existed is adopted by the browser that holds its ID.
        let loaded = null;
        if (savedId) {
          try { loaded = await api(`/api/sessions/${savedId}`); } catch { loaded = null; }
        }
        if (!loaded && data.sessions[0]) loaded = await api(`/api/sessions/${data.sessions[0].id}`);
        if (cancelled) return;
        if (loaded) {
          restoreSession(loaded.session);
          if (!data.sessions.some(item => item.id === loaded.session.id)) setSessions((await api("/api/sessions")).sessions);
        }
      } catch (error) {
        if (!cancelled) addNotification(`Chat history unavailable: ${error.message}`, "error");
      } finally { if (!cancelled) setBusy(false); }
    })();
    return () => { cancelled = true; };
    // Initial restore only; subsequent selection is explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function dismissNotification(id) {
    setNotifications((prev) => prev.filter((item) => item.id !== id));
    setVisibleToasts((prev) => prev.filter((item) => item.id !== id));
  }

  function clearNotifications() {
    setNotifications([]);
    setVisibleToasts([]);
  }

  async function manageSession(action, id, title) {
    if (requestLock.current) return;
    requestLock.current = true;
    setBusy(true);
    try {
      if (action === "create") restoreSession((await api("/api/sessions", { method: "POST" })).session);
      if (action === "open") restoreSession((await api(`/api/sessions/${id}`)).session);
      if (action === "rename") await api(`/api/sessions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }) });
      if (action === "delete") {
        await api(`/api/sessions/${id}`, { method: "DELETE" });
        if (id === sessionId) {
          setSessionId(""); setMessages(initialMessages); setResult(defaultScenario);
          setSelectedMapType(defaultScenario.recommendedMapType); setActiveGuideStep(-1); setQuery("");
          try { localStorage.removeItem("atlasChatSessionId"); } catch { /* Optional preference. */ }
        }
      }
      setSessions((await api("/api/sessions")).sessions);
      addNotification(action === "delete" ? "Chat deleted." : action === "rename" ? "Chat renamed." : "Chat ready.", "success");
    } catch (error) { addNotification(error.message, "error"); }
    finally { requestLock.current = false; setBusy(false); }
  }

  async function handleSearch(nextQuery = query) {
    if (requestLock.current || busy) return;
    const cleanQuery = nextQuery.trim();
    if (!cleanQuery) {
      addNotification("Please enter a clearer geographical query.");
      return;
    }

    requestLock.current = true;
    setBusy(true);
    setActiveGuideStep(-1);
    const pendingMessageId = Date.now() + Math.random();

    setMessages((prev) => [
      ...prev,
      { role: "user", text: cleanQuery },
      { id: pendingMessageId, role: "ai", text: "Thinking..." },
    ]);
    setQuery("");
    addNotification("AI is thinking...");

    try {
      let activeId = sessionId;
      if (!activeId) {
        const created = await api("/api/sessions", { method: "POST" });
        activeId = created.session.id;
        setSessionId(activeId);
        try { localStorage.setItem("atlasChatSessionId", activeId); } catch { /* Optional preference. */ }
      }
      const data = await api("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: cleanQuery, sessionId: activeId }),
      });
      // NFR-01 evidence: map render time is measured from this mark to "atlas-map-rendered".
      performance.mark("atlas-result-received");

      if (data.clarification) {
        setMessages(previous => previous.map(item => item.id === pendingMessageId ? { role: "ai", id: data.messageId, text: data.clarification } : item));
        return;
      }
      const parsed =
        typeof data.reply === "string" ? JSON.parse(data.reply) : data.reply;

      const processedResult = {
        ...defaultScenario,
        ...parsed,
        query: cleanQuery,
        userFriendlyAnswer: parsed.userFriendlyAnswer || parsed.answer,
        recommendedMapType: parsed.recommendedMapType || "administrative",
      };

      setResult(processedResult);
      latestResult.current = processedResult;
      setSelectedMapType(processedResult.recommendedMapType);
      setLayerOverride(layerOverrideFor(processedResult));
      setMapRevision(previous => previous + 1);
      setActiveGuideStep(-1);
      addNotification("Response received. Updating the map...", "success");

      setMessages((prev) =>
        prev.map((message) =>
          message.id === pendingMessageId
            ? {
                role: "ai",
                text: processedResult.userFriendlyAnswer,
                id: data.messageId,
                result: processedResult,
              }
            : message,
        ),
      );
    } catch (error) {
      console.error(error);
      addNotification(`Query failed: ${error.message}`, "error");
      setMessages((prev) =>
        prev.map((message) =>
          message.id === pendingMessageId
            ? {
                role: "ai",
                text:
                  error.message ===
                  "Please provide a clearer geographical query."
                    ? "Please provide a clearer geographical query, for example: show tourism places in Kuala Lumpur."
                    : `The query could not be completed. ${error.message}`,
              }
            : message,
        ),
      );
    } finally {
      try { setSessions((await api("/api/sessions")).sessions); } catch { addNotification("Could not refresh chat history.", "error"); }
      requestLock.current = false;
      setBusy(false);
    }
  }

  return (
    <div className={`app atlas-dashboard ${theme}${showAdmin ? " review-mode" : ""}`}>
      <header className="atlas-top-header">
        <div className="brand">
          <div className="brand-mark">
            <Map size={22} />
          </div>
          <div>
            <h1>Malaysia Digital Atlas</h1>
          </div>
        </div>
        <div className="top-actions">
          {showAdmin && <button type="button" className="top-theme-button" onClick={closeAdmin}>Back to atlas</button>}
          <button
            aria-label="Show notifications"
            aria-expanded={showNotificationPanel}
            className="top-notification-button"
            type="button"
            onClick={() => setShowNotificationPanel(!showNotificationPanel)}
          >
            <Bell size={16} />
            {notifications.length > 0 && (
              <span className="notification-badge">{notifications.length}</span>
            )}
          </button>

          <button
            className="top-theme-button"
            type="button"
            onClick={() => setTheme(theme === "light" ? "dark" : "light")}
          >
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}{" "}
            {theme === "light" ? "Dark" : "Light"}
          </button>
        </div>
      </header>
      {showAdmin && <CorrectionAdmin onClose={closeAdmin} />}
      <main className="atlas-layout" style={showAdmin ? { display: "none" } : undefined}>
        <ChatPanel
          messages={messages}
          sessionId={sessionId}
          query={query}
          setQuery={setQuery}
          onSearch={handleSearch}
          onCreateSession={() => manageSession("create")}
          sessions={sessions}
          busy={busy}
          onSessionAction={manageSession}
          result={result}
          activeGuideStep={activeGuideStep}
          setActiveGuideStep={setActiveGuideStep}
        />
        <MapWorkspace
          key={`${sessionId}-${mapRevision}`}
          mapRevision={mapRevision}
          onMapReady={onMapReady}
          result={result}
          selectedMapType={selectedMapType}
          setSelectedMapType={setSelectedMapType}
          activeGuideStep={activeGuideStep}
          setActiveGuideStep={setActiveGuideStep}
          theme={theme}
          layerOverride={layerOverride}
          setLayerOverride={setLayerOverride}
          onNotify={addNotification}
        />
      </main>
      <NotificationToast notifications={visibleToasts} onDismiss={dismissNotification} />

      {showNotificationPanel && (
        <div className="notification-panel">
          <div className="notification-panel-header">
            <strong>Notifications</strong>
            <button onClick={clearNotifications}>Clear all</button>
          </div>

          <div className="notification-list">
            {!notifications.length && <p>No notifications.</p>}
            {notifications.map((item) => (
              <div className="notification-card" key={item.id}>
                <div>
                  <p>{item.message}</p>
                  <small>{item.time}</small>
                </div>
                <button type="button" aria-label="Dismiss notification" onClick={() => dismissNotification(item.id)}>×</button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
export default App;
