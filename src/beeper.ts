import { Capacitor, registerPlugin } from "@capacitor/core";

export interface BeeperChat {
  readonly roomId: string;
  readonly title: string;
  readonly network: string | null;
  readonly direct?: boolean;
  readonly alerts?: boolean;
}

interface BeeperNative {
  chats(options: { offset: number }): Promise<{ chats: unknown; nextOffset?: number }>;
  setAlerts(options: { roomId: string; title: string; enabled: boolean }): Promise<void>;
  messages(options: { roomId: string; offset: number }): Promise<unknown>;
  send(options: { roomId: string; text: string }): Promise<void>;
}

const native = registerPlugin<BeeperNative>("Beeper");
export const beeperAvailable = (): boolean =>
  Capacitor.getPlatform() === "android" && Capacitor.isPluginAvailable("Beeper");

export const parseChats = (value: unknown): BeeperChat[] => {
  if (typeof value !== "object" || value === null) return [];
  const list = "chats" in value ? value.chats : null;
  if (!Array.isArray(list)) return [];
  const chats: BeeperChat[] = [];
  for (const row of list) {
    if (typeof row !== "object" || row === null) continue;
    const roomId = "roomId" in row ? row.roomId : null;
    if (typeof roomId !== "string" || roomId.trim() === "") continue;
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const network = typeof row.network === "string" ? row.network : null;
    chats.push({ roomId, title: title || "Unknown chat", network,
      ...(typeof row.alerts === "boolean" ? { alerts: row.alerts } : {}),
      ...(typeof row.direct === "boolean" ? { direct: row.direct } : {}) });
  }
  return chats;
};

export type BeeperResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

export interface ChatPage {
  readonly chats: readonly BeeperChat[];
  readonly nextOffset: number | null;
}

export const listChats = async (offset = 0): Promise<BeeperResult<ChatPage>> => {
  if (!beeperAvailable()) return { ok: false, error: "Beeper requires the Android app." };
  try {
    const result = await native.chats({ offset });
    const next = result.nextOffset;
    return { ok: true, value: {
      chats: parseChats(result),
      nextOffset: typeof next === "number" && Number.isSafeInteger(next) && next > offset ? next : null,
    } };
  } catch (cause) {
    return { ok: false, error: messageOf(cause) };
  }
};

export interface BeeperMessage {
  readonly id: string;
  readonly timestamp: number;
  readonly mine: boolean;
  readonly sender: string;
  readonly text: string;
  readonly type: string;
}

export interface MessagePage {
  readonly messages: readonly BeeperMessage[];
  readonly nextOffset: number | null;
}

export const parseMessages = (value: unknown, roomId: string, offset: number): MessagePage => {
  if (!value || typeof value !== "object" || !("messages" in value) || !Array.isArray(value.messages)) {
    throw new Error("Couldn’t read Beeper messages.");
  }
  const messages: BeeperMessage[] = [];
  for (const row of value.messages) {
    if (!row || row.roomId !== roomId || typeof row.id !== "string" || !row.id ||
        typeof row.mine !== "boolean" || !Number.isSafeInteger(row.timestamp) ||
        row.timestamp < 0 || row.timestamp > 8.64e15) continue;
    messages.push({
      id: row.id, mine: row.mine,
      timestamp: row.timestamp < 1e11 ? row.timestamp * 1000 : row.timestamp,
      sender: typeof row.sender === "string" ? row.sender : "",
      text: typeof row.text === "string" ? row.text : "",
      type: typeof row.type === "string" ? row.type : "",
    });
  }
  const next = "nextOffset" in value ? value.nextOffset : null;
  return { messages, nextOffset: typeof next === "number" && Number.isSafeInteger(next) && next > offset ? next : null };
};

export const listMessages = async (roomId: string, offset: number): Promise<BeeperResult<MessagePage>> => {
  if (!beeperAvailable() || !roomId.trim() || roomId.includes(",")) {
    return { ok: false, error: "Choose a Beeper chat on Android." };
  }
  try {
    return { ok: true, value: parseMessages(await native.messages({ roomId, offset }), roomId, offset) };
  } catch (cause) {
    return { ok: false, error: messageOf(cause) };
  }
};

export const setChatAlerts = async (chat: BeeperChat, enabled: boolean): Promise<BeeperResult<void>> => {
  if (!beeperAvailable()) return { ok: false, error: "Beeper alerts require the Android app." };
  try {
    await native.setAlerts({ roomId: chat.roomId, title: chat.title, enabled });
    return { ok: true, value: undefined };
  } catch (cause) {
    return { ok: false, error: messageOf(cause) };
  }
};

export const sendToChat = async (roomId: string, text: string): Promise<BeeperResult<void>> => {
  if (!beeperAvailable()) return { ok: false, error: "Beeper requires the Android app." };
  if (!roomId.trim() || !text.trim()) return { ok: false, error: "Choose a chat and write a message." };
  try {
    await native.send({ roomId, text });
    return { ok: true, value: undefined };
  } catch (cause) {
    return { ok: false, error: messageOf(cause) };
  }
};

const messageOf = (cause: unknown): string =>
  cause instanceof Error && cause.message ? cause.message : "Beeper could not be reached.";

export interface Beeper {
  readonly supported: boolean;
  readonly list: typeof listChats;
  readonly messages: typeof listMessages;
  readonly setAlerts: typeof setChatAlerts;
  readonly send: typeof sendToChat;
}
