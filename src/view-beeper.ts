import { html, nothing } from "lit-html";
import type { BeeperChat } from "./beeper.ts";
import type { BeeperModel, BeeperProposal } from "./beeper-model.ts";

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
  const chats = [...m.chats.values()];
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
    <header><h1>New message</h1>
      <button ?disabled=${!!m.busy} @click=${() => propose({ kind: "beeperLoad", offset: 0 })}>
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
        <button class="beeper-more" @click=${() => propose({ kind: "beeperLoad", offset })}>Load more chats</button>` : nothing}
    </div>`;
};

const composer = (m: BeeperModel, chat: BeeperChat, propose: Propose) => {
  const roomId = chat.roomId;
  const text = m.drafts.get(roomId) ?? "";
  const ambiguous = [...m.chats.values()].some(c => c.roomId !== roomId && identity(c) === identity(chat));
  return html`
    <header>
      <div class="beeper-to">${recipient(chat, ambiguous)}</div>
      <button ?disabled=${!!m.busy} @click=${() => propose({ kind: "beeperSelect", roomId: null })}>Chats</button>
    </header>
    <textarea rows="5" aria-label="Message" placeholder="Write a message…" dir="auto"
      autocomplete="off" .value=${text} ?readonly=${!!m.busy}
      @input=${(e: Event) => propose({ kind: "beeperEdit", roomId, text: (e.target as HTMLTextAreaElement).value })}></textarea>
    <footer>
      <small role="status">${m.accepted ? "Accepted by Beeper" : "Drafts stay in this session"}</small>
      <button class="beeper-send" ?disabled=${!!m.busy || !text.trim()}
        @click=${() => propose({ kind: "beeperSend", roomId, text })}>${m.busy ? "Sending…" : "Send"}</button>
    </footer>`;
};

export const beeperView = (m: BeeperModel, propose: Propose) => html`
  <section class="beeper" aria-label="Beeper">
    ${m.selected ? composer(m, m.selected, propose) : picker(m, propose)}
    ${m.error ? html`<p role="alert">${m.error}</p>` : nothing}
  </section>`;
