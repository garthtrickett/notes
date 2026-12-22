import type { BeeperChat, BeeperResult, ChatPage } from "./beeper.ts";

// This state lives only for the vault session. The saved tab location carries
// no chat identity, draft, or send action.
export interface BeeperModel {
  readonly supported: boolean;
  readonly chats: ReadonlyMap<string, BeeperChat>;
  readonly offset: number | null;
  readonly query: string;
  readonly selected: BeeperChat | null;
  readonly drafts: ReadonlyMap<string, string>;
  readonly busy: "loading" | "sending" | null;
  readonly error: string | null;
  readonly accepted: boolean;
}

export const emptyBeeper = (supported = false): BeeperModel => ({
  supported, chats: new Map(), offset: 0, query: "", selected: null,
  drafts: new Map(), busy: null, error: null, accepted: false,
});

export type BeeperProposal =
  | { kind: "beeperLoad"; offset: number }
  | { kind: "beeperLoaded"; offset: number; result: BeeperResult<ChatPage> }
  | { kind: "beeperFilter"; query: string }
  | { kind: "beeperSelect"; roomId: string | null }
  | { kind: "beeperEdit"; roomId: string; text: string }
  | { kind: "beeperSend"; roomId: string; text: string }
  | { kind: "beeperFinished"; result: BeeperResult<void> };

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
  if (p.kind === "beeperFinished") {
    if (m.busy !== "sending" || !m.selected) return null;
    if (!p.result.ok) return { ...m, busy: null, error: p.result.error };
    const drafts = new Map(m.drafts);
    drafts.delete(m.selected.roomId);
    return { ...m, busy: null, drafts, accepted: true };
  }
  if (p.kind === "beeperFilter" && !m.selected) return { ...m, query: p.query };
  if (m.busy) return null;
  switch (p.kind) {
    case "beeperLoad":
      if (m.selected || (p.offset !== 0 && p.offset !== m.offset)) return null;
      return { ...m, busy: "loading", error: null };
    case "beeperSelect": {
      const selected = p.roomId === null ? null : m.chats.get(p.roomId);
      if (selected === undefined) return null;
      return { ...m, selected, error: null, accepted: false };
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
