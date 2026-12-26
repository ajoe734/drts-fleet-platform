"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_PASSENGER_LOCALE,
  PASSENGER_LOCALE_COOKIE,
  PASSENGER_LOCALE_STORAGE_KEY,
  passengerLocalePreference,
  resolvePassengerLocale,
  type PassengerLocale,
} from "./locale-config";
import { getPassengerMessages } from "./translations";

const PassengerLocaleContext = createContext({
  locale: DEFAULT_PASSENGER_LOCALE,
  setLocale: (locale: PassengerLocale): void => {
    void locale;
  },
});

export function PassengerLocaleProvider({
  initialLocale,
  children,
}: {
  initialLocale: PassengerLocale;
  children: ReactNode;
}) {
  // Start with exactly the request's server locale: no hydration-time storage override.
  const [locale, setCurrentLocale] = useState(initialLocale);
  const setLocale = useCallback((next: PassengerLocale) => {
    setCurrentLocale(next);
    document.documentElement.lang = next;
    document.cookie = `${PASSENGER_LOCALE_COOKIE}=${passengerLocalePreference(next)}; Path=/; Max-Age=31536000; SameSite=Lax`;
    try {
      localStorage.setItem(
        PASSENGER_LOCALE_STORAGE_KEY,
        passengerLocalePreference(next),
      );
    } catch {
      // The current page still switches when browser storage is unavailable.
    }
  }, []);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = getPassengerMessages(locale).ui.copy001;
  }, [locale]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === PASSENGER_LOCALE_STORAGE_KEY &&
        event.newValue !== null
      ) {
        setCurrentLocale(resolvePassengerLocale(event.newValue));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const value = useMemo(() => ({ locale, setLocale }), [locale, setLocale]);
  return (
    <PassengerLocaleContext.Provider value={value}>
      {children}
    </PassengerLocaleContext.Provider>
  );
}

export function usePassengerLocale() {
  return useContext(PassengerLocaleContext);
}

export function usePassengerMessages() {
  const { locale } = usePassengerLocale();
  return useMemo(() => getPassengerMessages(locale), [locale]);
}

export function usePassengerAuth() {
  const { auth } = usePassengerMessages();
  return useMemo(
    () => ({
      t: (key: keyof typeof auth) => auth[key],
      providerLabel: (provider: string) => {
        switch (provider) {
          case "phone":
            return auth.phone;
          case "email":
            return auth.email;
          case "google":
            return auth.google;
          case "facebook":
            return auth.facebook;
          case "line":
            return auth.line;
          default:
            return provider;
        }
      },
    }),
    [auth],
  );
}
