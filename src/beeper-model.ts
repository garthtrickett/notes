import type { BeeperChat, BeeperMessage, BeeperResult, ChatPage, MessagePage } from "./beeper.ts";

export interface Conversation extends MessagePage {
  readonly pending: number | null;
  readonly error: string | null;
}

const openConversation = (): Conversation => ({ messages: [], nextOffset: null, pending: 0, error: null });

// This state lives only for the vault session. The saved tab location carries
// no chat identity, draft, or send action.
export interface BeeperModel {
  readonly supported: boolean;
  readonly chats: ReadonlyMap<string, BeeperChat>;
  readonly offset: number | null;
  readonly query: string;
  readonly thread: Conversation | null;
  readonly selected: BeeperChat | null;
  readonly drafts: ReadonlyMap<string, string>;
  readonly busy: "loading" | "sending" | null;
  readonly error: string | null;
  readonly accepted: boolean;
  readonly savingAlerts: string | null;
  readonly alertError: string | null;
}

export const emptyBeeper = (supported = false): BeeperModel => ({
  supported, chats: new Map(), offset: 0, query: "", thread: null, selected: null,
  drafts: new Map(), busy: null, error: null, accepted: false, savingAlerts: null, alertError: null,
});

export type BeeperProposal =
  | { kind: "beeperLoad"; offset: number }
  | { kind: "beeperLoaded"; offset: number; result: BeeperResult<ChatPage> }
  | { kind: "beeperFilter"; query: string }
  | { kind: "beeperSelect"; roomId: string | null }
  | { kind: "beeperRead"; roomId: string; offset: number }
  | { kind: "beeperReadFinished"; result: BeeperResult<MessagePage> }
  | { kind: "beeperSetAlerts"; roomId: string; enabled: boolean }
  | { kind: "beeperAlertsSaved"; roomId: string; enabled: boolean; result: BeeperResult<void> }
  | { kind: "beeperEdit"; roomId: string; text: string }
  | { kind: "beeperSend"; roomId: string; text: string }
  | { kind: "beeperFinished"; roomId: string; result: BeeperResult<void> };

export const isBeeperProposal = (p: { kind: string }): p is BeeperProposal => p.kind.startsWith("beeper");

export const presentBeeper = (m: BeeperModel, p: BeeperProposal): BeeperModel | null => {
  if (!m.supported) return null;
  if (p.kind === "beeperLoaded") {
    if (m.busy !== "loading") return null;
    if (!p.result.ok) return { ...m, busy: null, error: p.result.error };
    const chats = new Map(p.offset === 0 ? [] : m.chats);
    for (const chat of p.result.value.chats) chats.set(chat.roomId, chat);
    return { ...m, busy: null, chats, offset: p.result.value.nextOffset };
  }
  if (p.kind === "beeperSetAlerts") {
    if (m.busy || m.savingAlerts || m.selected?.roomId !== p.roomId || !!m.selected.alerts === p.enabled) return null;
    return { ...m, savingAlerts: p.roomId, alertError: null };
  }
  if (p.kind === "beeperAlertsSaved") {
    if (m.savingAlerts !== p.roomId) return null;
    const open = m.selected?.roomId === p.roomId;
    if (!p.result.ok) return { ...m, savingAlerts: null, alertError: open ? p.result.error : null };
    const chats = new Map(m.chats);
    const chat = chats.get(p.roomId);
    if (chat) chats.set(p.roomId, { ...chat, alerts: p.enabled });
    return { ...m, savingAlerts: null, chats, selected: open ? chats.get(p.roomId) ?? null : m.selected };
  }
  if (p.kind === "beeperRead") {
    if (!m.thread || m.selected?.roomId !== p.roomId || m.thread.pending !== null ||
        (p.offset !== 0 && p.offset !== m.thread.nextOffset)) return null;
    return { ...m, thread: { ...m.thread, pending: p.offset, error: null } };
  }
  if (p.kind === "beeperReadFinished") {
    const t = m.thread;
    if (!t || t.pending === null) return null;
    if (!p.result.ok) return { ...m, thread: { ...t, pending: null, error: p.result.error } };
    // Offsets can overlap when a new message arrives while reading older pages.
    const rows = new Map<string, BeeperMessage>();
    for (const row of p.result.value.messages) rows.set(row.id, row);
    if (t.pending > 0) for (const row of t.messages) rows.set(row.id, row);
    const messages = [...rows.values()].sort((a, b) => a.timestamp - b.timestamp);
    return { ...m, thread: { messages, nextOffset: p.result.value.nextOffset, pending: null, error: null } };
  }
  if (p.kind === "beeperFinished") {
    if (m.busy !== "sending") return null;
    if (!p.result.ok) return { ...m, busy: null, error: p.result.error };
    const drafts = new Map(m.drafts);
    drafts.delete(p.roomId);
    return { ...m, busy: null, drafts, accepted: true, thread: m.selected ? openConversation() : null };
  }
  if (p.kind === "beeperFilter" && !m.selected) return { ...m, query: p.query };
  if (m.busy) return null;
  switch (p.kind) {
    case "beeperLoad":
      if (m.savingAlerts || m.selected || (p.offset !== 0 && p.offset !== m.offset)) return null;
      return { ...m, busy: "loading", error: null };
    case "beeperSelect": {
      const selected = p.roomId === null ? null : m.chats.get(p.roomId);
      if (selected === undefined) return null;
      return { ...m, selected, thread: selected ? openConversation() : null, alertError: null, error: null, accepted: false };
    }
    case "beeperEdit": {
      if (p.roomId !== m.selected?.roomId) return null;
      const drafts = new Map(m.drafts);
      if (p.text) drafts.set(p.roomId, p.text);
      else drafts.delete(p.roomId);
      return { ...m, drafts, accepted: false, error: null };
    }
    case "beeperSend":
      // A stale button or a second tap cannot send to a different chat or
      // submit a draft other than the one displayed alongside this button.
      if (p.roomId !== m.selected?.roomId || !p.text.trim() || p.text !== m.drafts.get(p.roomId)) return null;
      return { ...m, busy: "sending", error: null, accepted: false };
    default: return null;
  }
};
