// US Eastern Time (New York, daylight saving included), whatever time zone the computer is in:
// the Inbox monitor's hours and the day of the connection limit.

const DAY_START_HOUR = 6; // a new day of connections starts at 6 AM

const parts = (now) => new Date(now).toLocaleString('sv', { timeZone: 'America/New_York' }).split(' '); // YYYY-MM-DD, HH:MM:SS

export const easternTime = (now = Date.now()) => parts(now)[1].slice(0, 5); // HH:MM

// The date (YYYY-MM-DD) whose connection limit counts now: before 6 AM it is still yesterday's.
export function sendDay(now = Date.now()) {
  const [date, time] = parts(now);
  if (Number(time.slice(0, 2)) >= DAY_START_HOUR) return date;
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}
