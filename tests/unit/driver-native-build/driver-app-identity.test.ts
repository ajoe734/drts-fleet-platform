import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const APP = path.resolve(__dirname, "../../../apps/driver-app");
const read = (file: string) => fs.readFileSync(path.join(APP, file), "utf8");

// The driver app commits its native projects, so EAS builds read the name
// and launcher icons from android/ and ios/, not from app.json. Keep the
// three in step.
describe("driver app name and icon", () => {
  const expo = JSON.parse(read("app.json")).expo;

  it("uses the same display name in app.json, Android and iOS", () => {
    expect(expo.name).toBe("智行司機");
    expect(read("android/app/src/main/res/values/strings.xml")).toContain(
      '<string name="app_name">智行司機</string>',
    );
    expect(read("ios/DRTSDriverApp/Info.plist")).toMatch(
      /<key>CFBundleDisplayName<\/key>\s*<string>智行司機<\/string>/,
    );
  });

  it("ships the icon files that app.json and the native projects point to", () => {
    expect(fs.existsSync(path.join(APP, expo.icon))).toBe(true);
    expect(
      fs.existsSync(path.join(APP, expo.android.adaptiveIcon.foregroundImage)),
    ).toBe(true);
    const res = "android/app/src/main/res";
    for (const name of ["ic_launcher", "ic_launcher_round"]) {
      expect(read(`${res}/mipmap-anydpi-v26/${name}.xml`)).toContain(
        "@mipmap/ic_launcher_foreground",
      );
    }
    for (const density of ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
      for (const name of [
        "ic_launcher",
        "ic_launcher_round",
        "ic_launcher_foreground",
      ]) {
        expect(
          fs.existsSync(
            path.join(APP, `${res}/mipmap-${density}/${name}.webp`),
          ),
        ).toBe(true);
      }
    }
    expect(read(`${res}/values/colors.xml`)).toContain(
      `<color name="iconBackground">${expo.android.adaptiveIcon.backgroundColor}</color>`,
    );
    expect(
      fs.existsSync(
        path.join(
          APP,
          "ios/DRTSDriverApp/Images.xcassets/AppIcon.appiconset/App-Icon-1024x1024@1x.png",
        ),
      ),
    ).toBe(true);
  });
});
