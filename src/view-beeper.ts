import { html, nothing } from "lit-html";
import { guard } from "lit-html/directives/guard.js";
import { keyed } from "lit-html/directives/keyed.js";
import type { BeeperChat, BeeperMessage } from "./beeper.ts";
import type { BeeperModel, BeeperProposal, Conversation } from "./beeper-model.ts";

type Propose = (p: BeeperProposal) => void;
const identity = (chat: BeeperChat) => [chat.title, chat.network, chat.direct].join("\n").toLowerCase();

const recipient = (chat: BeeperChat, ambiguous: boolean) => html`
  <span class="beeper-avatar" aria-hidden="true">${Array.from(chat.title)[0]?.toUpperCase()}</span>
  <span class="beeper-name">
    <strong dir="auto">${chat.title}</strong>
    <small>${chat.network || "Beeper"}${chat.direct === undefined ? "" : chat.direct ? " · Direct" : " · Group"}</small>
    ${ambiguous || chat.title === "Unknown chat" ? html`<small>${chat.roomId}</small>` : nothing}
  </span>`;

const picker = (m: BeeperModel, propose: Propose) => {
  // A bump to the top of the list would itself signal recent activity.
  const chats = [...m.chats.values()].sort((a, b) => a.title.localeCompare(b.title) ||
    (a.network ?? "").localeCompare(b.network ?? "") || a.roomId.localeCompare(b.roomId));
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const chat of chats) {
    const name = identity(chat);
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const query = m.query.trim().toLowerCase();
  const matches = chats.filter(c => [c.title, c.network, c.roomId].some(s => s?.toLowerCase().includes(query)));
  const offset = m.offset;
  return html`
    <header><h1>Chats</h1>
      <button ?disabled=${!!m.busy || !!m.savingAlerts} @click=${() => propose({ kind: "beeperLoad", offset: 0 })}>
        ${m.offset === 0 ? "Load chats" : "Refresh"}
      </button>
    </header>
    <input type="search" aria-label="Search Beeper chats" placeholder="Search by name or network"
      autocomplete="off" .value=${m.query}
      @input=${(e: Event) => propose({ kind: "beeperFilter", query: (e.target as HTMLInputElement).value })}>
    <div class="beeper-results">
      ${m.offset === 0 && !m.busy && !m.error ? html`<p>Load chats to choose a conversation from Beeper on this phone.</p>` : nothing}
      ${!matches.length && !m.busy && m.offset !== 0 ? html`<p>${query ? "No matching chats loaded." : "No chats found in Beeper."}</p>` : nothing}
      ${matches.map(chat => html`
        <button class="beeper-row" ?disabled=${!!m.busy}
          @click=${() => propose({ kind: "beeperSelect", roomId: chat.roomId })}>
          ${recipient(chat, duplicates.has(identity(chat)))}
          ${m.drafts.has(chat.roomId) ? html`<small>Draft</small>` : nothing}
        </button>`)}
      ${m.busy ? html`<p role="status">Loading chats…</p>` : nothing}
      ${offset !== null && offset > 0 && !m.busy ? html`
        <button class="beeper-more" ?disabled=${!!m.savingAlerts} @click=${() => propose({ kind: "beeperLoad", offset })}>Load more chats</button>` : nothing}
    </div>`;
};

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const calendar = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

const bubble = (row: BeeperMessage, chat: BeeperChat) => html`
  <article class=${row.mine ? "beeper-bubble mine" : "beeper-bubble"}>
    <div class="beeper-byline">
      <strong dir="auto">${row.mine ? "You" : row.sender || (chat.direct ? chat.title : "Member")}</strong>
      <time>${clock.format(row.timestamp)}</time>
    </div>
    ${row.text.trim() ? html`<div class="beeper-body" dir="auto">${row.text}</div>`
      : html`<em>${row.type || "Attachment"} · View in Beeper</em>`}
  </article>`;

const conversation = (t: Conversation, chat: BeeperChat, propose: Propose) => {
  const older = t.nextOffset;
  const loading = t.pending !== null;
  return html`
    <div class="beeper-thread" role="region" aria-label="Conversation" aria-busy=${loading}>
      <div class="beeper-transcript">
        ${older !== null ? html`<button ?disabled=${loading}
          @click=${() => propose({ kind: "beeperRead", roomId: chat.roomId, offset: older })}>
          ${loading && t.pending === older ? "Loading…" : "Load older messages"}
        </button>` : nothing}
        ${!t.messages.length && !t.error ? html`<p role="status">${loading ? "Loading messages…" : "No messages here yet."}</p>` : nothing}
        ${t.messages.map((row, i) => {
          const previous = t.messages[i - 1];
          const date = calendar.format(row.timestamp);
          return html`
            ${!previous || date !== calendar.format(previous.timestamp) ? html`<small class="beeper-day">${date}</small>` : nothing}
            ${bubble(row, chat)}`;
        })}
      </div>
    </div>
    ${t.error ? html`<p role="alert">${t.error}</p>` : nothing}`;
};

const composer = (m: BeeperModel, chat: BeeperChat, propose: Propose) => {
  const roomId = chat.roomId;
  const text = m.drafts.get(roomId) ?? "";
  const ambiguous = [...m.chats.values()].some(c => c.roomId !== roomId && identity(c) === identity(chat));
  return html`
    <header>
      <div class="beeper-to">${recipient(chat, ambiguous)}</div>
      <button class="beeper-refresh" aria-label="Refresh messages" ?disabled=${m.thread?.pending !== null}
        @click=${() => propose({ kind: "beeperRead", roomId, offset: 0 })}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 11a9 9 0 1 0-2 7M21 4v7h-7"/>
        </svg>
      </button>
      <button ?disabled=${!!m.busy} @click=${() => propose({ kind: "beeperSelect", roomId: null })}>Chats</button>
    </header>
    <button class="beeper-alerts" role="switch" aria-label="Alert on incoming messages"
      aria-checked=${chat.alerts ? "true" : "false"} ?disabled=${!!m.savingAlerts || !!m.busy}
      @click=${() => propose({ kind: "beeperSetAlerts", roomId, enabled: !chat.alerts })}>
      <span>${m.savingAlerts === roomId ? "Saving…" : "Alert on incoming messages"}</span>
      <span class="beeper-switch" aria-hidden="true"></span>
    </button>
    ${m.alertError ? html`<p role="alert">${m.alertError}</p>` : nothing}
    ${guard([m.thread, chat], () => m.thread
      ? keyed(m.thread.messages.at(-1), conversation(m.thread, chat, propose))
      : nothing)}
    <div class="beeper-reply">
      <textarea rows="2" aria-label="Message" placeholder="Write a message…" dir="auto"
        autocomplete="off" .value=${text} ?readonly=${!!m.busy}
        @input=${(e: Event) => propose({ kind: "beeperEdit", roomId, text: (e.target as HTMLTextAreaElement).value })}></textarea>
      <button class="beeper-send" ?disabled=${!!m.busy || !text.trim()}
        @click=${() => propose({ kind: "beeperSend", roomId, text })}>${m.busy ? "Sending…" : "Send"}</button>
    </div>`;
};

export const beeperView = (m: BeeperModel, propose: Propose) => html`
  <section class="beeper" aria-label="Beeper">
    ${m.selected ? composer(m, m.selected, propose) : picker(m, propose)}
    ${m.accepted ? html`<small role="status">Accepted by Beeper</small>` : nothing}
    ${m.error ? html`<p role="alert">${m.error}</p>` : nothing}
  </section>`;
