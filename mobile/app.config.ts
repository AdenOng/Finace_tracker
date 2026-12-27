import type { ExpoConfig } from "expo/config";
const config: ExpoConfig = {
  name: "Finfolio",
  slug: "finfolio",
  version: "0.1.0",
  scheme: "finfolio",
  icon: "./assets/icon.png",
  orientation: "portrait",
  userInterfaceStyle: "light",
  android: {
    package: "com.finfolio.mobile",
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon.png",
      monochromeImage: "./assets/adaptive-monochrome.png",
      backgroundColor: "#efe6d2",
    },
  },
  plugins: [
    "expo-secure-store",
    "expo-web-browser",
    [
      "expo-notifications",
      { icon: "./assets/adaptive-monochrome.png", color: "#e0442b" },
    ],
  ],
};
export default config;
