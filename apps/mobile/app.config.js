// Build-time IDs only. Signing and push service credentials stay in EAS.
module.exports = ({ config }) => {
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  const googleServicesFile = process.env.GOOGLE_SERVICES_JSON;
  return {
    ...config,
    ...(process.env.MYMUSE_USB === "1"
      ? { plugins: [...config.plugins, "./usb-loopback.js"] }
      : {}),
    ...(projectId ? { extra: { ...config.extra, eas: { projectId } } } : {}),
    ...(googleServicesFile ? { android: { ...config.android, googleServicesFile } } : {}),
  };
};
