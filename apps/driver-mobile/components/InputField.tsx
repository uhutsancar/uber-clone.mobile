import React from "react";
import { Image, Text, TextInput, View } from "react-native";

import { InputFieldProps } from "@/types/type";

const InputField = ({ label, icon, secureTextEntry = false, containerStyle, className, ...props }: InputFieldProps) => (
  <View className={`my-2 w-full ${className ?? ""}`}>
    <Text className="mb-3 text-lg font-JakartaSemiBold">{label}</Text>
    <View className={`min-h-[56px] flex-row items-center rounded-full border border-neutral-100 bg-neutral-100 ${containerStyle ?? ""}`}>
      {icon ? <Image source={icon} className="ml-4 h-6 w-6" resizeMode="contain" /> : null}
      <TextInput
        className="min-h-[56px] flex-1 rounded-full px-4 font-JakartaSemiBold text-[15px] text-left text-black"
        secureTextEntry={secureTextEntry}
        placeholderTextColor="#737373"
        accessibilityLabel={label}
        {...props}
      />
    </View>
  </View>
);

export default InputField;
