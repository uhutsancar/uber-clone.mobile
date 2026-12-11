import { Text, TouchableOpacity } from "react-native";

import { ButtonProps } from "@/types/type";

const bgVariantStyle = (variant: ButtonProps["bgVariant"]) => {
  switch (variant) {
    case "secondary":
      return "bg-gray-500";
    case "danger":
      return "bg-red-500";
    case "success":
      return "bg-green-500";
    case "outline":
      return "bg-transparent border-neutral-300 border-[0.5px]";
    default:
      return "bg-[#0286ff]";
  }
};

const textVariantStyle = (variant: ButtonProps["textVariant"]) => {
  switch (variant) {
    case "primary":
      return "text-black";
    case "secondary":
      return "text-gray-100";
    case "danger":
      return "text-red-100";
    case "success":
      return "text-green-100";
    default:
      return "text-white";
  }
};

/** The passenger app's button, so both apps share one look. */
const CustomButton = ({
  onPress,
  title,
  bgVariant = "primary",
  textVariant = "default",
  className,
  disabled,
  ...props
}: ButtonProps) => (
  <TouchableOpacity
    onPress={onPress}
    accessibilityRole="button"
    accessibilityState={{ disabled: Boolean(disabled) }}
    activeOpacity={0.8}
    disabled={disabled}
    className={`min-h-[52px] w-full flex-row items-center justify-center rounded-full px-5 py-3 shadow-md shadow-neutral-400/70 ${bgVariantStyle(bgVariant)} ${disabled ? "opacity-50" : ""} ${className ?? ""}`}
    {...props}
  >
    <Text className={`text-lg font-bold ${textVariantStyle(textVariant)}`}>{title}</Text>
  </TouchableOpacity>
);

export default CustomButton;
