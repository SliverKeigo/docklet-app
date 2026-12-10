import { expect, test } from "nsh/test";
import { exportCell } from "./exporting";

test("exported numbers stay numbers unless a spreadsheet would round them", () => {
  expect(exportCell({ type: "int", value: 7 }, "NUMBER")).toBe(7);
  expect(exportCell({ type: "text", value: "24000.50" }, "NUMBER(8,2)")).toBe(24000.5);
  expect(exportCell({ type: "text", value: "1234567890123456789" }, "NUMBER")).toBe("1234567890123456789");
  expect(exportCell({ type: "text", value: "007" }, "VARCHAR2(10)")).toBe("007");
  expect(exportCell({ type: "null" }, "NUMBER")).toBe(null);
  expect(exportCell({ type: "bytes", value: [1, 171] }, "RAW(2)")).toBe("0x01AB");
});
