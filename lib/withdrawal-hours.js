const TIME_ZONE = "Africa/Lagos";
const DEFAULT_START = "09:00";
const DEFAULT_END = "18:00";

function minutesFromTime(value) {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function normalizeHours(values = {}) {
  const start = values.withdrawal_start_time || DEFAULT_START;
  const end = values.withdrawal_end_time || DEFAULT_END;
  const startMinutes = minutesFromTime(start);
  const endMinutes = minutesFromTime(end);
  if (startMinutes === null || endMinutes === null || startMinutes >= endMinutes) {
    return { start: DEFAULT_START, end: DEFAULT_END };
  }
  return { start, end };
}

function formatTime(value) {
  const minutes = minutesFromTime(value);
  if (minutes === null) return value;
  const hour24 = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const hour12 = hour24 % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${hour24 >= 12 ? "PM" : "AM"}`;
}

function currentMinutesInNigeria(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function isWithinWithdrawalHours(hours, now = new Date()) {
  const start = minutesFromTime(hours.start);
  const end = minutesFromTime(hours.end);
  if (start === null || end === null || start >= end) return false;
  const current = currentMinutesInNigeria(now);
  return current >= start && current < end;
}

function closedMessage(hours) {
  return `Withdrawals are available daily from ${formatTime(hours.start)} to ${formatTime(hours.end)} WAT (Nigeria time). Please try again during those hours.`;
}

module.exports = {
  TIME_ZONE,
  DEFAULT_START,
  DEFAULT_END,
  minutesFromTime,
  normalizeHours,
  formatTime,
  currentMinutesInNigeria,
  isWithinWithdrawalHours,
  closedMessage,
};
