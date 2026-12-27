import { requireNativeModule } from "expo";

const native = requireNativeModule<{
  setSecure: (secure: boolean) => Promise<void>;
}>("SecureWindow");

/** Blocks screenshots and the recent-apps preview while on. */
export const setSecure = (secure: boolean) => native.setSecure(secure);
