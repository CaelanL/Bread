export default {
  expo: {
    name: "Bread",
    slug: "biblemem",
    version: "2.2.0",
    // OTA updates (EAS Update). fingerprint policy: a hash of the native
    // project decides update compatibility, so JS-only merges ship OTA
    // and native changes force a store build. See
    // docs/features/release-automation.md.
    updates: {
      url: "https://u.expo.dev/7e758050-0746-4516-a231-dbea6ec702c6",
    },
    runtimeVersion: {
      policy: "fingerprint",
    },
    orientation: "portrait",
    icon: "./assets/images/icon.png",
    scheme: "com.biblemem",
    userInterfaceStyle: "automatic",
    ios: {
      supportsTablet: true,
      bundleIdentifier: "com.caelanliu.biblemem",
      // Invite links (https://sendlabs.dev/bread/join/<code>) open Bread. sendlabs.dev serves the
      // matching apple-app-site-association; a native change, so it ships in a store build.
      associatedDomains: ["applinks:sendlabs.dev"],
      // Ignored: appVersionSource "remote" in eas.json means EAS owns
      // the real buildNumber (14+ as of Aug 2026).
      buildNumber: "1",
      // Writes ITSAppUsesNonExemptEncryption = false: Bread uses only standard HTTPS/TLS, so App
      // Store Connect stops asking the export compliance question for each build.
      config: {
        usesNonExemptEncryption: false,
      },
      infoPlist: {
        NSMicrophoneUsageDescription: "Bread needs microphone access to record your verse recitations for accuracy scoring.",
      },
    },
    android: {
      adaptiveIcon: {
        backgroundColor: "#E6F4FE",
        foregroundImage: "./assets/images/android-icon-foreground.png",
        backgroundImage: "./assets/images/android-icon-background.png",
        monochromeImage: "./assets/images/android-icon-monochrome.png",
      },
      predictiveBackGestureEnabled: false,
    },
    web: {
      output: "static",
      favicon: "./assets/images/favicon.png",
    },
    plugins: [
      "expo-font",
      "expo-router",
      [
        "expo-splash-screen",
        {
          image: "./assets/images/splash-icon.png",
          imageWidth: 200,
          resizeMode: "contain",
          backgroundColor: "#ffffff",
          dark: {
            backgroundColor: "#000000",
          },
        },
      ],
      [
        "expo-notifications",
        {
          // Default icon/color for Android (no-op on iOS).
          color: "#ffffff",
        },
      ],
      [
        "expo-image-picker",
        {
          // Feedback photos use the system picker, which needs no access to the library.
          // false drops the photo and camera usage strings the plugin adds by default; the
          // microphone string is left to Bread's own.
          photosPermission: false,
          cameraPermission: false,
        },
      ],
      [
        "@siteed/audio-studio",
        {
          // Plugin defaults this to true, which adds the iOS "audio"
          // UIBackgroundModes key — an App Store review flag we don't
          // need (no background recording).
          enableBackgroundAudio: false,
          // The plugin writes NSMicrophoneUsageDescription from here, over ios.infoPlist; it
          // ignores `microphonePermission`, which left builds before 2.2.0 with its generic default.
          iosConfig: {
            microphoneUsageDescription:
              "Bread needs microphone access to record your verse recitations for accuracy scoring.",
          },
        },
      ],
    ],
    experiments: {
      typedRoutes: true,
      reactCompiler: true,
    },
    // Expose env vars to the app
    extra: {
      supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
      supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
      eas: {
        projectId: "7e758050-0746-4516-a231-dbea6ec702c6",
      },
    },
  },
};
