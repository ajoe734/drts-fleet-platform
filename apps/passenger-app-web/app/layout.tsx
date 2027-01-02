import { ReactNode } from "react";
import { headers } from "next/headers";
import "./globals.css";
import { DemoBanner } from "../components/demo/demo-banner";
import { ReviewDemoProvider } from "../components/review-demo/review-context";
import { PassengerLocaleProvider } from "../lib/i18n";
import { getPassengerServerLocale } from "../lib/server-locale";
import { getPassengerMessages } from "../lib/translations";
import { PassengerSupportFooter } from "../components/passenger-support-footer";
import { PassengerMapConfigProvider } from "../components/map/map-config-context";
import {
  resolvePassengerMapConfig,
  resolvePassengerPublicOrigin,
} from "../lib/map/map-config";

export async function generateMetadata() {
  const locale = await getPassengerServerLocale();
  return {
    title: getPassengerMessages(locale).ui.copy001,
    description: "Passenger App",
  };
}

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  // The Google Maps browser key leaves the server only for an allowed public
  // origin (MAP_PROVIDER_ALLOWED_ORIGINS); see lib/map/map-config.ts.
  const locale = await getPassengerServerLocale();
  const mapConfig = resolvePassengerMapConfig(
    process.env,
    resolvePassengerPublicOrigin(await headers()),
  );
  return (
    <html lang={locale}>
      <body>
        <PassengerLocaleProvider initialLocale={locale}>
          <div id="passenger-app-root">
            <PassengerMapConfigProvider config={mapConfig}>
              <ReviewDemoProvider>
                <DemoBanner />
                {children}
              </ReviewDemoProvider>
            </PassengerMapConfigProvider>
            <PassengerSupportFooter />
          </div>
        </PassengerLocaleProvider>
      </body>
    </html>
  );
}
