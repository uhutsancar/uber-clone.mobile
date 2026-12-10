import { BottomSheetTextInput } from "@gorhom/bottom-sheet";
import { Image, View } from "react-native";
import { GooglePlacesAutocomplete } from "react-native-google-places-autocomplete";

import { icons } from "@/constants";
import { config } from "@/lib/config";
import { GoogleInputProps } from "@/types/type";

const googlePlacesApiKey = config.googleApiKey;

const GoogleTextInput = ({
  icon,
  initialLocation,
  containerStyle,
  textInputBackgroundColor,
  handlePress,
  isInsideBottomSheet = false,
  zIndex = 1,
}: GoogleInputProps) => {
  const backgroundColor = textInputBackgroundColor || "white";

  return (
    <View
      className={`relative mb-4 w-full rounded-xl ${containerStyle ?? ""}`}
      style={{ zIndex, elevation: zIndex }}
    >
      <GooglePlacesAutocomplete
        fetchDetails
        placeholder={initialLocation ?? "Where do you want to go?"}
        debounce={250}
        predefinedPlaces={[]}
        keyboardShouldPersistTaps="handled"
        keepResultsAfterBlur
        minLength={2}
        timeout={20000}
        styles={{
          container: {
            flex: 0,
            width: "100%",
          },
          textInputContainer: {
            alignItems: "center",
            borderRadius: 28,
            minHeight: 56,
            paddingHorizontal: 14,
            width: "100%",
          },
          textInput: {
            backgroundColor,
            borderRadius: 28,
            color: "#171717",
            fontSize: 16,
            fontWeight: "600",
            height: 56,
            marginBottom: 0,
            marginTop: 0,
            paddingLeft: 12,
            paddingRight: 12,
          },
          listView: {
            backgroundColor,
            borderRadius: 12,
            elevation: 8,
            left: 0,
            maxHeight: 240,
            position: "absolute",
            right: 0,
            shadowColor: "#000",
            shadowOffset: { width: 0, height: 3 },
            shadowOpacity: 0.15,
            shadowRadius: 8,
            top: 60,
            zIndex: 1000,
          },
          row: {
            backgroundColor,
            minHeight: 52,
          },
          description: {
            color: "#171717",
          },
        }}
        onPress={(data, details = null) => {
          const location = details?.geometry?.location;

          if (!location) return;

          handlePress({
            latitude: location.lat,
            longitude: location.lng,
            address: data.description,
          });
        }}
        query={{
          key: googlePlacesApiKey,
          language: "en",
        }}
        renderLeftButton={() => (
          <View className="h-6 w-6 items-center justify-center">
            <Image
              source={icon || icons.search}
              className="h-6 w-6"
              resizeMode="contain"
            />
          </View>
        )}
        textInputProps={{
          InputComp: isInsideBottomSheet ? BottomSheetTextInput : undefined,
          placeholderTextColor: "#737373",
          returnKeyType: "search",
        }}
      />
    </View>
  );
};

export default GoogleTextInput;
