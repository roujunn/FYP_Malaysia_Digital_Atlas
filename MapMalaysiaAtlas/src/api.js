// Random anonymous ID for this browser. The server only lists and opens chat
// sessions created with the same ID, so users never see each other's chats.
let memoryClientId;
export function browserClientId() {
  try {
    let id = localStorage.getItem('atlasClientId');
    if (!id) { id = crypto.randomUUID(); localStorage.setItem('atlasClientId', id); }
    return id;
  } catch {
    // No storage (private mode or tests): keep one ID for this page only.
    memoryClientId ||= crypto.randomUUID();
    return memoryClientId;
  }
}

export async function api(url, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, headers: { ...options.headers, 'X-Atlas-Client': browserClientId() } });
  } catch {
    throw new Error('Cannot connect to the atlas server. Check that the backend is running and try again.');
  }
  if (response.status === 204 && response.ok) return {};
  const body = await response.text();
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    if (!body.trim() || [502, 503, 504].includes(response.status)) {
      throw new Error(`The atlas server returned an empty or unavailable response (HTTP ${response.status}). Check that the backend is running on port 5000, then try again.`);
    }
    throw new Error(`The atlas server returned an invalid response (HTTP ${response.status}). Check the backend and API proxy configuration.`);
  }
  if (!response.ok) throw new Error(data?.detail || data?.error || `Request failed (HTTP ${response.status}).`);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('The atlas server returned an invalid response. Please try again.');
  return data;
}
