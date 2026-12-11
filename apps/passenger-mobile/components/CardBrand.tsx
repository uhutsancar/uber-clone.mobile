import { View } from "react-native";

import Icon from "@/components/ui/Icon";
import Text from "@/components/ui/Text";
import { useTheme } from "@/lib/theme";

const LABELS: Record<string, string> = {
  visa: "VISA",
  mastercard: "MC",
  amex: "AMEX",
  troy: "TROY",
  discover: "DISC",
  unionpay: "UPI",
  jcb: "JCB",
};

/** The card network as a small text badge (no third-party logos), or a card glyph when unknown or new. */
const CardBrand = ({ brand }: { brand?: string | null }) => {
  const { c } = useTheme();
  const label = brand ? LABELS[brand.toLowerCase()] : undefined;
  return (
    <View
      style={{
        width: 46,
        height: 32,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {label ? (
        <Text variant="micro" style={{ letterSpacing: 0.6 }}>
          {label}
        </Text>
      ) : (
        <Icon name="card-outline" size={18} color={c.inkMuted} />
      )}
    </View>
  );
};

export const cardTitle = (card: { brand: string; last4: string }) => {
  const name = card.brand ? card.brand.charAt(0).toUpperCase() + card.brand.slice(1) : "Card";
  return `${name} •••• ${card.last4}`;
};

export default CardBrand;
