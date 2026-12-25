export type PlayerRow = {
  id: string;
  name: string;
  session: string;
  linked: boolean;
  rank: { priority: number; reason: string };
  manual: {
    priority: number;
    expiresAt: number | null;
    active: boolean;
    expired: boolean;
  } | null;
};
export type WaitingRow = PlayerRow & {
  lane: string;
  position: number;
  waitSeconds: number;
  boosted: boolean;
};
export type Snapshot = {
  actor: string;
  rights: {
    history: boolean;
    control: boolean;
    boost: boolean;
    grant: boolean;
    unlink: boolean;
  };
  status: {
    online: number;
    admitting: number;
    waiting: number;
    peakWaiting: number;
    paused: boolean;
    remaining: number | null;
    capacity: number;
  };
  waiting: WaitingRow[];
  online: PlayerRow[];
  totalWaiting: number;
  totalOnline: number;
  warning: string;
};
export type HistoryRow = {
  id: string;
  title: string;
  outcome: string;
  when: string;
  change: string;
  staff: string;
  player: string;
  reason: string;
};
export type HistoryPage = {
  cursor: string | null;
  more: boolean;
  rows: HistoryRow[];
};
export type Prompt = {
  token: number;
  title: string;
  submit: string;
  text: string;
};
export type PrepareInput = {
  action?: unknown;
  id?: unknown;
  online?: unknown;
  session?: unknown;
  reason?: unknown;
  priority?: unknown;
  minutes?: unknown;
};
export type Port = {
  state(player: Player, data: Snapshot): void;
  history(player: Player, data: HistoryPage): void;
  confirm(player: Player, data: Prompt): void;
  error(player: Player, text: string): void;
  notify(player: Player, text: string): void;
  close(player: Player): void;
};

export function screens(): Port {
  const send = (player: Player, event: string, data: object) => {
    if (player.connected) player.emit(event, JSON.stringify(data));
  };
  return {
    state: (player, data) => send(player, "rq:state", data),
    history: (player, data) => send(player, "rq:history", data),
    confirm: (player, data) => send(player, "rq:confirm", data),
    error: (player, text) => send(player, "rq:error", { text }),
    notify: (player, text) => send(player, "rq:notify", { text }),
    close: (player) => send(player, "rq:close", {}),
  };
}
