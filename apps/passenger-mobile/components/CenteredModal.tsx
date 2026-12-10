import { type ReactNode, useEffect, useRef } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet } from "react-native";

interface CenteredModalProps {
  visible: boolean;
  /** Backdrop tap and the Android back button; without it the dialog stays until the app closes it. */
  onBackdropPress?: () => void;
  /** Runs once the dialog has closed (e.g. to open the next one). */
  onHide?: () => void;
  children: ReactNode;
}

/**
 * A centred dialog over a dimmed backdrop, on React Native's own Modal
 * (react-native-modal relied on InteractionManager, which RN 0.88 removed).
 */
const CenteredModal = ({ visible, onBackdropPress, onHide, children }: CenteredModalProps) => {
  const wasVisible = useRef(visible);
  useEffect(() => {
    // iOS reports the end of the dismissal itself (onDismiss); Android closes synchronously.
    if (Platform.OS !== "ios" && wasVisible.current && !visible) onHide?.();
    wasVisible.current = visible;
  }, [visible, onHide]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => onBackdropPress?.()}
      onDismiss={Platform.OS === "ios" ? onHide : undefined}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.container}
      >
        <Pressable
          style={[StyleSheet.absoluteFill, styles.backdrop]}
          onPress={onBackdropPress}
          accessibilityLabel="Close"
          disabled={!onBackdropPress}
        />
        {children}
      </KeyboardAvoidingView>
    </Modal>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: "center", padding: 20 },
  backdrop: { backgroundColor: "rgba(0, 0, 0, 0.7)" },
});

export default CenteredModal;
