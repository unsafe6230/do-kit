export type Role = "editor" | "viewer";

export interface ApiRoom {
  id: string;
  title: string;
  createdAt: number;
}

export interface RoomLinks {
  editor: string;
  viewer: string;
}

export interface CreateRoomResponse {
  room: ApiRoom;
  links: RoomLinks;
}

export interface RoomInfoResponse {
  room: ApiRoom;
  role: Role;
  finalized: boolean;
}

export interface TicketResponse {
  wsUrl: string;
  role: Role;
}

export interface FormRecord {
  roomId: string;
  data: Record<string, unknown>;
  finalizedAt: number;
}

export async function parseResponse<T>(res: Response): Promise<T> {
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message =
      data &&
      typeof data === "object" &&
      "error" in data &&
      typeof (data as { error?: unknown }).error === "string"
        ? (data as { error: string }).error
        : `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

export async function createRoom(title: string): Promise<CreateRoomResponse> {
  const res = await fetch("/api/rooms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  return parseResponse<CreateRoomResponse>(res);
}

export async function getRoom(
  roomId: string,
  share: string
): Promise<RoomInfoResponse> {
  const qs = new URLSearchParams({ share });
  const res = await fetch(
    `/api/rooms/${encodeURIComponent(roomId)}?${qs.toString()}`
  );
  return parseResponse<RoomInfoResponse>(res);
}

export async function getTicket(
  roomId: string,
  share: string
): Promise<TicketResponse> {
  const res = await fetch("/api/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room: roomId, share }),
  });
  return parseResponse<TicketResponse>(res);
}

export async function finalizeForm(
  roomId: string,
  share: string,
  data: Record<string, unknown>
): Promise<{ created: boolean; record: FormRecord }> {
  const res = await fetch(
    `/api/forms/${encodeURIComponent(roomId)}/finalize`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ share, data }),
    }
  );
  return parseResponse<{ created: boolean; record: FormRecord }>(res);
}

export async function getFinalizedForm(
  roomId: string,
  share: string
): Promise<FormRecord> {
  const qs = new URLSearchParams({ share });
  const res = await fetch(
    `/api/forms/${encodeURIComponent(roomId)}?${qs.toString()}`
  );
  return parseResponse<FormRecord>(res);
}

function linksKey(roomId: string): string {
  return `collab:links:${roomId}`;
}

export function rememberRoomLinks(roomId: string, links: RoomLinks): void {
  try {
    localStorage.setItem(linksKey(roomId), JSON.stringify(links));
  } catch {
    // storage may be unavailable
  }
}

export function loadRememberedLinks(roomId: string): RoomLinks | null {
  try {
    const raw = localStorage.getItem(linksKey(roomId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RoomLinks>;
    if (
      typeof parsed.editor === "string" &&
      typeof parsed.viewer === "string"
    ) {
      return { editor: parsed.editor, viewer: parsed.viewer };
    }
  } catch {
    // ignore malformed cached links
  }
  return null;
}
