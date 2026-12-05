import { useI18n } from "./i18n-client";
import { t } from "../shared/text";
import { useMemo, type ComponentType } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type TextStyle } from "react-native";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { BadgePing } from "./sidebar-ping";
import { attentionCount, attentionSplit, useAttentionStore, useAttentionView, type AttentionStore, type AttentionStores } from "./use-attention";
import { useAgentActivity } from "./use-agent-activity";

// The eager sidebar owns only these two palette shades, never the full UI kit.
function darkTheme(theme: PluginTheme) {
  const hex = theme.colors.surface0.replace(/^#/, "");
  if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return false;
  const full = hex.length === 3 ? hex.split("").map(c => c + c).join("") : hex;
  const rgb = [0, 2, 4].map(index => { const value = parseInt(full.slice(index, index + 2), 16) / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]! < Math.sqrt(0.0525) - 0.05;
}
const hueColor = (theme: PluginTheme, hue: "red" | "amber", text = false) => darkTheme(theme) ? hue === "red" ? "#FB7185" : "#FBBF24" : hue === "red" ? text ? "#BE123C" : "#F43F5E" : text ? "#B45309" : "#D97706";
/** The finished (green) and running (blue) badges' fills, in the same light/dark pairs as amber and red. */
const badgeFill = (theme: PluginTheme, hue: "green" | "blue" | "violet") => { const [dark, light] = hue === "green" ? ["#34D399", "#059669"] : hue === "blue" ? ["#60A5FA", "#2563EB"] : ["#A78BFA", "#7C3AED"]; return darkTheme(theme) ? dark : light; };


const badgeStyle = { minWidth: 22, height: 20, paddingHorizontal: 6, borderRadius: 999, alignItems: "center", justifyContent: "center" } as const;
const numberStyle: TextStyle = { fontSize: 11, fontWeight: "800", fontVariant: ["tabular-nums"] };

/**
 * 「Agent 观测台」 in the sidebar with three counts (fork; upstream shows one, opus-B1): yellow for the Agents that need your
 * input (red when something failed or hit a limit, radiating while an approval, a question or a plan blocks one), violet for
 * read replies that still ask you something (待回复), green for
 * finished results you have not read, blue for the Agents still running. Each shows only when above zero. The numbers are
 * honest: none until the server has read the directory, none after a failed or old read, 「N+」 when the directory was too
 * large to read whole. Yellow opens a popover (a sheet on phones) of the longest-waiting Agents, each with its one-line reason;
 * green and blue open the page on exactly those sessions.
 */
export function ObservatorySidebarItem({ theme, host, currentScreen, openScreen, openPopover, stores, AttentionPopover }: PluginSidebarItemProps & { stores: AttentionStores; AttentionPopover: ComponentType<PluginPopoverProps & { store: AttentionStore }> }) {
  useI18n();
  const store = useAttentionStore(stores, host.id), view = useAttentionView(store);
  // While the page is open its directory observation reports changes; the badge follows them at once.
  useAgentActivity(() => { void store.refresh(); });
  const split = attentionSplit(view), state = view.state;
  const Popover = useMemo(() => function AttentionPopoverItem(props: PluginPopoverProps) { return <AttentionPopover {...props} store={store} />; }, [store, AttentionPopover]);
  const amber = hueColor(theme, state?.loud ? "red" : "amber");
  const openScope = (focus: "unread" | "running" | "idle") => { void store.refresh(); openScreen({ screenId: "observatory", params: { focus, t: Date.now().toString(36) } }); };
  const badge = (key: string, count: { value: number; label: string } | null | undefined, color: string, label: string, onPress: () => void, ping = false) => count && count.value > 0
    ? <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={4} style={pressed => ({ ...badgeStyle, backgroundColor: color, opacity: pressed.pressed ? 0.8 : 1 })}>
      {ping ? <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "center" }}><BadgePing size={20} color={color} active={view.foreground !== false} /></View> : null}
      <Text style={{ ...numberStyle, color: "#ffffff" }}>{count.label}</Text>
    </Pressable> : null;
  const badges = split ? [
    badge("input", split.input, amber, t("boot.secondaryNeedYouViewAgents", { count: split.input.label }), () => openPopover(Popover), !!state?.blocking),
    badge("awaiting", split.awaiting, badgeFill(theme, "violet"), t("boot.secondaryAwaitingReplyViewAgents", { count: split.awaiting?.label ?? "0" }), () => openScope("idle")),
    badge("finished", split.finished, badgeFill(theme, "green"), t("boot.secondaryFinishedViewResults", { count: split.finished.label }), () => openScope("unread")),
    badge("running", split.running, badgeFill(theme, "blue"), t("boot.secondaryRunningViewAgents", { count: split.running?.label ?? "0" }), () => openScope("running")),
  ].filter(Boolean) : [];
  const trailing = badges.length ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>{badges}</View> : null;
  return <SidebarRow label={t("boot.screenTitle")} icon="Orbit" active={currentScreen?.screenId === "observatory"} onPress={() => { void store.refresh(); openScreen({ screenId: "observatory" }); }} trailing={trailing} />;
}

/** 「定时运行」 with the failed runs of the last 24 hours (heartbeats apart), red; nothing when none or unknown. */
export function ScheduleSidebarItem({ theme, host, currentScreen, openScreen, stores }: PluginSidebarItemProps & { stores: AttentionStores }) {
  useI18n();
  const store = useAttentionStore(stores, host.id), view = useAttentionView(store);
  const failures = attentionCount(view) ? view.state?.scheduleFailures ?? 0 : 0, red = hueColor(theme, "red");
  const trailing = failures > 0 ? <View accessibilityLabel={t("boot.secondaryScheduledRunsFailedInTheLast", { count: failures })} style={{ ...badgeStyle, backgroundColor: red + (darkTheme(theme) ? "47" : "33"), borderWidth: Platform.OS === "web" ? 1 : StyleSheet.hairlineWidth, borderColor: red + "80" }}>
    <Text style={{ ...numberStyle, color: hueColor(theme, "red", true) }}>{failures}</Text>
  </View> : null;
  return <SidebarRow label={t("boot.schedulesTitle")} icon="CalendarClock" active={currentScreen?.screenId === "schedule-runs"} onPress={() => openScreen({ screenId: "schedule-runs" })} trailing={trailing} />;
}

export function ArchivesSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  useI18n();
  return <SidebarRow label={t("boot.archivesTitle")} icon="Archive" active={currentScreen?.screenId === "archives"} onPress={() => openScreen({ screenId: "archives" })} />;
}
