import { expect, test } from "nsh/test";
import { decodeFileUri } from "./fileDrop";
import { formatUnixTimestampHint } from "../components/RowInspector";

test("decodeFileUri normalizes macOS, Linux, and Windows file URIs", () => {
  expect(decodeFileUri("file:///Users/keigo/Desktop/my%20query.sql")).toBe("/Users/keigo/Desktop/my query.sql");
  expect(decodeFileUri("file://localhost/tmp/app.sqlite")).toBe("/tmp/app.sqlite");
  expect(decodeFileUri("file:///C:/Users/Alice/data.db")).toBe("C:/Users/Alice/data.db");
  expect(decodeFileUri("/plain/path.sql")).toBe("/plain/path.sql");
});

test("formatUnixTimestampHint parses 10-digit seconds and 13-digit ms without false positives", () => {
  const sec = formatUnixTimestampHint("1700000000");
  expect(sec).not.toBeNull();
  expect(sec!.unit).toBe("秒");
  expect(sec!.formatted).toMatch(/^2023-11-1[45] \d{2}:\d{2}:\d{2}$/);

  const ms = formatUnixTimestampHint("1700000000123");
  expect(ms).not.toBeNull();
  expect(ms!.unit).toBe("毫秒");
  expect(ms!.formatted).toMatch(/\.123$/);

  // Reject normal IDs, 8-digit YYYYMMDD dates, out-of-range numbers, and text.
  expect(formatUnixTimestampHint("100")).toBeNull();
  expect(formatUnixTimestampHint("20261212")).toBeNull();
  expect(formatUnixTimestampHint("99999999999")).toBeNull();
  expect(formatUnixTimestampHint("hello")).toBeNull();
  expect(formatUnixTimestampHint(null)).toBeNull();
});
