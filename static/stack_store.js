// On-demand stack store for the ops page.
//
// The 1/s /api/status poll never carries stack bodies; this module owns the
// decision of when the expanded episode needs a /api/episodes/<id>/stacks
// fetch, how loaded texts are reused, and which late or out-of-order responses
// must be discarded.  It is deliberately free of DOM/fetch globals so the same
// code runs in the browser and under Node's test runner.
//
// Concurrency rules implemented here:
//   * expanding an episode triggers at most one in-flight fetch at a time;
//   * collapsing or switching episodes invalidates the in-flight token, so a
//     response that arrives afterwards is dropped, never applied elsewhere;
//   * a status poll while an episode stays expanded reuses already-loaded
//     texts and only asks for stacks reported later (?since=N);
//   * when the episode leaves the list (ring-buffer rollover) its state is
//     evicted, so a late detail response has nowhere to land;
//   * service_id changes after a service restart reset everything: an episode
//     id reused by the new incarnation must show its own stacks, not old text.

export class StackStore {
  constructor() {
    this.serviceId = null;
    // episodeId -> { total: number, stacks: Map<index, stackEntry> }
    this.cache = new Map();
    // episodeId -> request token for the currently in-flight fetch
    this.inFlight = new Map();
    this.expandedId = null;
    this.seq = 0;
  }

  // Latest status poll.  Prunes episodes that rolled out of the list and
  // resets the whole store when the service incarnation changed.
  syncStatus(status) {
    if (!status || status.service_id !== this.serviceId) {
      this.serviceId = status ? status.service_id : null;
      this.cache.clear();
      this.inFlight.clear();
      this.expandedId = null;
      this.seq += 1;
    }
    const live = new Map((status.episodes || []).map((ep) => [ep.id, ep]));
    for (const id of [...this.cache.keys()]) {
      if (!live.has(id)) this.cache.delete(id);
    }
    for (const id of [...this.inFlight.keys()]) {
      if (!live.has(id)) this.inFlight.delete(id);
    }
    if (this.expandedId !== null && !live.has(this.expandedId)) {
      this.expandedId = null;
    }
    // The compact poll carries stack metadata (without bodies); its length is
    // the authoritative total, so a late new stack makes the cached entry
    // incomplete again and triggers a ?since=N backfill fetch.
    for (const [id, ep] of live) {
      const entry = this.cache.get(id);
      const metaCount = ep.stacks ? ep.stacks.length : 0;
      if (entry) entry.total = Math.max(entry.total, metaCount);
    }
  }

  expand(id) {
    // Switching episodes invalidates every other in-flight request: a detail
    // response arriving after the switch must never land on the new card.
    for (const other of [...this.inFlight.keys()]) {
      if (other !== id) this.inFlight.delete(other);
    }
    this.expandedId = id;
    return this._maybeFetch(id);
  }

  collapse(id) {
    if (this.expandedId === id) this.expandedId = null;
    this.inFlight.delete(id);
  }

  // Release an in-flight slot after a network failure so the next poll retries.
  fail(id, token) {
    if (this.inFlight.get(id) === token) this.inFlight.delete(id);
  }

  // Called after every 1/s status poll for the currently expanded episode.
  // Returns a fetch descriptor {id, since, token} when the page needs to call
  // the detail endpoint, or null when the cached texts are already complete.
  poll() {
    if (this.expandedId === null) return null;
    return this._maybeFetch(this.expandedId);
  }

  _maybeFetch(id) {
    if (this.inFlight.has(id)) return null;
    const entry = this.cache.get(id);
    if (entry && entry.stacks.size >= entry.total) return null;
    const token = ++this.seq;
    this.inFlight.set(id, token);
    return { id, since: entry ? entry.stacks.size : 0, token };
  }

  // Apply a detail response.  Returns the episode id to re-render, or null
  // when the response was stale and must be discarded.
  receiveDetail(episodeId, token, payload) {
    if (this.inFlight.get(episodeId) !== token) return null;
    this.inFlight.delete(episodeId);
    if (!payload || payload.service_id !== this.serviceId) return null;

    // The endpoint returning 404 means the episode rolled out: drop it.
    if (payload.notFound) {
      this.cache.delete(episodeId);
      if (this.expandedId === episodeId) this.expandedId = null;
      return null;
    }

    let entry = this.cache.get(episodeId);
    if (!entry) {
      entry = { total: 0, stacks: new Map() };
      this.cache.set(episodeId, entry);
    }
    entry.total = payload.stack_count;
    for (const stack of payload.stacks || []) {
      if (typeof stack.index === "number") entry.stacks.set(stack.index, stack);
    }
    return episodeId;
  }

  // Ordered, render-ready stack entries for an episode.  Entries whose bodies
  // have not been fetched yet are returned as placeholders.
  viewEntries(episode) {
    const entry = this.cache.get(episode.id);
    const total = entry ? entry.total : (episode.stacks ? episode.stacks.length : 0);
    const out = [];
    for (let i = 0; i < total; i += 1) {
      const cached = entry && entry.stacks.get(i);
      out.push(cached || { index: i, pending: true });
    }
    return out;
  }

  isExpanded(id) {
    return this.expandedId === id;
  }
}
