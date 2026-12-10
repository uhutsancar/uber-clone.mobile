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
              No drivers to choose from right now. Continue to see your price;
              you are never charged if no driver can be dispatched.
            </Text>
          </View>
        }
        ListFooterComponent={
          <View className="mt-6 pb-2">
            {/* A listed driver must be picked; with none listed, dispatch assigns one after booking. */}
            <CustomButton
              title="Select Ride"
              disabled={drivers.length > 0 && selectedDriver === null}
              className={drivers.length > 0 && selectedDriver === null ? "opacity-50" : ""}
              onPress={() => router.push("/(root)/book-ride")}
            />
          </View>
        }
      />
    </RideLayout>
  );
};

export default ConfirmRide;
