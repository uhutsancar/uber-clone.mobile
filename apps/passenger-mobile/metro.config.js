const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// These packages are native-only. A web bundle resolves them to an empty
// module instead of failing the whole build.
const NATIVE_ONLY_MODULES = [
  "@stripe/stripe-react-native",
  "react-native-maps",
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
