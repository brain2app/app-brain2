// Settings → Calendars actions: sync one calendar, delete one (after confirming), open one.
import { calendarApi } from "../lib/api";
import type { Calendar } from "../lib/calTypes";
import { confirmDialog, useApp } from "../store";
import { type CalSyncResult, deleteMessage } from "./settingsList";
import { useCalendars } from "./store";

async function refresh() {
  await useCalendars.getState().load().catch(() => undefined);
  useCalendars.getState().bump();
}

/** Syncs every enabled connected calendar of one BRAIN2 calendar (POST /api/calendars/{id}/sync). */
export async function syncFromSettings(cal: Calendar): Promise<CalSyncResult> {
  try {
    return await calendarApi.sync(cal.id);
  } finally {
    await refresh();
  }
}

/** Asks, then deletes the BRAIN2 calendar and its events. Remote calendars and accounts are untouched. */
export async function deleteFromSettings(cal: Calendar): Promise<boolean> {
  const ok = await confirmDialog("Delete calendar", deleteMessage(cal), { okLabel: "Delete", danger: true });
  if (!ok) return false;
  await calendarApi.remove(cal.id);
  const app = useApp.getState();
  if (app.route.module === "calendar" && app.route.calendarId === cal.id) app.navigate({ module: "calendars" });
  await refresh();
  app.toast(`${cal.name} deleted`);
  return true;
}

/** Closes Settings and opens the calendar. */
export function goToCalendar(calendarId: string) {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "calendar", calendarId });
}

/** Closes Settings and opens the Calendars home (to add one). */
export function goToCalendars() {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "calendars" });
}
