import * as SecureStore from "expo-secure-store";

/** Choices kept on this phone only. They apply to whichever server is connected. */
export type Preference = "app_lock" | "bill_reminders";

export async function readPreference(key: Preference) {
  return (await SecureStore.getItemAsync("finfolio_" + key)) === "on";
}

export async function savePreference(key: Preference, on: boolean) {
  if (on) await SecureStore.setItemAsync("finfolio_" + key, "on");
  else await SecureStore.deleteItemAsync("finfolio_" + key);
}
