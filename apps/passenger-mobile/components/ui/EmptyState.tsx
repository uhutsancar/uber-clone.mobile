import { View } from "react-native";

import { useTheme } from "@/lib/theme";

import Button from "./Button";
import Icon, { type IconName } from "./Icon";
import Text from "./Text";

interface EmptyStateProps {
  icon: IconName;
  title: string;
  body?: string;
  action?: { title: string; onPress: () => void };
  compact?: boolean;
}

const EmptyState = ({ icon, title, body, action, compact }: EmptyStateProps) => {
  const { c } = useTheme();
  return (
    <View style={{ alignItems: "center", paddingVertical: compact ? 20 : 40, paddingHorizontal: 16 }}>
      <View
        style={{
          width: 56,
          height: 56,
          borderRadius: 28,
          backgroundColor: c.sunken,
          alignItems: "center",
          justifyContent: "center",
          marginBottom: 14,
        }}
      >
        <Icon name={icon} size={26} color={c.inkMuted} />
      </View>
      <Text variant="headline" align="center">
        {title}
      </Text>
      {body ? (
        <Text variant="callout" tone="muted" align="center" style={{ marginTop: 6, maxWidth: 340 }}>
          {body}
        </Text>
      ) : null}
      {action ? <Button title={action.title} onPress={action.onPress} variant="secondary" size="md" inline style={{ marginTop: 18, alignSelf: "center" }} /> : null}
    </View>
  );
};

export default EmptyState;
