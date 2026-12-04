import { AppError } from './errors';

const ALLOWED_HOSTS = [/^([a-z0-9-]+\.)*zoom\.us$/, /^meet\.google\.com$/, /^teams\.microsoft\.com$/, /^teams\.live\.com$/];

/** Accepts only https links on Zoom, Google Meet or Microsoft Teams. */
export function normalizeMeetingUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw AppError.badRequest('INVALID_MEETING_URL', 'Meeting link is not a valid URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !ALLOWED_HOSTS.some((re) => re.test(url.hostname))) {
    throw AppError.badRequest(
      'INVALID_MEETING_URL',
      'Meeting link must be an https link on zoom.us, meet.google.com or teams.microsoft.com',
    );
  }
  return url.toString().slice(0, 500);
}

const CAIRO_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' });

export function cairoToday(now = new Date()): string {
  return CAIRO_DATE.format(now);
}

export function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** Next date (today included) that falls on the weekday, in Cairo time. */
export function nextDateForWeekday(weekday: number, now = new Date()): string {
  const base = new Date(`${cairoToday(now)}T00:00:00Z`);
  const diff = (weekday - base.getUTCDay() + 7) % 7;
  base.setUTCDate(base.getUTCDate() + diff);
  return base.toISOString().slice(0, 10);
}
