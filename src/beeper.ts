import { Capacitor, registerPlugin } from "@capacitor/core";

export interface BeeperChat {
  readonly roomId: string;
  readonly title: string;
  readonly network: string | null;
  readonly direct?: boolean;
}

interface BeeperNative {
  chats(options: { offset: number }): Promise<{ chats: unknown; nextOffset?: number }>;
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
  readonly send: typeof sendToChat;
}
