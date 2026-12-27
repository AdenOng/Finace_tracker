import { beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import React, { useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const saved = new Map<string, string>();
let listeners: ((state: string) => void)[] = [];
let answers: boolean[] = [];
let asked = 0;
let level = 3;
let secure = false;

mock.module("react-native", () => ({
  AppState: {
    addEventListener: (_: string, listener: (state: string) => void) => {
      listeners.push(listener);
      return {
        remove: () => (listeners = listeners.filter((l) => l !== listener)),
      };
    },
  },
  Modal: ({
    visible,
    children,
  }: React.PropsWithChildren<{ visible: boolean }>) =>
    visible ? <div id="modal">{children}</div> : null,
  Pressable: "pressable",
  Text: "text",
  View: "view",
}));
mock.module("expo-secure-store", () => ({
  getItemAsync: (key: string) => Promise.resolve(saved.get(key) ?? null),
  setItemAsync: (key: string, value: string) =>
    Promise.resolve(void saved.set(key, value)),
  deleteItemAsync: (key: string) => Promise.resolve(void saved.delete(key)),
}));
mock.module("expo-local-authentication", () => ({
  SecurityLevel: { NONE: 0 },
  getEnrolledLevelAsync: () => Promise.resolve(level),
  authenticateAsync: () => {
    asked++;
    return Promise.resolve({ success: answers.shift() ?? false });
  },
}));
mock.module("../modules/secure-window", () => ({
  setSecure: (on: boolean) => Promise.resolve(void (secure = on)),
}));
mock.module("../src/components/ui", () => ({
  Button: "button",
  Notice: ({ children }: React.PropsWithChildren) => <em>{children}</em>,
}));
mock.module("../src/auth/screens", () => {
  const Pass = ({ children }: React.PropsWithChildren) => <>{children}</>;
  return {
    AuthHeading: Pass,
    AuthShell: Pass,
    SlabCard: Pass,
    AuthSplash: () => <span id="splash" />,
  };
});
const { AppLock, LOCK_AFTER_MS, useAppLock } =
  await import("../src/auth/AppLock");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let lock: ReturnType<typeof useAppLock>;
let signedOut = 0;
function Form() {
  const [text, setText] = useState("");
  return <input value={text} onChange={() => setText("draft")} />;
}
function App() {
  lock = useAppLock();
  return (
    <AppLock lock={lock} onSignOut={() => signedOut++}>
      <Form />
    </AppLock>
  );
}
async function start() {
  let app!: ReactTestRenderer;
  await act(async () => {
    app = create(<App />);
  });
  const has = (type: string) => app.root.findAllByType(type as "div").length;
  return {
    has,
    form: () => app.root.findByType("input"),
    press: (title: string) =>
      act(async () => app.root.findByProps({ title }).props.onPress()),
    stop: () => act(async () => app.unmount()),
  };
}
const move = (state: string) =>
  act(async () => listeners.forEach((listener) => listener(state)));

beforeEach(() => {
  saved.clear();
  saved.set("finfolio_app_lock", "on");
  answers = [];
  asked = 0;
  level = 3;
  signedOut = 0;
  setSystemTime(new Date("2026-11-20T08:00:00Z"));
});

test("a fresh start shows and loads nothing until the owner unlocks", async () => {
  answers = [false, true];
  const app = await start();
  expect(asked).toBe(1);
  expect(secure).toBe(true);
  expect(app.has("input")).toBe(0);
  await app.press("Unlock");
  expect(app.has("input")).toBe(1);
  expect(app.has("button")).toBe(0);
  await app.stop();
});

test("coming back later locks again without losing what was typed", async () => {
  answers = [true];
  const app = await start();
  await act(async () => app.form().props.onChange());

  await move("background");
  setSystemTime(new Date(Date.now() + LOCK_AFTER_MS - 1));
  await move("active");
  expect(app.has("div")).toBe(0);
  expect(asked).toBe(1);

  await move("background");
  setSystemTime(new Date(Date.now() + LOCK_AFTER_MS));
  await move("active");
  expect(app.has("div")).toBe(1);
  expect(asked).toBe(2);
  answers = [true];
  await app.press("Unlock");
  expect(app.has("div")).toBe(0);
  expect(app.form().props.value).toBe("draft");

  // Setting the clock back does not keep it open.
  await move("background");
  setSystemTime(new Date(Date.now() - 60 * 60_000));
  await move("active");
  expect(app.has("button")).toBe(2);
  await app.stop();
});

test("the choice needs the owner, and signing in counts as unlocking", async () => {
  saved.clear();
  const app = await start();
  expect(app.has("input")).toBe(1);
  expect(asked).toBe(0);

  await act(async () => expect(await lock.change(true)).toBeNull());
  expect(saved.size).toBe(0);
  level = 0;
  await act(async () => expect(await lock.change(true)).toContain("Set up"));
  expect(saved.size).toBe(0);
  level = 3;
  answers = [true];
  await act(async () => expect(await lock.change(true)).toBeNull());
  expect(saved.get("finfolio_app_lock")).toBe("on");
  expect(app.has("div")).toBe(0);
  await app.stop();

  // A new start is locked; proving the password at sign-in opens it.
  const next = await start();
  expect(next.has("input")).toBe(0);
  await act(async () => lock.open());
  expect(next.has("input")).toBe(1);

  // Someone holding the open phone cannot switch it off.
  await act(async () => expect(await lock.change(false)).toBeNull());
  expect(saved.get("finfolio_app_lock")).toBe("on");
  answers = [true];
  await act(async () => void (await lock.change(false)));
  expect(saved.size).toBe(0);
  expect(secure).toBe(false);
  await next.stop();
});

test("a phone without a screen lock any more leaves signing out as the way in", async () => {
  level = 0;
  const app = await start();
  expect(asked).toBe(0);
  expect(app.has("input")).toBe(0);
  expect(app.has("em")).toBe(1);
  await app.press("Sign out");
  expect(signedOut).toBe(1);
  await app.stop();
  setSystemTime();
});
