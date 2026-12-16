import { renderBookingStatus, type BookingQuery } from "../booking-status";

export default async function EmbedSubmittedPage({
  searchParams,
}: {
  searchParams?: Promise<BookingQuery>;
}) {
  return renderBookingStatus("submitted", (await searchParams) ?? {});
}
