import type { MarketGroup } from "../market";

export interface SegmentMarketSession {
  isLive: boolean;
  phase: "LIVE" | "PRE_OPEN" | "CLOSED";
  exchange: "NSE/BSE" | "MCX";
  istTimeLabel: string;
  opensAt: string;
  closesAt: string;
  nextOpenLabel: string;
}

function istParts(now: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

function nthSunday(year: number, month: number, nth: number) {
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + (nth - 1) * 7;
}

function isUsDaylightSaving(now: Date) {
  const year = now.getUTCFullYear();
  const marchStart = Date.UTC(year, 2, nthSunday(year, 2, 2), 7);
  const novemberEnd = Date.UTC(year, 10, nthSunday(year, 10, 1), 6);
  return now.getTime() >= marchStart && now.getTime() < novemberEnd;
}

export function getSegmentMarketSession(group: MarketGroup, now = new Date()): SegmentMarketSession {
  const parts = istParts(now);
  const weekday = parts.weekday ?? "Mon";
  const hour = Number(parts.hour ?? "0") % 24;
  const minute = Number(parts.minute ?? "0");
  const total = hour * 60 + minute;
  const weekend = weekday === "Sat" || weekday === "Sun";
  const commodity = group === "commodity";
  const open = commodity ? 9 * 60 : 9 * 60 + 15;
  // NSE derivatives normally trade until 15:45; MCX non-agri hours vary with US DST.
  const close = commodity ? (isUsDaylightSaving(now) ? 23 * 60 + 30 : 23 * 60 + 55) : 15 * 60 + 45;
  const exchange = commodity ? "MCX" : "NSE/BSE";
  const opensAt = commodity ? "09:00 IST" : "09:15 IST";
  const closesAt = commodity ? (close === 23 * 60 + 30 ? "23:30 IST" : "23:55 IST") : "15:45 IST";
  const isLive = !weekend && total >= open && total < close;
  const preOpen = !commodity && !weekend && total >= 9 * 60 && total < open;
  const nextOpenLabel = weekend
    ? "Next weekday session"
    : total < open
      ? `Today ${opensAt}`
      : total < close
        ? `Closes at ${closesAt}`
        : "Next trading day";
  return {
    isLive,
    phase: isLive ? "LIVE" : preOpen ? "PRE_OPEN" : "CLOSED",
    exchange,
    istTimeLabel: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} IST`,
    opensAt,
    closesAt,
    nextOpenLabel,
  };
}
