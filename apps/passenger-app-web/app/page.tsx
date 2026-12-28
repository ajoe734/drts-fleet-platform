import { cookies } from "next/headers";
import {
  PaymentBookingHome,
  SignedOutBookingEntry,
} from "../components/payment/payment-booking-home";

export default async function Home() {
  const store = await cookies();
  // The BFF can recover a session with only a refresh cookie.
  if (!store.get("pax_session")?.value && !store.get("pax_refresh")?.value)
    return <SignedOutBookingEntry />;
  return <PaymentBookingHome />;
}
