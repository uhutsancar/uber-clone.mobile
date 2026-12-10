import { router } from "expo-router";
import { useRef, useState } from "react";
import {
  Image,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Swiper from "react-native-swiper";

import CustomButton from "@/components/CustomButton";
import { onboarding } from "@/constants";

const Welcome = () => {
  const swiperRef = useRef<Swiper>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const { width, height } = useWindowDimensions();
  const isLastSlide = activeIndex === onboarding.length - 1;
  const imageHeight = Math.min(
    320,
    Math.max(180, Math.min(width * 0.72, height * 0.36)),
  );
  const compact = width < 360 || height < 680;

  return (
    <SafeAreaView className="flex-1 bg-white">
      <TouchableOpacity
        onPress={() => router.replace("/(auth)/sign-up")}
        className="min-h-[48px] w-full items-end justify-center px-5"
        accessibilityRole="button"
        accessibilityLabel="Skip onboarding"
      >
        <Text className="text-md text-black font-JakartaBold">Skip</Text>
      </TouchableOpacity>

      <Swiper
        ref={swiperRef}
        loop={false}
        showsButtons={false}
        paginationStyle={{ bottom: compact ? 2 : 8 }}
        dot={
          <View className="mx-1 h-[4px] w-[28px] rounded-full bg-[#E2E8F0]" />
        }
        activeDot={
          <View className="mx-1 h-[4px] w-[28px] rounded-full bg-[#0286FF]" />
        }
        onIndexChanged={setActiveIndex}
      >
        {onboarding.map((item) => (
          <View
            key={item.id}
            className="h-full w-full items-center justify-center self-center px-5 pb-8"
            style={{ maxWidth: 720 }}
          >
            <Image
              source={item.image}
              style={{ width: "100%", height: imageHeight }}
              resizeMode="contain"
            />
            <Text
              className={`mt-5 text-center font-JakartaBold text-black ${
                compact ? "text-2xl" : "text-3xl"
              }`}
            >
              {item.title}
            </Text>
            <Text
              className={`mt-3 max-w-[560px] text-center text-[#858585] font-JakartaSemiBold ${
                compact ? "text-sm" : "text-base"
              }`}
            >
              {item.description}
            </Text>
          </View>
        ))}
      </Swiper>

      <View
        className="w-full self-center px-5 pb-3 pt-4"
        style={{ maxWidth: 560 }}
      >
        <CustomButton
          title={isLastSlide ? "Get Started" : "Next"}
          onPress={() =>
            isLastSlide
              ? router.replace("/(auth)/sign-up")
              : swiperRef.current?.scrollBy(1)
          }
        />
      </View>
    </SafeAreaView>
  );
};

export default Welcome;
