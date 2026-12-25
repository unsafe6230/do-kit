import { inject, type ComputedRef, type InjectionKey, type Ref } from "vue";
import type { Role } from "./api";
import type { GatewayClient } from "./gateway";
import type {
  Presence,
  PresencePeer,
  PresenceTab,
  Profile,
} from "./presence";

export type PanelTab = PresenceTab;
export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface RoomContext {
  client: Ref<GatewayClient | null>;
  presence: Ref<Presence | null>;
  roomId: ComputedRef<string>;
  share: ComputedRef<string>;
  role: ComputedRef<Role>;
  isViewer: ComputedRef<boolean>;
  readOnly: ComputedRef<boolean>;
  status: Ref<ConnectionStatus>;
  activeTab: Ref<PanelTab>;
  peers: Ref<PresencePeer[]>;
  profile: Ref<Profile | null>;
  followingId: Ref<string | null>;
  unreadChat: Ref<number>;
  finalized: Ref<boolean>;
  setFinalized: (finalized: boolean) => void;
  setActiveTab: (tab: PanelTab) => void;
  followPeer: (peerId: string | null) => void;
  clearUnreadChat: () => void;
  notifyChatMessage: () => void;
}

export const ROOM_CONTEXT_KEY: InjectionKey<RoomContext> = Symbol("room-context");

export function useRoomContext(): RoomContext {
  const context = inject(ROOM_CONTEXT_KEY);
  if (!context) {
    throw new Error("Room context is not provided");
  }
  return context;
}
