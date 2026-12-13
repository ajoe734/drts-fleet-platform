import { renderBookingStatus, type BookingQuery } from "../booking-status";

export default async function EmbedTripPage({
  searchParams,
}: {
  searchParams?: Promise<BookingQuery>;
}) {
  return renderBookingStatus("trip", (await searchParams) ?? {});
}
