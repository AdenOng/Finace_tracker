import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Modal } from "react-native";
import * as LocalAuthentication from "expo-local-authentication";
import { setSecure } from "../../modules/secure-window";
import { Button, Notice } from "../components/ui";
import { readPreference, savePreference } from "../utils/preferences";
import { AuthHeading, AuthShell, AuthSplash, SlabCard } from "./screens";

/** Long enough to pick a statement file in another app, short enough for a phone left on a table. */
export const LOCK_AFTER_MS = 60_000;

/** Asks for a fingerprint, face or the phone's PIN, pattern or password. */
async function confirmOwner(promptMessage: string) {
  const level = await LocalAuthentication.getEnrolledLevelAsync();
  if (level === LocalAuthentication.SecurityLevel.NONE) return "no-screen-lock";
  const result = await LocalAuthentication.authenticateAsync({ promptMessage });
  return result.success ? "confirmed" : "not-confirmed";
}

export function useAppLock() {
  /** Null until the saved choice has been read. */
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [locked, setLocked] = useState(true);
  const leftAt = useRef<number | null>(null);

  useEffect(() => {
    // If the choice cannot be read, stay locked: the owner can still get in.
    readPreference("app_lock").then(setEnabled, () => setEnabled(true));
  }, []);

  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "background") leftAt.current ??= Date.now();
      else if (state === "active") {
        const gone = leftAt.current === null ? 0 : Date.now() - leftAt.current;
        // Negative when the phone's clock was set back in the meantime.
        if (gone < 0 || gone >= LOCK_AFTER_MS) setLocked(true);
        leftAt.current = null;
      }
    });
    return () => listener.remove();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // Without this, Android's recent-apps list shows the last screen of a locked app.
    void setSecure(true).catch(() => undefined);
    return () => void setSecure(false).catch(() => undefined);
  }, [enabled]);

  /** The owner has just proved who they are, here or by signing in. */
  const open = useCallback(() => {
    leftAt.current = null;
    setLocked(false);
  }, []);

  /** Turning the lock on or off both need the owner. Returns what went wrong, if anything. */
  const change = useCallback(
    async (on: boolean) => {
      const answer = await confirmOwner(
        on ? "Turn on the app lock" : "Turn off the app lock",
      );
      if (answer === "no-screen-lock")
        return "Set up a fingerprint, PIN, pattern or password in Android settings first.";
      if (answer !== "confirmed") return null;
      await savePreference("app_lock", on);
      open();
      setEnabled(on);
      return null;
    },
    [open],
  );

  return {
    ready: enabled !== null,
    enabled: !!enabled,
    locked: !!enabled && locked,
    open,
    change,
  };
}

/**
 * Shows the app only to the phone's owner. Nothing behind it loads until the first unlock; after
 * that the app stays mounted underneath, so a half-filled form survives locking.
 */
export function AppLock({
  lock,
  onSignOut,
  children,
}: React.PropsWithChildren<{
  lock: ReturnType<typeof useAppLock>;
  onSignOut: () => void;
}>) {
  const opened = useRef(false);
  if (!lock.ready) return <AuthSplash message="Opening your secure session…" />;
  if (!lock.locked) opened.current = true;
  const screen = <LockScreen onUnlock={lock.open} onSignOut={onSignOut} />;
  if (!opened.current) return screen;
  return (
    <>
      {children}
      {/* A modal, so that it also covers any picker or sheet left open. */}
      <Modal
        visible={lock.locked}
        animationType="none"
        statusBarTranslucent
        navigationBarTranslucent
        // The back button must not reveal what is underneath.
        onRequestClose={() => undefined}
      >
        {screen}
      </Modal>
    </>
  );
}

function LockScreen({
  onUnlock,
  onSignOut,
}: {
  onUnlock: () => void;
  onSignOut: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [noScreenLock, setNoScreenLock] = useState(false);
  const unlock = useCallback(async () => {
    setBusy(true);
    try {
      const answer = await confirmOwner("Unlock Finfolio");
      setNoScreenLock(answer === "no-screen-lock");
      if (answer === "confirmed") onUnlock();
    } catch {
      // The button stays, to try again.
    } finally {
      setBusy(false);
    }
  }, [onUnlock]);
  useEffect(() => {
    void unlock();
  }, [unlock]);
  return (
    <AuthShell grid centered>
      <SlabCard>
        <AuthHeading onWall title="Finfolio is locked">
          Use your fingerprint, face or screen lock to continue.
        </AuthHeading>
        {noScreenLock && (
          <Notice tone="warn">
            This phone no longer has a screen lock. Set one up in Android
            settings, or sign out and sign in with your password.
          </Notice>
        )}
        <Button
          title="Unlock"
          icon="unlock"
          disabled={busy}
          onPress={() => void unlock()}
        />
        <Button
          title="Sign out"
          variant="ghost"
          icon="log-out"
          onPress={onSignOut}
        />
      </SlabCard>
    </AuthShell>
  );
}
