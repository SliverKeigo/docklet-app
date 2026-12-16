// Views of one thing (a table's data, structure, DDL): text tabs along the top
// edge of a pane, the current one underlined. Navigation, not a setting, so
// it is a tab list rather than a segmented control.
import { Text } from "nsh";
import { Tab, Tabs } from "nsh/base";

export function TabBar<T extends string>(props: {
  label: string;
  value: T;
  tabs: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <Tabs class="flex-row self-stretch gap-1" accessibilityLabel={props.label} indicatorClass="bottom-0 h-[2px] rounded-full bg-signal">
      {props.tabs.map((tab) => (
        <Tab
          class="px-2.5 shrink-0 justify-center rounded-t-(--radius) transition-colors duration-100 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50"
          accessibilityLabel={tab.label}
          selected={tab.value === props.value}
          onPress={() => props.onChange(tab.value)}
        >
          <Text class={`line-clamp-1 ${tab.value === props.value ? "text-ui font-medium text-foreground" : "text-ui text-muted-foreground"}`}>{tab.label}</Text>
        </Tab>
      ))}
    </Tabs>
  );
}
