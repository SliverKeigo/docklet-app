// Monochrome SVG icons (Lucide shapes, ISC licence), drawn as template images
// and tinted with a theme colour so they follow light and dark mode.
import { Image, token } from "nsh";
import check from "../assets/icons/check.svg";
import chevronDown from "../assets/icons/chevron-down.svg";
import chevronLeft from "../assets/icons/chevron-left.svg";
import chevronRight from "../assets/icons/chevron-right.svg";
import chevronUp from "../assets/icons/chevron-up.svg";
import close from "../assets/icons/close.svg";
import copy from "../assets/icons/copy.svg";
import database from "../assets/icons/database.svg";
import download from "../assets/icons/download.svg";
import upload from "../assets/icons/upload.svg";
import fileCode from "../assets/icons/file-code.svg";
import filter from "../assets/icons/filter.svg";
import format from "../assets/icons/format.svg";
import history from "../assets/icons/history.svg";
import folder from "../assets/icons/folder.svg";
import moon from "../assets/icons/moon.svg";
import panelLeft from "../assets/icons/panel-left.svg";
import pencil from "../assets/icons/pencil.svg";
import play from "../assets/icons/play.svg";
import plus from "../assets/icons/plus.svg";
import query from "../assets/icons/query.svg";
import refresh from "../assets/icons/refresh.svg";
import save from "../assets/icons/save.svg";
import schema from "../assets/icons/schema.svg";
import search from "../assets/icons/search.svg";
import settings from "../assets/icons/settings.svg";
import stop from "../assets/icons/stop.svg";
import sun from "../assets/icons/sun.svg";
import table from "../assets/icons/table.svg";
import trash from "../assets/icons/trash.svg";
import undo from "../assets/icons/undo.svg";
import view from "../assets/icons/view.svg";

const ICONS = {
  check,
  "chevron-down": chevronDown,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  "chevron-up": chevronUp,
  close,
  copy,
  database,
  filter,
  format,
  folder,
  moon,
  "panel-left": panelLeft,
  pencil,
  play,
  plus,
  query,
  refresh,
  schema,
  search,
  settings,
  stop,
  sun,
  table,
  trash,
  undo,
  download,
  upload,
  "file-code": fileCode,
  history,
  save,
  view,
};

export type IconName = keyof typeof ICONS;
export type IconTone =
  | "foreground"
  | "muted-foreground"
  | "primary"
  | "primary-foreground"
  | "sidebar-foreground"
  | "destructive"
  | "destructive-foreground"
  | "signal"
  | "signal-foreground"
  | "success"
  | "warning";

export function Icon(props: { name: IconName; size?: number; tone?: IconTone }) {
  const size = props.size ?? 14;
  return (
    <Image
      class="shrink-0"
      src={ICONS[props.name]}
      style={{ width: size, height: size, tintColor: token(props.tone ?? "muted-foreground") }}
    />
  );
}
