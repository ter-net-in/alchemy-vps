import { expect, test } from "bun:test";
import { older, previous, series, supported, tested } from "../src/hostd/engines/versions.ts";

for (const engine of Object.keys(tested) as Array<keyof typeof tested>) {
  test(`${engine} accepts only complete versions in tested series`, () => {
    const { version, number } = previous[engine];
    for (const example of tested[engine]) {
      const major = series(engine, example);
      expect(supported(engine, example)).toBe(true);
      expect(supported(engine, major + ".999")).toBe(true);
      expect(supported(engine, major)).toBe(false);
    }
    for (const invalid of [
      number,
      [version],
      null,
      true,
      "latest",
      "",
      version + "-alpine",
      " " + version,
      version + "\n",
      version + "@sha256:" + "0".repeat(64),
      version + "?x",
      "00" + version,
      version + ".0.0",
      "evil/x:" + version,
      series(engine, version) + ".01",
      version + "/../9",
      "199.1",
      "199.1.1",
      version + "\0",
      "1".repeat(100_000),
    ])
      expect(supported(engine, invalid)).toBe(false);
  });
}

test("version order is numeric, including MySQL hotfixes", () => {
  for (const [a, b] of [
    ["17.9", "17.10"],
    ["11.4.2", "11.4.12"],
    ["9.7.4", "9.7.4.1"],
    ["9.7.4.9", "9.7.4.11"],
    ["9.7.4.1", "9.7.5"],
  ] as const) {
    expect(older(a, b)).toBe(true);
    expect(older(b, a)).toBe(false);
    expect(older(a, a)).toBe(false);
  }
  expect(supported("mysql", "8.4.13.1")).toBe(true);
  expect(supported("mariadb", "11.4.14.1")).toBe(false);
  expect(supported("postgres", "17.12.1")).toBe(false);
});
