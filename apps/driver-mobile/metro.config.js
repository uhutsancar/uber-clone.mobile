const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Native-only packages resolve to an empty module on web, so a web bundle
// (expo export without -p) does not fail on them. The driver app ships on
// Android and iOS only.
const NATIVE_ONLY_MODULES = ["react-native-maps"];

const isNativeOnly = (moduleName) =>
  NATIVE_ONLY_MODULES.some(
    (name) => moduleName === name || moduleName.startsWith(`${name}/`),
  );

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform === "web" && isNativeOnly(moduleName)) {
    return { type: "empty" };
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
