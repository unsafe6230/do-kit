export interface ChatUser {
  name: string;
  color: string;
}

export interface ChatMessage {
  id: string;
  user: ChatUser;
  text: string;
  at: number;
}

export interface ChatSnapshot {
  messages: ChatMessage[];
}

export const CHAT_LIMIT = 300;

export function normalizeChatMessage(value: unknown): ChatMessage | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (typeof raw.text !== "string") return null;
  const userRaw =
    raw.user && typeof raw.user === "object"
      ? (raw.user as Record<string, unknown>)
      : {};
  const name =
    typeof userRaw.name === "string" && userRaw.name ? userRaw.name : "Guest";
  const color =
    typeof userRaw.color === "string" && userRaw.color
      ? userRaw.color
      : "hsl(220 10% 45%)";
  const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0;
  return { id: raw.id, user: { name, color }, text: raw.text, at };
}

export function normalizeChatSnapshot(value: unknown): ChatMessage[] {
  if (!value || typeof value !== "object") return [];
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.messages)) return [];
  const messages: ChatMessage[] = [];
  for (const item of raw.messages) {
    const message = normalizeChatMessage(item);
    if (message) messages.push(message);
  }
  return sortChatMessages(messages).slice(-CHAT_LIMIT);
}

export function sortChatMessages<T extends ChatMessage>(messages: T[]): T[] {
  return [...messages].sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    return a.id.localeCompare(b.id);
  });
}

export function mergeChatMessages(
  base: ChatMessage[],
  incoming: ChatMessage[],
  limit = CHAT_LIMIT
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of base) byId.set(message.id, message);
  for (const message of incoming) byId.set(message.id, message);
  return sortChatMessages([...byId.values()]).slice(-limit);
}
