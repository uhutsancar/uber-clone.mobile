import { Image, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { images } from "@/constants";

const Chat = () => {
  return (
    <SafeAreaView
      className="flex-1 bg-white"
      edges={["top", "left", "right"]}
    >
      <ScrollView
        contentContainerStyle={{
          alignSelf: "center",
          flexGrow: 1,
          maxWidth: 900,
          padding: 20,
          width: "100%",
        }}
      >
        <Text className="text-2xl font-JakartaBold">Chat</Text>
        <View className="flex-1 items-center justify-center py-8">
          <Image
            source={images.message}
            alt="message"
            className="w-full h-40"
            resizeMode="contain"
          />
          <Text className="mt-3 text-center text-3xl font-JakartaBold">
            No Messages Yet
          </Text>
          <Text className="text-base mt-2 text-center px-7">
            Start a conversation with your friends and family
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

export default Chat;
