import { useEffect } from "react";
import { AppState } from "react-native";
import { api } from "../api/client";
import { useFinfolio } from "../auth/Provider";
import { replaceReminders } from "../utils/notifications";
import { billReminders } from "../utils/reminders";

/** As far ahead as reminders are set, in case the app is not opened for a while. */
const DAYS_AHEAD = 60;

/** Sets this phone's reminders again from the server's plan whenever the app is opened. */
export function ReminderSync() {
  const { reminders } = useFinfolio();
  return reminders.enabled ? <Sync /> : null;
}

function Sync() {
  const plan = api.planning.overview.useQuery({ days: DAYS_AHEAD });
  const { data, refetch } = plan;
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void refetch();
    });
    return () => listener.remove();
  }, [refetch]);
  useEffect(() => {
    if (data) void replaceReminders(billReminders(data, new Date()));
  }, [data]);
  return null;
}
