import { BottomSheetFlatList } from "@gorhom/bottom-sheet";
import { router } from "expo-router";
import React from "react";
import { ListRenderItemInfo, Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import DriverCard from "@/components/DriverCard";
import RideLayout from "@/components/RideLayout";
import { useDriverStore } from "@/store";
import { MarkerData } from "@/types/type";

const ConfirmRide = () => {
  const { drivers, selectedDriver, setSelectedDriver } = useDriverStore();

  return (
    <RideLayout title="Choose a Driver" snapPoints={["65%", "85%"]}>
      <BottomSheetFlatList<MarkerData>
        data={drivers}
        keyExtractor={(item: MarkerData) => String(item.id)}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 20 }}
        renderItem={({ item }: ListRenderItemInfo<MarkerData>) => (
          <DriverCard
            selected={selectedDriver}
            setSelected={() => setSelectedDriver(Number(item.id))}
            item={item}
          />
        )}
        ListEmptyComponent={
          <View className="items-center justify-center py-10">
            <Text className="text-center text-general-200">
              No drivers are available right now.
            </Text>
          </View>
        }
        ListFooterComponent={
          <View className="mt-6 pb-2">
            <CustomButton
              title="Select Ride"
              disabled={selectedDriver === null}
              className={selectedDriver === null ? "opacity-50" : ""}
              onPress={() => router.push("/(root)/book-ride")}
            />
          </View>
        }
      />
    </RideLayout>
  );
};

export default ConfirmRide;
