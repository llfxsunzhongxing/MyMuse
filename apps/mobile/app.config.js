// Build-time IDs only. Signing and push service credentials stay in EAS.
module.exports = ({ config }) => {
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  const googleServicesFile = process.env.GOOGLE_SERVICES_JSON;
  if (process.env.MYMUSE_USB === "1" && process.env.EAS_BUILD_PLATFORM === "android") {
    if (!googleServicesFile) throw Error("USB push builds require the preview GOOGLE_SERVICES_JSON file.");
    if (projectId !== config.extra.eas.projectId || process.env.EXPO_PUBLIC_API_URL !== "http://127.0.0.1:18787")
      throw Error("USB build project or local API mismatch.");
  }
  return {
    ...config,
    ...(process.env.MYMUSE_USB === "1"
      ? { plugins: [...config.plugins, "./usb-loopback.js"] }
      : {}),
    ...(projectId ? { extra: { ...config.extra, eas: { projectId } } } : {}),
    ...(googleServicesFile ? { android: { ...config.android, googleServicesFile } } : {}),
  };
};
