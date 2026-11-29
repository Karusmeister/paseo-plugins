import { t } from "../shared/text";
import { createContext, useContext, useEffect, useId, useSyncExternalStore, type ReactNode } from "react";
import { Text, View, type ViewStyle } from "react-native";
import { Icon } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Button, fontSize, hairline, isDarkTheme, radius, space, toneColor } from "./kit";
import { Enter } from "./motion";
import { flushRead, readUndoState, subscribeReadUndo, undoRead } from "./read-undo";
import { useForeground } from "./use-foreground";

/** Receipts of the marks held for undo or on their way: a page puts them over the server's, so they read as read already. */
export const useHeldReads = () => useSyncExternalStore(subscribeReadUndo, readUndoState, readUndoState).receipts;

const ScopeContext = createContext<string | null>(null);
/** The id of the view's undo popup. Null where none is drawn: a mark made there cannot be held and is sent at once. */
export const useReadUndoScope = (): string | null => useContext(ScopeContext);

/**
 * Wraps the content of a view's root: 标记已读 made below it is held for a few seconds (client/read-undo.ts) and this view
 * offers 撤销 in its bottom right corner, as Gmail does for a sent mail. Rendered last, so it lies over the content.
 */
export function ReadUndoScope({ theme, compact, children }: { theme: PluginTheme; compact: boolean; children: ReactNode }) {
  const scope = useId();
  return <ScopeContext.Provider value={scope}>{children}<ReadUndoToast scope={scope} theme={theme} compact={compact} /></ScopeContext.Provider>;
}

function ReadUndoToast({ scope, theme, compact }: { scope: string; theme: PluginTheme; compact: boolean }) {
  const state = useSyncExternalStore(subscribeReadUndo, readUndoState, readUndoState), foreground = useForeground();
  // A mark nobody can undo any more is sent: the app left the foreground, or this view closed.
  useEffect(() => { if (!foreground) flushRead(); }, [foreground]);
  useEffect(() => () => flushRead(scope), [scope]);
  const held = state.held?.scope === scope ? state.held : null;
  if (!held) return null;
  const { colors } = theme;
  // On phones the detail's action bar is pinned to the bottom: the popup sits above it.
  const place: ViewStyle = { position: "absolute", right: space.lg, bottom: compact ? 68 : space.lg, left: compact ? space.lg : undefined, alignItems: "flex-end", zIndex: 50, pointerEvents: "box-none" };
  const lift = { boxShadow: `0px 6px 20px rgba(0, 0, 0, ${isDarkTheme(theme) ? 0.5 : 0.18})` } as ViewStyle;
  return <View style={place}>
    {/* Keyed by the mark: the next one enters again instead of only changing in place. */}
    <Enter key={held.id} active>
      <View testID="read-undo" accessibilityLiveRegion="polite" style={[{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs + 2, paddingLeft: space.md, paddingRight: space.xs + 2, borderRadius: radius.lg, backgroundColor: colors.surface2, borderWidth: hairline, borderColor: colors.border }, lift]}>
        <Icon name="Check" size={16} color={toneColor(theme, "success", "mark")} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small }}>{t("coreAgentDetail.markedRead")}</Text>
        <Button theme={theme} label={t("coreAgentDetail.undo")} icon="Undo2" size="sm" variant="ghost" tone="accent" testID="read-undo-button" onPress={() => { undoRead(held.id); }} />
      </View>
    </Enter>
  </View>;
}
