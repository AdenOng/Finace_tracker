import { useCallback, useEffect, useState } from "react";
import * as Notifications from "expo-notifications";
import { readPreference, savePreference } from "./preferences";
import { billReminders, type Reminder } from "./reminders";

const CHANNEL = "bills";

Notifications.setNotificationHandler({
  handleNotification: () =>
    Promise.resolve({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
});

/** One change at a time, so that a slow one cannot bring back reminders a later one removed. */
let queue = Promise.resolve();
export function replaceReminders(reminders: Reminder[]) {
  queue = queue
    .then(async () => {
      await Notifications.cancelAllScheduledNotificationsAsync();
      for (const { id, at, title, body } of reminders)
        await Notifications.scheduleNotificationAsync({
          identifier: id,
          content: { title, body },
          trigger: {
            type: Notifications.SchedulableTriggerInputTypes.DATE,
            date: at,
            channelId: CHANNEL,
          },
        });
    })
    .catch(() => {
      // Tried again the next time the app is opened.
    });
  return queue;
}
export const clearReminders = () => replaceReminders([]);

/** The choice on this phone, and turning it on or off. */
export function useReminderChoice() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    readPreference("bill_reminders").then(setEnabled, () => undefined);
  }, []);
  /** Returns what went wrong, if anything. */
  const change = useCallback(async (on: boolean) => {
    if (on) {
      // Android 13 and later only ask once the app has a channel.
      await Notifications.setNotificationChannelAsync(CHANNEL, {
        name: "Bill reminders",
        importance: Notifications.AndroidImportance.DEFAULT,
        lockscreenVisibility:
          Notifications.AndroidNotificationVisibility.PRIVATE,
      });
      const { granted } = await Notifications.requestPermissionsAsync();
      if (!granted)
        return "Allow notifications for Finfolio in Android settings first.";
    } else await clearReminders();
    await savePreference("bill_reminders", on);
    setEnabled(on);
    return null;
  }, []);
  return { enabled, change };
}
