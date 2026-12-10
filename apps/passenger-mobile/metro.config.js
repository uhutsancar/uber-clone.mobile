const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// These packages are native-only. Release builds also bundle the web/server
// output (required while the legacy Expo API routes exist), so on web they are
// resolved to an empty module instead of failing the whole build.
const NATIVE_ONLY_MODULES = [
  "@stripe/stripe-react-native",
  "react-native-maps",
  "react-native-maps-directions",
];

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
