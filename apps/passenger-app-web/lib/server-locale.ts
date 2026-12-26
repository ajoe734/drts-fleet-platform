import { cookies } from "next/headers";
import {
  PASSENGER_LOCALE_COOKIE,
  resolvePassengerLocale,
} from "./locale-config";

export async function getPassengerServerLocale() {
  const store = await cookies();
  return resolvePassengerLocale(store.get(PASSENGER_LOCALE_COOKIE)?.value);
}
