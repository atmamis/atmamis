import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export function EmptyMemoryState({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const p = usePalette();
  return (
    <View
      style={{
        backgroundColor: p.surface,
        borderRadius: radius.card,
        ...(!p.dark ? { borderWidth: 1, borderColor: p.divider } : {}),
        padding: space.xl,
        alignItems: "center",
        gap: space.sm,
      }}
    >
      <MaterialCommunityIcons name="graph-outline" size={26} color={p.faint} />
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, textAlign: "center" }}>{title}</Text>
      <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted, textAlign: "center" }}>{body}</Text>
      <View style={{ paddingTop: space.xs }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          onPress={onAction}
          style={({ pressed }) => ({
            minHeight: 44,
            paddingHorizontal: space.lg,
            borderRadius: radius.pill,
            backgroundColor: pressed ? p.primaryPressed : p.primary,
            alignItems: "center",
            justifyContent: "center",
          })}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.onPrimary }}>{actionLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}
